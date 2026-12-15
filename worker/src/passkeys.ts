import {
  type AuthenticationResponseJSON,
  type AuthenticatorTransport,
  generateAuthenticationOptions,
  generateRegistrationOptions,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "@simplewebauthn/server";
import type { User } from "./accounts";

/**
 * Passkeys (TEMPRA-327; tempra-dev `decisions/passkeys-for-invited-people.md`, `service/accounts.md`
 * Passkeys). On an instance whose Access policy lets only the owner through, everyone else signs in
 * once with a link the owner shares and then with a passkey: a WebAuthn credential their device or
 * password manager holds, discoverable, so signing in asks for no email. The Worker keeps each
 * passkey's public key in D1 `passkeys`, and each challenge it hands out in `passkey_challenges`,
 * single use and CHALLENGE_MINUTES long. Free of Worker APIs but the D1 type.
 */

export const CHALLENGE_MINUTES = 5;
/** Passkeys one account may hold, so a page of them stays a page. */
export const MAX_PASSKEYS = 20;
const MINUTE = 60_000;

export type ChallengePurpose = "sign-in" | "add";

export interface PasskeyInfo {
  id: string;
  name: string | null;
  created: string;
  last_used: string | null;
}

interface PasskeyRow extends PasskeyInfo {
  user: string;
  public_key: string;
  counter: number;
  transports: string | null;
}

export interface Passkeys {
  /** The account's passkeys, newest first. */
  list(user: string): Promise<PasskeyInfo[]>;
  /** A passkey by its credential id, with whose it is. */
  find(id: string): Promise<PasskeyRow | null>;
  add(row: Omit<PasskeyRow, "last_used">): Promise<void>;
  /** Records a sign-in with the passkey: its new counter and the time. */
  used(id: string, counter: number): Promise<void>;
  /** Removes one of the account's passkeys; false when it has none by that id. */
  remove(user: string, id: string): Promise<boolean>;
  /** A new challenge's row; expired ones are cleared on the way. */
  saveChallenge(challenge: string, purpose: ChallengePurpose, user: string | null): Promise<void>;
  /** Uses up a live challenge of that purpose (and account); false when there is none. */
  takeChallenge(
    challenge: string,
    purpose: ChallengePurpose,
    user: string | null,
  ): Promise<boolean>;
}

const iso = (ms: number) => new Date(ms).toISOString();

export function d1Passkeys(db: D1Database, now = () => Date.now()): Passkeys {
  return {
    async list(user) {
      const r = await db
        .prepare(
          `SELECT id, name, created, last_used FROM passkeys WHERE user = ?
           ORDER BY created DESC`,
        )
        .bind(user)
        .all<PasskeyInfo>();
      return r.results;
    },
    async find(id) {
      return db
        .prepare(
          `SELECT id, user, public_key, counter, transports, name, created, last_used
           FROM passkeys WHERE id = ?`,
        )
        .bind(id)
        .first<PasskeyRow>();
    },
    async add(row) {
      await db
        .prepare(
          `INSERT INTO passkeys (id, user, public_key, counter, transports, name, created)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(row.id, row.user, row.public_key, row.counter, row.transports, row.name, row.created)
        .run();
    },
    async used(id, counter) {
      await db
        .prepare("UPDATE passkeys SET counter = ?, last_used = ? WHERE id = ?")
        .bind(counter, iso(now()), id)
        .run();
    },
    async remove(user, id) {
      const r = await db
        .prepare("DELETE FROM passkeys WHERE user = ? AND id = ?")
        .bind(user, id)
        .run();
      return (r.meta.changes ?? 0) > 0;
    },
    async saveChallenge(challenge, purpose, user) {
      const t = now();
      await db.batch([
        db.prepare("DELETE FROM passkey_challenges WHERE expires <= ?").bind(iso(t)),
        db
          .prepare(
            "INSERT INTO passkey_challenges (challenge, purpose, user, expires) VALUES (?, ?, ?, ?)",
          )
          .bind(challenge, purpose, user, iso(t + CHALLENGE_MINUTES * MINUTE)),
      ]);
    },
    async takeChallenge(challenge, purpose, user) {
      const row = await db
        .prepare(
          `DELETE FROM passkey_challenges
           WHERE challenge = ?1 AND purpose = ?2 AND user IS ?3 AND expires > ?4
           RETURNING challenge`,
        )
        .bind(challenge, purpose, user, iso(now()))
        .first<{ challenge: string }>();
      return row !== null;
    },
  };
}

/** Where a passkey belongs: the instance's host (the relying party) and its origin. */
export interface Site {
  origin: string;
  rpID: string;
  /** The name a passkey manager shows beside the account. */
  rpName: string;
}

export const siteOf = (url: string): Site => {
  const u = new URL(url);
  return { origin: u.origin, rpID: u.hostname, rpName: "Tempra" };
};

const textBytes = (s: string) => new Uint8Array(new TextEncoder().encode(s));

/** Options for adding a passkey to the signed-in account; the challenge is saved. */
export async function addOptions(
  passkeys: Passkeys,
  site: Site,
  user: User,
): Promise<PublicKeyCredentialCreationOptionsJSON> {
  const existing = await passkeys.list(user.id);
  if (existing.length >= MAX_PASSKEYS) throw new PasskeyError("too_many", tooMany);
  const rows = await Promise.all(existing.map((p) => passkeys.find(p.id)));
  const options = await generateRegistrationOptions({
    rpName: site.rpName,
    rpID: site.rpID,
    userName: user.email,
    userDisplayName: user.handle,
    userID: textBytes(user.id),
    attestationType: "none",
    excludeCredentials: rows.flatMap((r) =>
      r ? [{ id: r.id, transports: transportsOf(r.transports) }] : [],
    ),
    authenticatorSelection: { residentKey: "required", userVerification: "preferred" },
  });
  await passkeys.saveChallenge(options.challenge, "add", user.id);
  return options;
}

const tooMany = `An account holds at most ${MAX_PASSKEYS} passkeys. Remove one first.`;

/** A passkey call that failed in a way the person can be told about. */
export class PasskeyError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const NOT_VERIFIED = "That passkey could not be checked. Try again.";

/** Checks a new passkey for the signed-in account and keeps it. */
export async function addPasskey(
  passkeys: Passkeys,
  site: Site,
  user: User,
  response: RegistrationResponseJSON,
  name: string | null,
): Promise<PasskeyInfo> {
  if ((await passkeys.list(user.id)).length >= MAX_PASSKEYS) {
    throw new PasskeyError("too_many", tooMany);
  }
  let verified: Awaited<ReturnType<typeof verifyRegistrationResponse>>;
  try {
    verified = await verifyRegistrationResponse({
      response,
      expectedChallenge: (c) => passkeys.takeChallenge(c, "add", user.id),
      expectedOrigin: site.origin,
      expectedRPID: site.rpID,
      requireUserVerification: false,
    });
  } catch (e) {
    console.log(JSON.stringify({ passkey_refused: "add", error: String(e) }));
    throw new PasskeyError("not_verified", NOT_VERIFIED);
  }
  if (!verified.verified) throw new PasskeyError("not_verified", NOT_VERIFIED);
  const { credential } = verified.registrationInfo;
  if (await passkeys.find(credential.id)) {
    throw new PasskeyError("already_added", "That passkey is already added.");
  }
  const row = {
    id: credential.id,
    user: user.id,
    public_key: base64url(credential.publicKey),
    counter: credential.counter,
    transports: credential.transports ? JSON.stringify(credential.transports) : null,
    name: cleanName(name),
    created: new Date().toISOString(),
  };
  await passkeys.add(row);
  return { id: row.id, name: row.name, created: row.created, last_used: null };
}

/** A name as the person or their passkey manager gave it: trimmed, short, printable. */
function cleanName(raw: string | null): string | null {
  const s = [...(raw ?? "")]
    .filter((ch) => ch.charCodeAt(0) >= 0x20 && ch.charCodeAt(0) !== 0x7f)
    .join("")
    .trim()
    .slice(0, 60);
  return s || null;
}

/** Options for signing in with any passkey of this instance; the challenge is saved. */
export async function signInOptions(
  passkeys: Passkeys,
  site: Site,
): Promise<PublicKeyCredentialRequestOptionsJSON> {
  const options = await generateAuthenticationOptions({
    rpID: site.rpID,
    userVerification: "preferred",
  });
  await passkeys.saveChallenge(options.challenge, "sign-in", null);
  return options;
}

/**
 * The account a passkey signs in, or null when the answer is not one of this instance's passkeys
 * or does not check out (a used or expired challenge, a bad signature, another site). The caller
 * still checks the account may be used.
 */
export async function signInWith(
  passkeys: Passkeys,
  site: Site,
  response: AuthenticationResponseJSON,
): Promise<string | null> {
  const row = typeof response?.id === "string" ? await passkeys.find(response.id) : null;
  if (!row) {
    // Use the challenge up all the same, so it cannot be tried again with another passkey.
    const challenge = challengeOf(response);
    if (challenge) await passkeys.takeChallenge(challenge, "sign-in", null);
    return null;
  }
  try {
    const verified = await verifyAuthenticationResponse({
      response,
      expectedChallenge: (c) => passkeys.takeChallenge(c, "sign-in", null),
      expectedOrigin: site.origin,
      expectedRPID: site.rpID,
      credential: {
        id: row.id,
        publicKey: fromBase64url(row.public_key),
        counter: row.counter,
        transports: transportsOf(row.transports),
      },
      requireUserVerification: false,
    });
    if (!verified.verified) return null;
    await passkeys.used(row.id, verified.authenticationInfo.newCounter);
    return row.user;
  } catch (e) {
    console.log(JSON.stringify({ passkey_refused: "sign-in", error: String(e) }));
    return null;
  }
}

/** The challenge an answer carries in its client data, or null. */
function challengeOf(response: AuthenticationResponseJSON): string | null {
  try {
    const data = JSON.parse(
      new TextDecoder().decode(fromBase64url(response.response.clientDataJSON)),
    ) as { challenge?: unknown };
    return typeof data.challenge === "string" ? data.challenge : null;
  } catch {
    return null;
  }
}

function transportsOf(json: string | null): AuthenticatorTransport[] | undefined {
  if (!json) return undefined;
  try {
    const t = JSON.parse(json);
    return Array.isArray(t) ? (t as AuthenticatorTransport[]) : undefined;
  } catch {
    return undefined;
  }
}

export function base64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fromBase64url(s: string): Uint8Array<ArrayBuffer> {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
