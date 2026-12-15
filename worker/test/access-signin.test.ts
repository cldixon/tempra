import { describe, expect, test } from "bun:test";
import { ACCESS_PATH, admit, type Door } from "../src/access-signin";
import type { User } from "../src/accounts";
import { SESSION_COOKIE } from "../src/session";
import { AUD, claims, signer, TEAM } from "./access-jwt";
import { ORIGIN, OWNER, setup } from "./harness";

type S = ReturnType<typeof setup>;

const signerReady = signer();

/** An instance signing in through Access, its keys the test signer's. */
async function accessInstance(
  extra: Record<string, string> = {},
  opts: { unclaimed?: boolean } = {},
) {
  const s = setup(opts);
  const k = await signerReady;
  Object.assign(s.env, { SIGNIN: "access", ACCESS_TEAM: TEAM, ACCESS_AUD: AUD, ...extra });
  s.deps.accessKeys = async () => [k.jwk];
  return { s, token: (email: string) => k.sign(claims(Date.now(), { email })) };
}

const viaAccess = (s: S, token: string | null, path = ACCESS_PATH) =>
  s.anon.request(path, {
    headers: token ? { "Cf-Access-Jwt-Assertion": token } : {},
    redirect: "manual",
  });

const users = (s: S, email: string) =>
  (s.db.query("SELECT COUNT(*) AS n FROM users WHERE email = ?").get(email) as { n: number }).n;

const sessionOf = (r: Response) =>
  new RegExp(`${SESSION_COOKIE}=([^;]+)`).exec(r.headers.get("Set-Cookie") ?? "")?.[1] ?? "";

describe("admit: who may come in for a verified email (TEMPRA-246)", () => {
  const person = (email: string): User => ({ id: `u-${email}`, email, actor: "", handle: "" });
  function door(accounts: string[], invites: string[]) {
    const made: string[] = [];
    const d: Door = {
      mayJoin: async (e) => accounts.includes(e) || invites.includes(e),
      user: async (e) => {
        if (!accounts.includes(e)) made.push(e);
        return person(e);
      },
      active: async (u) => !suspended.includes(u.email),
      session: async (u) => {
        sessions.push(u.email);
        return `secret-${u.id}`;
      },
    };
    return { d, made, sessions };
  }
  let suspended: string[] = [];
  const sessions: string[] = [];

  test("an account is signed in, an invited email made and signed in, anyone else refused", async () => {
    const { d, made } = door(["a@x.y"], ["b@x.y"]);
    expect(await admit("a@x.y", d)).toMatchObject({ ok: true, secret: "secret-u-a@x.y" });
    expect(await admit("b@x.y", d)).toMatchObject({ ok: true });
    expect(await admit("c@x.y", d)).toEqual({ ok: false, why: "not invited" });
    expect(made).toEqual(["b@x.y"]);
  });

  test("a suspended account is refused and gets no session", async () => {
    suspended = ["a@x.y"];
    sessions.length = 0;
    const { d } = door(["a@x.y"], []);
    expect(await admit("a@x.y", d)).toEqual({ ok: false, why: "suspended" });
    expect(sessions).toEqual([]);
    suspended = [];
  });
});

