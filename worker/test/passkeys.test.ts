import { describe, expect, test } from "bun:test";
import type {
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
} from "@simplewebauthn/server";
import { PASSKEY_JS } from "../src/passkey-signin";
import { CHALLENGE_MINUTES } from "../src/passkeys";
import { SESSION_COOKIE } from "../src/session";
import { ORIGIN, setup } from "./harness";
import { softPasskey } from "./passkey-device";

// Passkeys (TEMPRA-327; tempra-dev decisions/passkeys-for-invited-people.md): an invited person
// comes in by the owner's link, adds a passkey, and signs in with it; on the harness's real
// account SQL, with a software authenticator answering as a browser would.

type S = ReturnType<typeof setup>;

const json = (body: unknown) => ({
  method: "POST",
  headers: { Origin: ORIGIN, "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

/** The options a passkey call answers with, as the browser reads them. */
const createOptions = async (r: Response) =>
  (await r.json()) as PublicKeyCredentialCreationOptionsJSON;
const getOptions = async (r: Response) => (await r.json()) as PublicKeyCredentialRequestOptionsJSON;

const sessionOf = (r: Response) =>
  new RegExp(`${SESSION_COOKIE}=([^;]+)`).exec(r.headers.get("Set-Cookie") ?? "")?.[1] ?? "";

/** Requests as the browser holding this session's cookie. */
const as =
  (s: S, secret: string) =>
  (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set("Cookie", `${SESSION_COOKIE}=${secret}`);
    return s.anon.request(path, { ...init, headers, redirect: "manual" });
  };

/** The owner invites `email`, and the invitation link is used: the new person's session. */
async function invited(s: S, email = "ann@example.com") {
  const r = await s.app.request("/api/v1/instance/invites", json({ email }));
  const { link } = (await r.json()) as { link: string };
  const t = new URL(link).searchParams.get("t") ?? "";
  const used = await s.anon.request("/sign-in/link", {
    method: "POST",
    headers: { Origin: ORIGIN },
    body: new URLSearchParams({ t, next: "/agents" }),
    redirect: "manual",
  });
  return { used, secret: sessionOf(used) };
}

/** Adds a software passkey to the account this browser is signed in as. */
async function addPasskey(s: S, secret: string, name?: string) {
  const device = await softPasskey(ORIGIN);
  const browser = as(s, secret);
  const options = await createOptions(await browser("/api/v1/account/passkeys/options", json({})));
  const response = await device.create(options);
  const added = await browser("/api/v1/account/passkeys", json({ response, name }));
  return { device, added };
}

/** Signs in with the device, as the sign-in page's button does. */
async function signIn(s: S, device: Awaited<ReturnType<typeof softPasskey>>, next = "/") {
  const options = await getOptions(await s.anon.request("/sign-in/passkey/options", json({})));
  const response = await device.get(options);
  return s.anon.request("/sign-in/passkey", json({ response, next }));
}

describe("passkeys for invited people (TEMPRA-327)", () => {
  test("an invitation link signs in, offers a passkey, and the passkey signs in after", async () => {
    const s = setup();
    const { used, secret } = await invited(s);
    expect(used.status).toBe(303);
    // Someone with no passkey yet is asked for one before going on.
    expect(used.headers.get("Location")).toBe("/sign-in/passkey/new?next=%2Fagents");
    const page = await as(s, secret)("/sign-in/passkey/new?next=%2Fagents");
    expect(page.status).toBe(200);
    const body = await page.text();
    expect(body).toContain('id="passkey-add"');
    expect(body).toContain('data-next="/agents"');
    expect(body).toContain('<a href="/agents">Not now</a>');
    expect(page.headers.get("Content-Security-Policy")).toContain("script-src 'self'");

    const { device, added } = await addPasskey(s, secret, "  Ann's laptop\n");
    expect(added.status).toBe(201);
    expect(await added.json()).toMatchObject({ id: device.id, name: "Ann's laptop" });
    const list = await (await as(s, secret)("/api/v1/account/passkeys")).json();
    expect(list).toEqual({
      passkeys: [
        { id: device.id, name: "Ann's laptop", created: expect.any(String), last_used: null },
      ],
    });

    const r = await signIn(s, device, "/agents");
    expect(r.status).toBe(200);
    expect((await r.json()) as unknown).toEqual({ next: "/agents" });
    const fresh = sessionOf(r);
    expect(fresh).toBeTruthy();
    const me = (await (await as(s, fresh)("/api/v1/me")).json()) as { email?: string };
    expect(me.email).toBe("ann@example.com");
    const after = (await (await as(s, fresh)("/api/v1/account/passkeys")).json()) as {
      passkeys: { last_used: string | null }[];
    };
    expect(after.passkeys[0]?.last_used).toBeTruthy();

    // Signing in by link again, with a passkey now, goes straight on.
    const link = await s.app.request("/api/v1/instance/people/ann/link", json({}));
    expect(link.status).toBe(201);
    const t = new URL(((await link.json()) as { link: string }).link).searchParams.get("t") ?? "";
    const again = await s.anon.request("/sign-in/link", {
      method: "POST",
      headers: { Origin: ORIGIN },
      body: new URLSearchParams({ t, next: "/agents" }),
      redirect: "manual",
    });
    expect(again.headers.get("Location")).toBe("/agents");
  });

  test("an answer works once, only for its own site, and never cross-site", async () => {
    const s = setup();
    const { secret } = await invited(s);
    const { device } = await addPasskey(s, secret);

    const options = await getOptions(await s.anon.request("/sign-in/passkey/options", json({})));
    const response = await device.get(options);
    expect((await s.anon.request("/sign-in/passkey", json({ response }))).status).toBe(200);
    // The same answer again: its challenge is used up.
    const replay = await s.anon.request("/sign-in/passkey", json({ response }));
    expect(replay.status).toBe(401);
    expect(sessionOf(replay)).toBe("");

    // An answer made for another site.
    const o2 = await getOptions(await s.anon.request("/sign-in/passkey/options", json({})));
    const phished = await device.get(o2, { origin: "https://evil.example" });
    expect((await s.anon.request("/sign-in/passkey", json({ response: phished }))).status).toBe(
      401,
    );

    // A passkey this instance never saw; its challenge is used up all the same.
    const stranger = await softPasskey(ORIGIN);
    const o3 = await getOptions(await s.anon.request("/sign-in/passkey/options", json({})));
    const unknown = await stranger.get(o3);
    expect((await s.anon.request("/sign-in/passkey", json({ response: unknown }))).status).toBe(
      401,
    );
    const n = s.db.query("SELECT COUNT(*) AS n FROM passkey_challenges WHERE challenge = ?");
    expect((n.get(o3.challenge) as { n: number }).n).toBe(0);

    // From another site, neither call is answered.
    for (const path of ["/sign-in/passkey/options", "/sign-in/passkey"]) {
      const r = await s.anon.request(path, {
        method: "POST",
        headers: { Origin: "https://evil.example", "Content-Type": "application/json" },
        body: "{}",
      });
      expect([path, r.status]).toEqual([path, 403]);
    }
  });

  test("an expired challenge, a removed passkey or a suspended account signs nobody in", async () => {
    const s = setup();
    const { secret } = await invited(s);
    const { device } = await addPasskey(s, secret);

    const old = await getOptions(await s.anon.request("/sign-in/passkey/options", json({})));
    s.db.run("UPDATE passkey_challenges SET expires = '2000-01-01T00:00:00.000Z'");
    const late = await s.anon.request(
      "/sign-in/passkey",
      json({ response: await device.get(old) }),
    );
    expect(late.status).toBe(401);
    expect(CHALLENGE_MINUTES).toBe(5);

    s.db.run("UPDATE users SET suspended = '2026-01-01' WHERE email = 'ann@example.com'");
    expect((await signIn(s, device)).status).toBe(401);
    s.db.run("UPDATE users SET suspended = NULL WHERE email = 'ann@example.com'");
    expect((await signIn(s, device)).status).toBe(200);

    const removed = await as(s, secret)(`/api/v1/account/passkeys/${device.id}`, {
      method: "DELETE",
      headers: { Origin: ORIGIN },
    });
    expect(removed.status).toBe(204);
    expect((await signIn(s, device)).status).toBe(401);
  });

  test("only the account's own pages manage its passkeys; removing a person removes theirs", async () => {
    const s = setup();
    const { secret } = await invited(s);
    const { device } = await addPasskey(s, secret);
    // A token never reaches them, even the person's own.
    const r = await s.anon.request("/api/v1/account/passkeys", {
      headers: { Authorization: "Bearer writer" },
    });
    expect(r.status).toBe(403);
    // Another account cannot remove it.
    const other = await s.stranger();
    const theirs = await other.app.request(`/api/v1/account/passkeys/${device.id}`, {
      method: "DELETE",
      headers: { Origin: ORIGIN },
    });
    expect(theirs.status).toBe(404);
    // Nor can anyone but the owner make someone a sign-in link.
    const link = await other.app.request("/api/v1/instance/people/ann/link", json({}));
    expect(link.status).toBe(404);
    // Adding another passkey leaves out the ones the account has.
    const browser = as(s, secret);
    const o = await createOptions(await browser("/api/v1/account/passkeys/options", json({})));
    expect(o.excludeCredentials).toEqual([
      { id: device.id, type: "public-key", transports: ["internal"] },
    ]);

    const removed = await s.app.request("/api/v1/instance/people/ann", {
      method: "DELETE",
      headers: { Origin: ORIGIN },
    });
    expect(removed.status).toBe(204);
    expect((s.db.query("SELECT COUNT(*) AS n FROM passkeys").get() as { n: number }).n).toBe(0);
    expect((await signIn(s, device)).status).toBe(401);
  });

  test("adding a passkey needs a session; signed out, the page goes to sign-in first", async () => {
    const s = setup();
    const r = await s.anon.request("/sign-in/passkey/new?next=%2Fagents", { redirect: "manual" });
    expect(r.status).toBe(302);
    expect(r.headers.get("Location")).toBe(
      `/sign-in?next=${encodeURIComponent("/sign-in/passkey/new?next=%2Fagents")}`,
    );
    const options = await s.anon.request("/api/v1/account/passkeys/options", json({}));
    expect(options.status).toBe(401);
  });

  test("the email sign-in page offers a passkey too, and the script is served", async () => {
    const s = setup();
    const page = await s.anon.request("/sign-in");
    const body = await page.text();
    expect(body).toContain('id="passkey-sign-in"');
    expect(body).toContain('name="email"');
    const js = await s.anon.request("/sign-in/passkey.js");
    expect(js.headers.get("Content-Type")).toContain("text/javascript");
    expect(await js.text()).toBe(PASSKEY_JS);
    // It parses as a module.
    expect(() => new Function(PASSKEY_JS.replace(/^export /gm, ""))).not.toThrow();
  });
});
