import { bytesToHex, randomBytes } from "@noble/hashes/utils.js";
import { sha256Hex } from "./format/hash";
import { HANDLE_HOLD_DAYS, handleFromEmail } from "./handles";

/**
 * Making someone the instance's owner (TEMPRA-244; tempra-dev `service/accounts.md`, Claiming the
 * instance): find or make the account for an email, then record it in D1 `instance` while nobody
 * holds it. One implementation over any way of running SQL, so the Worker's claim (`/claim`,
 * `d1Accounts.claim`) and the instance CLI's (`tempra setup`, which writes the owner through
 * Cloudflare's D1 API) do exactly the same thing. Free of Worker APIs: the CLI runs it under bun.
 */

/** An email address's shape, as sign-in and the claim check it. */
export const EMAIL = /^[^\s@]+@[^\s@]+$/;

/** An email as the account layer stores it: trimmed and lower-cased. */
export const normalizeEmail = (raw: string) => raw.trim().toLowerCase();

/** Whether an (already normalized) email may own or sign in to an instance. */
export const emailOk = (email: string) => EMAIL.test(email) && email.length <= 254;

/** The ledger actor of a person: `human:<handle>` (spec: Auth, identity and actors). */
export const humanActor = (handle: string) => `human:${handle}`;

/** A users row as the claim reads it. */
export interface OwnerUser {
  id: string;
  email: string;
  actor: string;
  handle: string;
  theme?: string | null;
  name?: string | null;
}

/** How SQL is run: rows of the one statement, or the rows it changed. `?1`-style parameters. */
export interface Sql {
  all<T = Record<string, unknown>>(sql: string, params: unknown[]): Promise<T[]>;
  run(sql: string, params: unknown[]): Promise<number>;
}

export const USER_BY_EMAIL_SQL =
  "SELECT id, email, actor, handle, theme, name FROM users WHERE email = ?1";

/**
 * A new account, ignored when the email (a concurrent sign-up) or the handle is taken, or the
 * handle is held after a rename. Parameters: id, email, actor, handle, created, hold cutoff.
 */
export const NEW_USER_SQL = `INSERT OR IGNORE INTO users (id, email, actor, handle, created)
 SELECT ?1, ?2, ?3, ?4, ?5
 WHERE NOT EXISTS (SELECT 1 FROM handle_holds WHERE handle = ?4 AND released > ?6)`;

export const INSTANCE_OWNER_SQL = "SELECT owner FROM instance WHERE id = 1";

const OWNER_EMAIL_SQL =
  "SELECT u.email FROM instance i JOIN users u ON u.id = i.owner WHERE i.id = 1";

/** The instance owner's email, or null before anyone owns it. */
export async function ownerEmailOf(sql: Sql): Promise<string | null> {
  const rows = await sql.all<{ email: string }>(OWNER_EMAIL_SQL, []);
  return rows[0]?.email ?? null;
}

/**
 * The owner taken only while nobody holds it, in one statement, so two claims cannot both win.
 * Parameters: the owner's users id, the time.
 */
export const CLAIM_SQL = `INSERT INTO instance (id, owner, claimed) VALUES (1, ?1, ?2)
 ON CONFLICT (id) DO UPDATE SET owner = ?1, claimed = ?2 WHERE instance.owner IS NULL`;

/** No handle `base` … `base-20` was free for a new account. */
export class NoFreeHandle extends Error {
  constructor() {
    super("Could not find a free handle.");
  }
}

/** How many handles (`base`, `base-2` …) are tried before giving up. */
const HANDLE_TRIES = 20;

/** The oldest release time a handle hold still counts from. */
const holdCutoff = (now: number) => new Date(now - HANDLE_HOLD_DAYS * 86_400_000).toISOString();

/** The account for an email, made with a free handle the first time. */
export async function findOrMakeUser(
  sql: Sql,
  email: string,
  now: () => number = Date.now,
): Promise<OwnerUser> {
  const byEmail = async () => (await sql.all<OwnerUser>(USER_BY_EMAIL_SQL, [email]))[0] ?? null;
  const found = await byEmail();
  if (found) return found;
  const base = handleFromEmail(email);
  for (let n = 1; n <= HANDLE_TRIES; n++) {
    const handle = n === 1 ? base : `${base}-${n}`;
    const user = { id: `user_${crypto.randomUUID()}`, email, actor: humanActor(handle), handle };
    const changed = await sql.run(NEW_USER_SQL, [
      user.id,
      user.email,
      user.actor,
      user.handle,
      new Date(now()).toISOString(),
      holdCutoff(now()),
    ]);
    if (changed) return user;
    const raced = await byEmail();
    if (raced) return raced;
  }
  throw new NoFreeHandle();
}

/** The instance's owner's users id, or null while it is unclaimed. */
export async function instanceOwner(sql: Sql): Promise<string | null> {
  const row = (await sql.all<{ owner: string | null }>(INSTANCE_OWNER_SQL, []))[0];
  return row?.owner ?? null;
}

/**
 * Makes the account for this email (found, or made) the instance's owner. Null when the instance
 * already has an owner: nothing changes then.
 */
export async function claimInstance(
  sql: Sql,
  raw: string,
  now: () => number = Date.now,
): Promise<OwnerUser | null> {
  const email = normalizeEmail(raw);
  if (await instanceOwner(sql)) return null;
  const user = await findOrMakeUser(sql, email, now);
  const changed = await sql.run(CLAIM_SQL, [user.id, new Date(now()).toISOString()]);
  return changed ? user : null;
}

/** How long the link `createOwnerLink` makes works: a new domain can take a while to answer. */
export const OWNER_LINK_MINUTES = 60;

/**
 * A single-use sign-in link's secret for the instance's owner, written straight into the database
 * (TEMPRA-337): how `tempra setup` lets the owner in the first time, and how `tempra sign-in-link`
 * does when mail is down. It is a row as `Sessions.createLink` makes, with no code; only its hash
 * is stored. Null before anyone owns the instance.
 */
export async function createOwnerLink(
  sql: Sql,
  now: () => number = Date.now,
): Promise<{ email: string; secret: string } | null> {
  const email = await ownerEmailOf(sql);
  if (!email) return null;
  const secret = bytesToHex(randomBytes(32));
  const t = now();
  await sql.run(
    `INSERT INTO sign_in_links (hash, email, created, expires, ip, purpose, user, code_hash)
     VALUES (?1, ?2, ?3, ?4, NULL, 'sign-in', NULL, NULL)`,
    [
      sha256Hex(secret),
      email,
      new Date(t).toISOString(),
      new Date(t + OWNER_LINK_MINUTES * 60_000).toISOString(),
    ],
  );
  return { email, secret };
}