describe("the Worker is a gate of its own, whatever Access lets through", () => {
  test("a withdrawn invitation, a removed person and a lookalike email are all refused", async () => {
    const { s, token } = await accessInstance();
    await s.accounts.inviteEmail("bob@example.com");
    await s.accounts.uninviteEmail("bob@example.com");
    await s.accounts.user("ann@example.com");
    for (const email of [
      "bob@example.com",
      "ann@example.com.evil.example",
      "ann+x@example.com",
      "nn@example.com",
    ]) {
      const r = await viaAccess(s, await token(email));
      expect([email, r.status]).toEqual([email, 403]);
      expect(r.headers.get("Set-Cookie")).toBeNull();
      expect(await r.text()).toContain("<h1>No invitation</h1>");
      expect(users(s, email)).toBe(0);
    }
  });

  test("a suspended account is refused, with no session", async () => {
    const { s, token } = await accessInstance();
    await s.accounts.user("ann@example.com");
    s.db.run("UPDATE users SET suspended = ? WHERE email = ?", [
      new Date().toISOString(),
      "ann@example.com",
    ]);
    const r = await viaAccess(s, await token("ann@example.com"));
    expect(r.status).toBe(403);
    expect(r.headers.get("Set-Cookie")).toBeNull();
    expect(await r.text()).toContain("suspended");
  });

  test("an invitation made after Access was set up works at once, with no sync", async () => {
    const { s, token } = await accessInstance();
    const before = await viaAccess(s, await token("cat@example.com"));
    expect(before.status).toBe(403);
    await s.accounts.inviteEmail("cat@example.com");
    const after = await viaAccess(s, await token("cat@example.com"));
    expect(after.status).toBe(303);
    expect((await s.sessions.user(sessionOf(after)))?.email).toBe("cat@example.com");
  });

  test("a token whose email is not an email signs nobody in", async () => {
    const { s } = await accessInstance();
    const k = await signerReady;
    for (const email of ["", "not-an-email", 42]) {
      const t = await k.sign(claims(Date.now(), { email: email as string }));
      const r = await viaAccess(s, t);
      expect(r.status).toBe(403);
      expect(r.headers.get("Set-Cookie")).toBeNull();
    }
  });
});

