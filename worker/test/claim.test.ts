import { describe, expect, test } from "bun:test";
import { normalizeCode, setupCodeMatches } from "../src/claim";
import { SESSION_COOKIE } from "../src/session";
import { ORIGIN, SETUP_CODE, setup } from "./harness";

// Claiming an instance (TEMPRA-244, tempra-dev service/instances.md): the setup code and the
// owner's email make the owner, once.

type S = ReturnType<typeof setup>;

function claim(s: S, fields: Record<string, string>, headers: Record<string, string> = {}) {
  return s.anon.request("/claim", {
    method: "POST",
    headers: { Origin: ORIGIN, ...headers },
    body: new URLSearchParams(fields),
    redirect: "manual",
  });
}

const sessionOf = (r: Response) =>
  new RegExp(`${SESSION_COOKIE}=([^;]+)`).exec(r.headers.get("Set-Cookie") ?? "")?.[1] ?? "";

describe("claiming an instance", () => {
  test("unclaimed: / and /sign-in go to /claim, which asks for the code and an email", async () => {
    const s = setup({ unclaimed: true });
    for (const path of ["/", "/sign-in"]) {
      const r = await s.anon.request(path, {
        headers: { Accept: "text/html" },
        redirect: "manual",
      });
      expect([path, r.status, r.headers.get("Location")]).toEqual([path, 302, "/claim"]);
    }
    const page = await s.anon.request("/claim");
    expect(page.status).toBe(200);
    expect(page.headers.get("Cache-Control")).toBe("no-store");
    expect(page.headers.get("Content-Security-Policy")).toContain("default-src 'none'");
    const html = await page.text();
    expect(html).toContain("<h1>Claim this Tempra</h1>");
    expect(html).toContain('name="code"');
    expect(html).toContain('name="email"');
    expect(html).not.toContain("<script");
  });

  test("the right code and an email make the owner, signed in, on to first run", async () => {
    const s = setup({ unclaimed: true });
    // Typed loosely: spaces, dashes and case are ignored.
    const r = await claim(s, { code: ` ${SETUP_CODE.toUpperCase()} `, email: "Boss@Example.com" });
    expect(r.status).toBe(303);
    expect(r.headers.get("Location")).toBe("/");
    const secret = sessionOf(r);
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    const asBoss = { Cookie: `${SESSION_COOKIE}=${secret}` };
    const home = await s.anon.request("/", { headers: asBoss, redirect: "manual" });
    expect(home.headers.get("Location")).toBe("/welcome");
    const me = (await (await s.anon.request("/api/v1/me", { headers: asBoss })).json()) as {
      handle: string;
      owner: boolean;
      create_libraries: boolean;
    };
    expect(me).toMatchObject({ handle: "boss", owner: true, create_libraries: true });
    expect((await s.accounts.instance()).owner).toBe(
      (await s.accounts.findAccount({ email: "boss@example.com" }))?.id ?? "",
    );
    // Claimed: the page says so and links sign-in; the code works no more.
    const again = await s.anon.request("/claim");
    expect(await again.text()).toContain("Already claimed");
    const second = await claim(s, { code: SETUP_CODE, email: "thief@example.com" });
    expect(second.status).toBe(200);
    expect(await second.text()).toContain('href="/sign-in"');
    expect(await s.accounts.findAccount({ email: "thief@example.com" })).toBeNull();
    // Signed out, / goes to sign-in now.
    const out = await s.anon.request("/", { headers: { Accept: "text/html" }, redirect: "manual" });
    expect(out.headers.get("Location")).toBe("/sign-in?next=%2F");
  });

  test("a wrong code, a bad email, or a post from elsewhere is refused and claims nothing", async () => {
    const s = setup({ unclaimed: true });
    const wrong = await claim(s, { code: "not-the-code", email: "a@example.com" });
    expect(wrong.status).toBe(400);
    expect(await wrong.text()).toContain("That setup code is not right.");
    const bad = await claim(s, { code: SETUP_CODE, email: "not an email" });
    expect(bad.status).toBe(400);
    const forged = await claim(
      s,
      { code: SETUP_CODE, email: "a@example.com" },
      { Origin: "https://evil.example" },
    );
    expect(forged.status).toBe(403);
    expect((await s.accounts.instance()).owner).toBeNull();
  });

  test("guessing is rate limited per address", async () => {
    const s = setup({ unclaimed: true });
    const keys: string[] = [];
    s.deps.rateLimit = async (kind, key) => {
      keys.push(`${kind}:${key}`);
      return false;
    };
    const r = await claim(
      s,
      { code: SETUP_CODE, email: "a@example.com" },
      { "CF-Connecting-IP": "203.0.113.9" },
    );
    expect(r.status).toBe(429);
    expect(r.headers.get("Retry-After")).toBe("60");
    expect(keys).toEqual(["write:claim:203.0.113.9"]);
    expect((await s.accounts.instance()).owner).toBeNull();
  });

  test("with no SETUP_CODE there is no way to claim", async () => {
    const s = setup({ unclaimed: true });
    Object.assign(s.env, { SETUP_CODE: "" });
    expect((await s.anon.request("/claim")).status).toBe(503);
    expect((await claim(s, { code: "", email: "a@example.com" })).status).toBe(503);
  });

  test("the code compares in constant time over hashes, loosely typed", () => {
    expect(normalizeCode(" Ab-C d ")).toBe("abcd");
    expect(setupCodeMatches("abcd-efgh", "ABCD EFGH")).toBe(true);
    expect(setupCodeMatches("abcd-efgh", "abcd-efg")).toBe(false);
    expect(setupCodeMatches(undefined, "")).toBe(false);
    expect(setupCodeMatches("", "")).toBe(false);
  });

  test("claiming with an existing account's email makes that account the owner", async () => {
    const s = setup({ unclaimed: true });
    const r = await claim(s, { code: SETUP_CODE, email: "owner@example.com" });
    expect(r.status).toBe(303);
    expect((await s.accounts.instance()).owner).toBe("user_1");
  });
});

