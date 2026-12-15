import type {
  AuthenticationResponseJSON,
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
  RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { base64url, fromBase64url } from "../src/passkeys";

/**
 * A software passkey for tests (TEMPRA-327): what a browser and its authenticator would answer to
 * the Worker's WebAuthn options, with a real P-256 key, "none" attestation and a signature counter,
 * so the server's checks run unchanged. `origin` is the page's origin as the browser reports it.
 */
export async function softPasskey(origin: string) {
  const keys = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const id = crypto.getRandomValues(new Uint8Array(16));
  let userHandle: Uint8Array | null = null;
  let counter = 0;

  const rpIdHash = async (rpID: string) =>
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(rpID)));
  const clientData = (type: string, challenge: string, at = origin) =>
    new TextEncoder().encode(JSON.stringify({ type, challenge, origin: at, crossOrigin: false }));

  return {
    id: base64url(id),

    async create(
      o: PublicKeyCredentialCreationOptionsJSON,
      opts: { origin?: string } = {},
    ): Promise<RegistrationResponseJSON> {
      userHandle = fromBase64url(o.user.id);
      const jwk = (await crypto.subtle.exportKey("jwk", keys.publicKey)) as JsonWebKey;
      const cose = cbor(
        new Map<number, unknown>([
          [1, 2],
          [3, -7],
          [-1, 1],
          [-2, fromBase64url(jwk.x ?? "")],
          [-3, fromBase64url(jwk.y ?? "")],
        ]),
      );
      const authData = concat(
        await rpIdHash(o.rp.id ?? ""),
        new Uint8Array([0x45]), // user present, user verified, attested credential data
        u32(counter),
        new Uint8Array(16), // AAGUID
        new Uint8Array([id.length >> 8, id.length & 0xff]),
        id,
        cose,
      );
      const attestationObject = cbor(
        new Map<string, unknown>([
          ["fmt", "none"],
          ["attStmt", new Map()],
          ["authData", authData],
        ]),
      );
      return {
        id: base64url(id),
        rawId: base64url(id),
        type: "public-key",
        clientExtensionResults: {},
        response: {
          clientDataJSON: base64url(clientData("webauthn.create", o.challenge, opts.origin)),
          attestationObject: base64url(attestationObject),
          transports: ["internal"],
        },
      };
    },

    async get(
      o: PublicKeyCredentialRequestOptionsJSON,
      opts: { origin?: string } = {},
    ): Promise<AuthenticationResponseJSON> {
      counter += 1;
      const authData = concat(await rpIdHash(o.rpId ?? ""), new Uint8Array([0x05]), u32(counter));
      const data = clientData("webauthn.get", o.challenge, opts.origin);
      const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
      const raw = new Uint8Array(
        await crypto.subtle.sign(
          { name: "ECDSA", hash: "SHA-256" },
          keys.privateKey,
          concat(authData, hash),
        ),
      );
      return {
        id: base64url(id),
        rawId: base64url(id),
        type: "public-key",
        clientExtensionResults: {},
        response: {
          clientDataJSON: base64url(data),
          authenticatorData: base64url(authData),
          signature: base64url(der(raw)),
          ...(userHandle && { userHandle: base64url(userHandle) }),
        },
      };
    },
  };
}

const u32 = (n: number) =>
  new Uint8Array([n >>> 24, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff]);

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** WebCrypto's ECDSA signature (r and s, 32 bytes each) as the DER WebAuthn carries. */
function der(raw: Uint8Array): Uint8Array {
  const int = (b: Uint8Array) => {
    let i = 0;
    while (i < b.length - 1 && b[i] === 0) i++;
    const v = b.slice(i);
    const body = (v[0] ?? 0) & 0x80 ? concat(new Uint8Array([0]), v) : v;
    return concat(new Uint8Array([0x02, body.length]), body);
  };
  const seq = concat(int(raw.slice(0, 32)), int(raw.slice(32)));
  return concat(new Uint8Array([0x30, seq.length]), seq);
}

/** Just enough CBOR for an attestation: maps, small ints, text and byte strings. */
function cbor(v: unknown): Uint8Array {
  const head = (major: number, n: number) =>
    n < 24
      ? new Uint8Array([(major << 5) | n])
      : n < 256
        ? new Uint8Array([(major << 5) | 24, n])
        : new Uint8Array([(major << 5) | 25, n >> 8, n & 0xff]);
  if (typeof v === "number") return v >= 0 ? head(0, v) : head(1, -1 - v);
  if (typeof v === "string") {
    const b = new TextEncoder().encode(v);
    return concat(head(3, b.length), b);
  }
  if (v instanceof Uint8Array) return concat(head(2, v.length), v);
  if (v instanceof Map) {
    return concat(head(5, v.size), ...[...v].flatMap(([k, x]) => [cbor(k), cbor(x)]));
  }
  throw new Error(`cbor: ${typeof v}`);
}