describe("sign-in through Cloudflare Access (TEMPRA-246)", () => {
  test("/sign-in offers a passkey, and the owner the Access path, keeping a safe next (TEMPRA-327)", async () => {
    const { s } = await accessInstance();
    for (const [from, to] of [
      ["/sign-in?next=%2Fagents%3Fx%3D1", `${ACCESS_PATH}?next=%2Fagents%3Fx%3D1`],
      ["/sign-in", ACCESS_PATH],
      ["/sign-in?next=https%3A%2F%2Fevil.example", ACCESS_PATH],
      ["/sign-in?next=%2F%2Fevil.example", ACCESS_PATH],
      ["/sign-in?next=%2F%09%2Fevil.example", ACCESS_PATH],
    ]) {
      const r = await s.anon.request(from as string, { redirect: "manual" });
      expect([from, r.status]).toEqual([from, 200]);
      const body = await r.text();
      expect(body).toContain('id="passkey-sign-in"');
      expect(body).toContain('<script type="module" src="/sign-in/passkey.js"></script>');
      expect(body).toContain(
        `<a href="${(to as string).replace(/&/g, "&amp;")}">with Cloudflare Access</a>`,
      );
      expect(body).toContain("Ask the instance's owner for a sign-in link");
      // The page may run its one script, and fetch from this site only.
      expect(r.headers.get("Content-Security-Policy")).toContain("script-src 'self'");
      expect(r.headers.get("Content-Security-Policy")).toContain("connect-src 'self'");
    }
    // Email sign-in's posts and its code page go back to the page; no mail is sent.
    for (const path of ["/sign-in", "/sign-in/code"]) {
      const r = await s.anon.request(path, {
        method: "POST",
        headers: { Origin: ORIGIN },
        body: new URLSearchParams({ email: "a@example.com" }),
        redirect: "manual",
      });
      expect([path, r.status, r.headers.get("Location")]).toEqual([path, 303, "/sign-in"]);
    }
    // A sign-in link is the owner's to make here, and a dead one says so.
    const dead = await s.anon.request("/sign-in/link", {
      method: "POST",
      headers: { Origin: ORIGIN },
      body: new URLSearchParams({ t: "nope" }),
      redirect: "manual",
    });
    expect(dead.status).toBe(400);
    expect(s.outbox).toHaveLength(0);
    // A page load without a session still goes to /sign-in first.
    expect((await s.anon.request("/agents", { redirect: "manual" })).headers.get("Location")).toBe(
      "/sign-in?next=%2Fagents",
    );
  });

  test("before the instance is claimed, sign-in goes to /claim, not to Access", async () => {
    const { s, token } = await accessInstance({}, { unclaimed: true });
    for (const path of ["/sign-in", "/sign-in?next=%2Fagents", ACCESS_PATH]) {
      const r = await s.anon.request(path, { redirect: "manual" });
      expect([path, r.status, r.headers.get("Location")]).toEqual([path, 302, "/claim"]);
    }
    await s.accounts.inviteEmail("bob@example.com");
    const r = await viaAccess(s, await token("bob@example.com"));
    expect([r.status, r.headers.get("Location")]).toEqual([302, "/claim"]);
    expect(r.headers.get("Set-Cookie")).toBeNull();
    expect(users(s, "bob@example.com")).toBe(0);
  });

  test("someone signed in goes from /sign-in straight on", async () => {
    const { s } = await accessInstance();
    const r = await s.app.request("/sign-in?next=%2Fagents", { redirect: "manual" });
    expect([r.status, r.headers.get("Location")]).toEqual([302, "/agents"]);
  });

  test("an existing account is signed in and sent to next", async () => {
    const { s, token } = await accessInstance();
    const user = await s.accounts.user("ann@example.com");
    const r = await viaAccess(s, await token("Ann@Example.com"), `${ACCESS_PATH}?next=%2Fagents`);
    expect(r.status).toBe(303);
    expect(r.headers.get("Location")).toBe("/agents");
    expect(r.headers.get("Set-Cookie")).toContain("HttpOnly");
    expect((await s.sessions.user(sessionOf(r)))?.id).toBe(user.id);
  });

  test("an invited email gets its account and is signed in", async () => {
    const { s, token } = await accessInstance();
    await s.accounts.inviteEmail("bob@example.com");
    expect(users(s, "bob@example.com")).toBe(0);
    const r = await viaAccess(s, await token("bob@example.com"));
    expect(r.status).toBe(303);
    expect(r.headers.get("Location")).toBe("/");
    expect(users(s, "bob@example.com")).toBe(1);
    expect((await s.sessions.user(sessionOf(r)))?.email).toBe("bob@example.com");
  });

  test("a stranger is refused, and no account is made", async () => {
    const { s, token } = await accessInstance();
    const r = await viaAccess(s, await token("eve@example.com"));
    expect(r.status).toBe(403);
    expect(r.headers.get("Set-Cookie")).toBeNull();
    const html = await r.text();
    // Only that this email has no invitation, and where invitations come from: nothing of who
    // owns the instance or what is on it.
    expect(html).toContain("<h1>No invitation</h1>");
    expect(html).toContain(
      "eve@example.com has no invitation to this private Tempra instance. Invitations come from its owner.",
    );
    for (const leak of [OWNER.email, `@${OWNER.handle}`, "demo", "request", "join", "waitlist"]) {
      expect([leak, html.includes(leak)]).toEqual([leak, false]);
    }
    expect(html).toContain(`https://${TEAM}/cdn-cgi/access/logout`);
    expect(users(s, "eve@example.com")).toBe(0);
  });

  test("a missing, forged or misaddressed token signs nobody in", async () => {
    const { s } = await accessInstance();
    await s.accounts.user("ann@example.com");
    const other = await signer();
    const forged = await other.sign(claims(Date.now(), { email: "ann@example.com" }));
    const k = await signerReady;
    const wrongAud = await k.sign(claims(Date.now(), { email: "ann@example.com", aud: ["x"] }));
    for (const token of [null, forged, wrongAud]) {
      const r = await viaAccess(s, token);
      expect(r.status).toBe(403);
      expect(r.headers.get("Set-Cookie")).toBeNull();
    }
  });

  test("next is validated as sign-in validates it", async () => {
    const { s, token } = await accessInstance();
    await s.accounts.user("ann@example.com");
    for (const bad of [
      "https://evil.example/",
      "//evil.example",
      "/\\evil.example",
      "/\t/evil.example",
    ]) {
      const r = await viaAccess(
        s,
        await token("ann@example.com"),
        `${ACCESS_PATH}?next=${encodeURIComponent(bad)}`,
      );
      expect([bad, r.headers.get("Location")]).toEqual([bad, "/"]);
    }
  });

  test("without the application's team and audience it says sign-in is not set up", async () => {
    const { s, token } = await accessInstance({ ACCESS_TEAM: "", ACCESS_AUD: "" });
    const r = await viaAccess(s, await token("ann@example.com"));
    expect(r.status).toBe(503);
  });

  test("email mode leaves the path a 404 and sign-in as it was", async () => {
    const { s, token } = await accessInstance({ SIGNIN: "email" });
    await s.accounts.user("ann@example.com");
    const r = await viaAccess(s, await token("ann@example.com"));
    expect(r.status).toBe(404);
    expect(r.headers.get("Set-Cookie")).toBeNull();
    const post = await s.anon.request(ACCESS_PATH, {
      method: "POST",
      headers: { Origin: ORIGIN },
      body: new URLSearchParams({ email: "ann@example.com" }),
    });
    expect(post.status).toBe(404);
    expect((await s.anon.request("/sign-in")).status).toBe(200);
  });

  test("sign-out ends the session, then Access's", async () => {
    const { s, token } = await accessInstance();
    await s.accounts.user("ann@example.com");
    const secret = sessionOf(await viaAccess(s, await token("ann@example.com")));
    for (const path of ["/sign-out", "/sign-out/everywhere"]) {
      const r = await s.anon.request(path, {
        method: "POST",
        headers: { Origin: ORIGIN, Cookie: `${SESSION_COOKIE}=${secret}` },
        redirect: "manual",
      });
      expect(r.status).toBe(303);
      expect(r.headers.get("Location")).toBe(`https://${TEAM}/cdn-cgi/access/logout`);
      expect(r.headers.get("Set-Cookie")).toContain("Max-Age=0");
    }
    expect(await s.sessions.user(secret)).toBeNull();
    // A cross-site sign-out is still refused, and not sent on.
    const r = await s.anon.request("/sign-out", {
      method: "POST",
      headers: { Origin: "https://evil.example" },
      redirect: "manual",
    });
    expect(r.status).toBe(403);
  });

  test("email mode signs out to /sign-in as before", async () => {
    const { s } = await accessInstance({ SIGNIN: "email" });
    const r = await s.app.request("/sign-out", {
      method: "POST",
      headers: { Origin: ORIGIN },
      redirect: "manual",
    });
    expect(r.headers.get("Location")).toBe("/sign-in");
  });
});