describe("the owner's people (TEMPRA-244)", () => {
  const put = (app: S["app"], handle: string, body: unknown) =>
    app.request(`/api/v1/instance/people/${handle}`, {
      method: "PUT",
      headers: { Origin: ORIGIN, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

  test("the owner lists people and allows or stops one creating libraries", async () => {
    const s = setup();
    const guest = await s.accounts.user("guest@example.com");
    const list = async () =>
      (
        (await (await s.app.request("/api/v1/instance/people")).json()) as {
          people: { handle: string; owner: boolean; create_libraries: boolean }[];
        }
      ).people;
    expect((await list()).map((p) => [p.handle, p.owner, p.create_libraries])).toEqual([
      ["owner", true, true],
      ["guest", false, false],
    ]);
    const on = await put(s.app, guest.handle, { create_libraries: true });
    expect(on.status).toBe(200);
    expect((await on.json()) as unknown).toEqual({ handle: "guest", create_libraries: true });
    expect(await s.accounts.mayCreateLibraries(guest.id)).toBe(true);
    expect((await put(s.app, guest.handle, { create_libraries: false })).status).toBe(200);
    expect(await s.accounts.mayCreateLibraries(guest.id)).toBe(false);
    expect((await put(s.app, guest.handle, { create_libraries: "yes" })).status).toBe(400);
    expect((await put(s.app, "nobody", { create_libraries: true })).status).toBe(404);
  });

  test("anyone else, a token, or a post from elsewhere is refused", async () => {
    const s = setup();
    const other = await s.stranger();
    expect((await other.app.request("/api/v1/instance/people")).status).toBe(404);
    expect((await put(other.app, "stranger", { create_libraries: true })).status).toBe(404);
    const token = await s.anon.request("/api/v1/instance/people", {
      headers: { Authorization: "Bearer human" },
    });
    expect(token.status).not.toBe(200);
    const forged = await s.app.request("/api/v1/instance/people/stranger", {
      method: "PUT",
      headers: { Origin: "https://evil.example", "Content-Type": "application/json" },
      body: JSON.stringify({ create_libraries: false }),
    });
    expect(forged.status).toBe(403);
  });
});
