import { describe, expect, test } from "bun:test";
import { instanceOps } from "../src/instance";
import { LIB, ORIGIN, setup } from "./harness";

// The owner's instance settings (TEMPRA-323, tempra-dev service/instances.md): the routes under
// /api/v1/instance/, the owner's alone with a session, on the harness's real account SQL.

const settle = () => new Promise((r) => setTimeout(r, 10));

function world() {
  const s = setup();
  return { s, ops: instanceOps(s.deps, ORIGIN) };
}

type S = ReturnType<typeof setup>;
const call = (app: S["app"], path: string, method = "GET", body?: unknown) =>
  app.request(path, {
    method,
    headers: { Origin: ORIGIN, "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

interface PeopleAnswer {
  people: { handle: string; email: string; owner: boolean; create_libraries: boolean }[];
  invited: { email: string; invited: string }[];
}
const peopleOf = async (s: S) =>
  (await (await call(s.app, "/api/v1/instance/people")).json()) as PeopleAnswer;

describe("the owner's instance settings, over the API", () => {
  test("the instance: sign-in, @tempra and the limits at their defaults", async () => {
    const { s } = world();
    const r = await call(s.app, "/api/v1/instance");
    expect(r.status).toBe(200);
    expect((await r.json()) as unknown).toEqual({
      signin: "email",
      agent: { on: false, daily_usd: 5 },
      limits: {
        libraries: { value: 10, default: 10, set: false },
        tokens: { value: 50, default: 50, set: false },
        storage_mb: { value: 100, default: 100, set: false },
      },
    });
    // The storage default is the deployment's LIBRARY_STORAGE_MB.
    Object.assign(s.env, { SIGNIN: "access", LIBRARY_STORAGE_MB: "250" });
    const on = (await (await call(s.app, "/api/v1/instance")).json()) as {
      signin: string;
      limits: { storage_mb: unknown };
    };
    expect([on.signin, on.limits.storage_mb]).toEqual([
      "access",
      { value: 250, default: 250, set: false },
    ]);
  });

  test("the limits: a number, null for no limit, or back to the default", async () => {
    const { s } = world();
    const put = (body: unknown) => call(s.app, "/api/v1/instance/limits", "PUT", body);
    const set = await put({ libraries: 3, storage_mb: null });
    expect(set.status).toBe(200);
    expect((await set.json()) as unknown).toEqual({
      libraries: { value: 3, default: 10, set: true },
      tokens: { value: 50, default: 50, set: false },
      storage_mb: { value: null, default: 100, set: true },
    });
    // Stored as the migration says: 0 is no limit; a field left out kept its value.
    expect((await s.accounts.instance()).limits).toEqual({
      libraries: 3,
      tokens: null,
      storageMb: 0,
    });
    const back = await put({ libraries: "default", tokens: 7 });
    expect(((await back.json()) as { libraries: unknown }).libraries).toEqual({
      value: 10,
      default: 10,
      set: false,
    });
    expect((await s.accounts.instance()).limits).toEqual({
      libraries: null,
      tokens: 7,
      storageMb: 0,
    });
    for (const bad of [
      { libraries: 0 },
      { tokens: -1 },
      { storage_mb: 2.5 },
      { tokens: "9" },
      {},
    ]) {
      expect((await put(bad)).status).toBe(400);
    }
    expect((await put({ libraries: 1_000_001 })).status).toBe(400);
    expect((await s.accounts.instance()).limits.tokens).toBe(7);
  });

  test("@tempra's daily cap is set, and null goes back to the default", async () => {
    const { s } = world();
    const set = await call(s.app, "/api/v1/instance/agent", "PUT", { daily_usd: 12 });
    expect(set.status).toBe(200);
    expect((await set.json()) as unknown).toEqual({ daily_usd: 12 });
    expect((await s.accounts.instance()).agentDailyUsd).toBe(12);
    for (const bad of [-1, 2.5, "3"]) {
      const r = await call(s.app, "/api/v1/instance/agent", "PUT", { daily_usd: bad });
      expect(r.status).toBe(400);
    }
    const reset = await call(s.app, "/api/v1/instance/agent", "PUT", { daily_usd: null });
    expect((await reset.json()) as unknown).toEqual({ daily_usd: 5 });
  });

  test("invite lists the email as invited until it has an account; uninvite takes it off", async () => {
    const { s } = world();
    s.outbox.length = 0;
    const r = await call(s.app, "/api/v1/instance/invites", "POST", { email: " Ann@Example.com" });
    expect(r.status).toBe(201);
    expect((await r.json()) as unknown).toEqual({
      email: "ann@example.com",
      outcome: "invited",
      link: expect.stringMatching(/^https?:\/\/[^/]+\/sign-in\/link\?t=[0-9a-f]+$/),
    });
    const again = await call(s.app, "/api/v1/instance/invites", "POST", {
      email: "ann@example.com",
    });
    expect([again.status, ((await again.json()) as { outcome: string }).outcome]).toEqual([
      200,
      "already",
    ]);
    expect((await call(s.app, "/api/v1/instance/invites", "POST", { email: "nope" })).status).toBe(
      400,
    );
    await settle();
    expect(s.outbox.filter((m) => m.to === "ann@example.com")).toHaveLength(1);
    expect((await peopleOf(s)).invited.map((i) => i.email)).toEqual(["ann@example.com"]);
    const gone = await call(s.app, "/api/v1/instance/invites/ann%40example.com", "DELETE");
    expect(gone.status).toBe(204);
    expect((await peopleOf(s)).invited).toEqual([]);
    expect(await s.accounts.mayJoin("ann@example.com")).toBe(false);
    const missing = await call(s.app, "/api/v1/instance/invites/ann%40example.com", "DELETE");
    expect(missing.status).toBe(404);
    // Once an invited email has an account, it is listed among the people, not as invited.
    await call(s.app, "/api/v1/instance/invites", "POST", { email: "bea@example.com" });
    await s.accounts.user("bea@example.com");
    const after = await peopleOf(s);
    expect(after.invited).toEqual([]);
    expect(after.people.map((p) => [p.handle, p.owner, p.create_libraries])).toEqual([
      ["owner", true, true],
      ["bea", false, false],
    ]);
  });

  test("removing a person ends their way in; never the owner, nor someone who owns a library", async () => {
    const { s } = world();
    await call(s.app, "/api/v1/instance/invites", "POST", { email: "cat@example.com" });
    const cat = await s.accounts.user("cat@example.com");
    await s.accounts.share(LIB.id, cat.id, "read", null);
    const session = s.sessionFor(cat.id);
    expect(session).toBeTruthy();
    const removed = await call(s.app, `/api/v1/instance/people/${cat.handle}`, "DELETE");
    expect(removed.status).toBe(204);
    expect(await s.accounts.account(cat.id)).toBeNull();
    expect(await s.accounts.memberRole(LIB.id, cat.id)).toBeNull();
    expect(await s.accounts.mayJoin("cat@example.com")).toBe(false);
    expect((await peopleOf(s)).people.map((p) => p.handle)).toEqual(["owner"]);
    const owner = await call(s.app, "/api/v1/instance/people/owner", "DELETE");
    expect([owner.status, ((await owner.json()) as { code: string }).code]).toEqual([
      409,
      "instance_owner",
    ]);
    const other = await s.stranger();
    const owns = await call(s.app, `/api/v1/instance/people/${other.user.handle}`, "DELETE");
    expect([owns.status, ((await owns.json()) as { code: string }).code]).toEqual([
      409,
      "owns_libraries",
    ]);
    expect(await s.accounts.account(other.user.id)).toBeTruthy();
    expect((await call(s.app, "/api/v1/instance/people/nobody", "DELETE")).status).toBe(404);
  });

  test("activity is there without USAGE: it is counted from D1", async () => {
    const { s } = world();
    const r = await call(s.app, "/api/v1/instance/activity");
    expect(r.status).toBe(200);
    const a = (await r.json()) as { accounts: number; people: { day: number } };
    expect(a.accounts).toBeGreaterThan(0);
    expect(a.people.day).toBe(1);
  });

  test("a member, a stranger, a token or a post from elsewhere gets nothing", async () => {
    const { s } = world();
    Object.assign(s.env, { USAGE: { writeDataPoint() {} } });
    const reader = await s.accounts.user("reader@example.com");
    await s.accounts.share(LIB.id, reader.id, "read", null);
    const member = s.client(s.sessionFor(reader.id));
    const other = (await s.stranger()).app;
    const routes: [string, string, unknown?][] = [
      ["/api/v1/instance", "GET"],
      ["/api/v1/instance/agent", "PUT", { daily_usd: 100 }],
      ["/api/v1/instance/limits", "PUT", { libraries: null }],
      ["/api/v1/instance/people", "GET"],
      ["/api/v1/instance/people/owner", "PUT", { create_libraries: true }],
      ["/api/v1/instance/people/reader", "DELETE"],
      ["/api/v1/instance/invites", "POST", { email: "x@example.com" }],
      ["/api/v1/instance/invites/x%40example.com", "DELETE"],
      ["/api/v1/instance/activity", "GET"],
    ];
    for (const [path, method, body] of routes) {
      for (const who of [member, other]) {
        const r = await call(who, path, method, body);
        expect(`${method} ${path} ${r.status}`).toBe(`${method} ${path} 404`);
      }
      const token = await s.anon.request(path, {
        method,
        headers: { Authorization: "Bearer human", "Content-Type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      expect([200, 201, 204]).not.toContain(token.status);
    }
    expect(await s.accounts.account(reader.id)).toBeTruthy();
    expect((await s.accounts.instance()).agentDailyUsd).toBe(5);
    expect((await s.accounts.instance()).limits.libraries).toBeNull();
    expect(await s.accounts.mayJoin("x@example.com")).toBe(false);
    const forged = await s.app.request("/api/v1/instance/invites", {
      method: "POST",
      headers: { Origin: "https://evil.example", "Content-Type": "application/json" },
      body: JSON.stringify({ email: "x@example.com" }),
    });
    expect(forged.status).toBe(403);
  });
});

describe("inviting to the instance", () => {
  test("invite adds the email, mails them once, and lists them as not signed up", async () => {
    const { s, ops } = world();
    s.outbox.length = 0;
    const first = await ops.invite("  Friend@Example.com ");
    expect(first.outcome).toBe("invited");
    // The owner gets the link to copy too (TEMPRA-327), the same one the mail carries.
    expect(first.link).toMatch(new RegExp(`^${ORIGIN}/sign-in/link\\?t=[0-9a-f]+$`));
    const again = await ops.invite("friend@example.com");
    expect(again.outcome).toBe("already");
    expect(again.link).toBeTruthy();
    expect(again.link).not.toBe(first.link);
    expect(await ops.invite("not an email")).toEqual({ outcome: "bad_email" });
    await settle();
    const mail = s.outbox.filter((m) => m.to === "friend@example.com");
    expect(mail.map((m) => m.subject)).toEqual(["You're in: Tempra"]);
    // One button signs them in (TEMPRA-287): an invitation link, no code.
    expect(mail[0]?.text).toContain(`Sign in to Tempra:\n${ORIGIN}/sign-in/link?t=`);
    expect(mail[0]?.text).toContain("Works once, within 7 days.");
    expect(mail[0]?.text).not.toMatch(/code/i);
    expect(mail[0]?.html).toContain(">Sign in to Tempra</a>");
    const people = await peopleOf(s);
    expect(people.invited.map((p) => p.email)).toEqual(["friend@example.com"]);
    expect(people.people.map((p) => p.email)).toEqual(["owner@example.com"]);
    expect(await s.accounts.mayJoin("friend@example.com")).toBe(true);
  });

  test("the invitation signs in with one click, once, within 7 days (TEMPRA-287)", async () => {
    const { s, ops } = world();
    s.outbox.length = 0;
    expect((await ops.invite("friend@example.com")).outcome).toBe("invited");
    await settle();
    const text = s.outbox.find((m) => m.to === "friend@example.com")?.text ?? "";
    const link = /\/sign-in\/link\?t=([0-9a-f]+)/.exec(text);
    expect(link).toBeTruthy();
    const t = link?.[1] ?? "";
    // GET names the email and uses nothing up, however often a scanner fetches it.
    for (let i = 0; i < 2; i++) {
      const page = await s.anon.request(`/sign-in/link?t=${t}`);
      const body = await page.text();
      expect(body).toContain("<h1>You're in</h1>");
      expect(body).toContain(
        "Continue as <strong>friend@example.com</strong> to set up your account.",
      );
    }
    // Outside the sign-in link limits: five sign-in emails an hour still go out.
    for (let i = 0; i < 5; i++) {
      expect(await s.deps.sessions.createLink("friend@example.com", null)).toBeTruthy();
    }
    const post = () =>
      s.anon.request("/sign-in/link", {
        method: "POST",
        headers: { Origin: ORIGIN },
        body: new URLSearchParams({ t, next: "/" }),
        redirect: "manual",
      });
    const first = await post();
    expect(first.status).toBe(303);
    expect(first.headers.get("Set-Cookie")).toContain("__Host-tempra_session=");
    // Used: the link opens sign-in with the address filled in, on GET and on POST.
    const again = await post();
    expect([again.status, again.headers.get("Location")]).toEqual([
      303,
      "/sign-in?email=friend%40example.com",
    ]);
    const opened = await s.anon.request(`/sign-in/link?t=${t}`, { redirect: "manual" });
    expect(opened.headers.get("Location")).toBe("/sign-in?email=friend%40example.com");
    const form = await (await s.anon.request("/sign-in?email=friend%40example.com")).text();
    expect(form).toContain('value="friend@example.com"');
  });

  test("an expired invitation link opens sign-in with its address", async () => {
    const { s, ops } = world();
    s.outbox.length = 0;
    await ops.invite("friend@example.com");
    await settle();
    const t = /\/sign-in\/link\?t=([0-9a-f]+)/.exec(s.outbox[0]?.text ?? "")?.[1] ?? "";
    s.db.run(
      "UPDATE sign_in_links SET expires = '2000-01-01T00:00:00.000Z' WHERE purpose = 'invitation'",
    );
    const r = await s.anon.request(`/sign-in/link?t=${t}`, { redirect: "manual" });
    expect(r.headers.get("Location")).toBe("/sign-in?email=friend%40example.com");
    // An unknown link is the plain expired page.
    const unknown = await s.anon.request("/sign-in/link?t=00ff");
    expect(unknown.status).toBe(400);
    expect(await unknown.text()).toContain("expired or was already used");
  });

  test("activity counts people by session and agents by when they were seen", async () => {
    const { s, ops } = world();
    const now = Date.now();
    const before = await ops.activity(now);
    expect(before.accounts).toBeGreaterThan(0);
    expect(before.libraries).toBeGreaterThan(0);
    // The demo owner's session is from now: active in every window.
    expect(before.people).toEqual({ day: 1, week: 1, month: 1 });
    // Ten days on, the session is outside the day and the week but inside the month.
    const later = await ops.activity(now + 10 * 86_400_000);
    expect(later.people).toEqual({ day: 0, week: 0, month: 1 });
    // A second account's session seen now counts once more.
    const other = await s.stranger();
    expect(other.user).toBeTruthy();
    expect((await ops.activity(now)).people.day).toBe(2);
  });
});

describe("the app's /waitlist (TEMPRA-244: no waitlist)", () => {
  test("is gone, for the owner too", async () => {
    const { s } = world();
    expect((await s.app.request("/waitlist")).status).toBe(404);
  });
});