describe("local dev's stand-in for Access (TEMPRA-246)", () => {
  const devPost = (s: S, email: string, origin = ORIGIN, base = ORIGIN) =>
    s.anon.request(new URL(ACCESS_PATH, base).toString(), {
      method: "POST",
      headers: { Origin: origin },
      body: new URLSearchParams({ email, next: "/agents" }),
      redirect: "manual",
    });

  test("with DEV_SIGNIN on a loopback host, a form signs in as the email typed", async () => {
    const { s } = await accessInstance({ DEV_SIGNIN: "1", ACCESS_TEAM: "", ACCESS_AUD: "" });
    const form = await viaAccess(s, null, `${ACCESS_PATH}?next=%2Fagents`);
    expect(form.status).toBe(200);
    const html = await form.text();
    expect(html).toContain(`action="${ACCESS_PATH}"`);
    expect(html).toContain('value="/agents"');
    await s.accounts.user("ann@example.com");
    const r = await devPost(s, "Ann@Example.com");
    expect(r.status).toBe(303);
    expect(r.headers.get("Location")).toBe("/agents");
    expect((await s.sessions.user(sessionOf(r)))?.email).toBe("ann@example.com");
    // The same rule: a stranger is refused, a cross-site post too.
    expect((await devPost(s, "eve@example.com")).status).toBe(403);
    expect(users(s, "eve@example.com")).toBe(0);
    expect((await devPost(s, "ann@example.com", "https://evil.example")).status).toBe(403);
    expect((await devPost(s, "nope")).status).toBe(400);
  });

  test("never off loopback, and never without DEV_SIGNIN", async () => {
    const remote = await accessInstance({ DEV_SIGNIN: "1" });
    await remote.s.accounts.user("ann@example.com");
    const far = "https://docs.acme.example";
    const r = await devPost(remote.s, "ann@example.com", far, far);
    expect(r.status).toBe(404);
    expect(r.headers.get("Set-Cookie")).toBeNull();
    const get = await remote.s.anon.request(`${far}${ACCESS_PATH}`, { redirect: "manual" });
    expect(get.status).toBe(403);

    const off = await accessInstance();
    await off.s.accounts.user("ann@example.com");
    expect((await devPost(off.s, "ann@example.com")).status).toBe(404);
    expect((await viaAccess(off.s, null)).status).toBe(403);
  });
});
