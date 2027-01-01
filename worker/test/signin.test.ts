import type { SQLQueryBindings } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { createOwnerLink, OWNER_LINK_MINUTES, type Sql } from "../src/claim-owner";
import {
  CODE_TRIES,
  LINKS_PER_EMAIL_AND_IP_HOUR,
  LINKS_PER_EMAIL_HOUR,
  newCode,
  normalizeCode,
  SESSION_COOKIE,
  safeNext,
} from "../src/session";
import { signInMail } from "../src/signin";
import { ORIGIN, setup } from "./harness";

type S = ReturnType<typeof setup>;
const form = (fields: Record<string, string>) => new URLSearchParams(fields);

/** A form post; settles what it left running, since a sign-in link is mailed after the answer. */
async function post(s: S, path: string, fields: Record<string, string>, origin = ORIGIN) {
  const r = await s.anon.request(path, {
    method: "POST",
    headers: { Origin: origin },
    body: form(fields),
    redirect: "manual",
  });
  await s.settled();
  return r;
}

/** Asks for a link; returns the secret and `next` from the email that was sent. */
async function askLink(s: S, email: string, next = "/") {
  const sent = s.outbox.length;
  const r = await post(s, "/sign-in", { email, next });
  expect(r.status).toBe(200);
  expect(await r.text()).toContain("Check your email");
  const mail = s.outbox[sent];
  if (!mail) return null;
  const url = new URL(/https?:\/\/\S+/.exec(mail.text)?.[0] ?? "");
  return { t: url.searchParams.get("t") ?? "", next: url.searchParams.get("next") ?? "", url };
}

async function signIn(s: S, email: string, next = "/") {
  const link = await askLink(s, email, next);
  if (!link) throw new Error("no email");
  const r = await post(s, "/sign-in/link", { t: link.t, next: link.next });
  expect(r.status).toBe(303);
  const cookie = r.headers.get("Set-Cookie") ?? "";
  const secret = new RegExp(`${SESSION_COOKIE}=([^;]+)`).exec(cookie)?.[1] ?? "";
  return { r, cookie, secret, link };
}

const withSession = (secret: string) => ({ Cookie: `${SESSION_COOKIE}=${secret}` });

/** Puts emails on the instance's invite list, the one way in for someone new (TEMPRA-244). */
function invite(s: S, ...emails: string[]) {
  for (const email of emails) {
    s.db.run("INSERT OR IGNORE INTO invites (email, created) VALUES (?, 'now')", [email]);
  }
}

describe("magic-link sign-in (v2 spec: Accounts and sign-in)", () => {
  test("a page load without a session goes to sign-in, keeping where it was going", async () => {
    const s = setup();
    const r = await s.anon.request("/agents?x=1");
    expect(r.status).toBe(302);
    expect(r.headers.get("Location")).toBe("/sign-in?next=%2Fagents%3Fx%3D1");
    const page = await s.anon.request("/sign-in?next=%2Fagents");
    const html = await page.text();
    expect(page.status).toBe(200);
    expect(html).toContain('name="next" value="/agents"');
  });

  test("an invited email: link, continue, session; the link works once", async () => {
    const s = setup();
    invite(s, "new.person@example.com");
    expect((await post(s, "/sign-in", { email: "a@b.c" }, "https://evil.example")).status).toBe(
      403,
    );
    const bad = await post(s, "/sign-in", { email: "not an email" });
    expect(bad.status).toBe(400);
    expect(s.outbox).toHaveLength(0);

    const { r, cookie, secret, link } = await signIn(s, "New.Person@Example.com", "/agents");
    expect(s.outbox[0]?.to).toBe("new.person@example.com");
    expect(s.outbox[0]?.text).toContain("within 15 minutes");
    expect(r.headers.get("Location")).toBe("/agents");
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("Secure");
    expect(cookie).toContain("SameSite=Lax");
    expect(cookie).toContain("Path=/");
    expect(secret).toMatch(/^[0-9a-f]{64}$/);

    // Only hashes are stored.
    const stored = JSON.stringify(s.db.query("SELECT * FROM sessions").all());
    expect(stored).not.toContain(secret);
    expect(JSON.stringify(s.db.query("SELECT * FROM sign_in_links").all())).not.toContain(link.t);

    // A new account, with a handle from the email, and none of the owner's libraries: first run.
    const home = await s.anon.request("/", { headers: withSession(secret), redirect: "manual" });
    expect(home.status).toBe(302);
    expect(home.headers.get("Location")).toBe("/welcome");
    const account = await s.anon.request("/api/v1/account", { headers: withSession(secret) });
    expect(await account.json()).toMatchObject({
      email: "new.person@example.com",
      handle: "new-person",
    });
    expect((await s.accounts.user("new.person@example.com")).actor).toBe("human:new-person");

    // Opening a used link says so; posting it again fails.
    const opened = await s.anon.request(link.url.pathname + link.url.search);
    expect(await opened.text()).toContain("This link has expired");
    const again = await post(s, "/sign-in/link", { t: link.t, next: "/" });
    expect(again.status).toBe(400);
    expect(await again.text()).toContain("This link has expired");
    expect(
      (await post(s, "/sign-in/link", { t: link.t, next: "/" }, "https://evil.example")).status,
    ).toBe(403);
  });

  test("an existing email signs in to its account; handles stay unique", async () => {
    const s = setup();
    const { secret } = await signIn(s, "owner@example.com");
    const libs = await s.anon.request("/api/v1/libraries", { headers: withSession(secret) });
    expect(await libs.text()).toContain('"owner":"owner","slug":"demo"');
    expect((await s.accounts.user("owner@elsewhere.org")).handle).toBe("owner-2");
    expect((await s.accounts.user("owner@third.org")).handle).toBe("owner-3");
  });

  test("the code beside the link signs in on the device that asked (TEMPRA-188)", async () => {
    const s = setup();
    invite(s, "code@example.com", "other@example.com");
    const r = await post(s, "/sign-in", { email: "Code@Example.com", next: "/agents" });
    const page = await r.text();
    // The page that answers has the code field, the email carried along.
    expect(page).toContain('action="/sign-in/code"');
    expect(page).toContain('name="email" value="code@example.com"');
    expect(page).toContain('autocomplete="one-time-code"');
    const mail = s.outbox[0];
    const code = /\b[0-9A-Z]{8}\b/.exec(mail?.text ?? "")?.[0] ?? "";
    // One word, no dash, so a double-tap selects all of it.
    expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{8}$/);
    expect(mail?.subject).toBe(`Tempra sign-in code: ${code}`);
    // Only hashes are stored.
    expect(JSON.stringify(s.db.query("SELECT * FROM sign_in_links").all())).not.toContain(code);
    // Another email's code is not this one's.
    expect((await post(s, "/sign-in/code", { email: "other@example.com", code })).status).toBe(400);
    // Typed in lower case, with a dash: signed in, where it was going.
    const done = await post(s, "/sign-in/code", {
      email: "code@example.com",
      code: `${code.slice(0, 4)}-${code.slice(4)}`.toLowerCase(),
      next: "/agents",
    });
    expect(done.status).toBe(303);
    expect(done.headers.get("Location")).toBe("/agents");
    expect(done.headers.get("Set-Cookie")).toContain(SESSION_COOKIE);
    // One use: the code again, and the link it came with, are spent.
    expect((await post(s, "/sign-in/code", { email: "code@example.com", code })).status).toBe(400);
    const t = new URL(/https?:\/\/\S+/.exec(mail?.text ?? "")?.[0] ?? "").searchParams.get("t");
    expect((await post(s, "/sign-in/link", { t: t ?? "", next: "/" })).status).toBe(400);
  });

  test("the link uses up its code; wrong codes stop the codes, not the links", async () => {
    const s = setup();
    invite(s, "guess@example.com");
    const first = await askLink(s, "guess@example.com");
    const code = /\b[0-9A-Z]{8}\b/.exec(s.outbox[0]?.text ?? "")?.[0] ?? "";
    expect((await post(s, "/sign-in/link", { t: first?.t ?? "", next: "/" })).status).toBe(303);
    const spent = await post(s, "/sign-in/code", { email: "guess@example.com", code });
    expect(spent.status).toBe(400);
    expect(await spent.text()).toContain("That code didn");

    const second = await askLink(s, "guess@example.com");
    const right = /\b[0-9A-Z]{8}\b/.exec(s.outbox[1]?.text ?? "")?.[0] ?? "";
    for (let i = 0; i < CODE_TRIES; i++) {
      const wrong = right === "00000000" ? "11111111" : "00000000";
      expect(
        (await post(s, "/sign-in/code", { email: "guess@example.com", code: wrong })).status,
      ).toBe(400);
    }
    expect(
      (await post(s, "/sign-in/code", { email: "guess@example.com", code: right })).status,
    ).toBe(400);
    expect((await post(s, "/sign-in/link", { t: second?.t ?? "", next: "/" })).status).toBe(303);
  });

  test("codes: Crockford's alphabet, typed loosely; the email's link is a hyperlink", () => {
    for (let i = 0; i < 50; i++) expect(newCode()).toMatch(/^[0-9A-HJKMNP-TV-Z]{8}$/);
    expect(normalizeCode(" k7qm-x2pd ")).toBe("K7QMX2PD");
    expect(normalizeCode("O1IL-0000")).toBe("01110000");
    expect(normalizeCode("K7QM-X2P")).toBeNull();
    expect(normalizeCode("UUUU-UUUU")).toBeNull();
    const link = "https://app.tempra.dev/sign-in/link?t=abc&next=%2F";
    const mail = signInMail(link, "K7QMX2PD");
    expect(mail.html).toContain('href="https://app.tempra.dev/sign-in/link?t=abc&#38;next=%2F"');
    expect(mail.html).toContain(">Sign in</a>");
    expect(mail.html).toContain(">Sign in to Tempra</h1>");
    expect(mail.html).toContain(">K7QMX2PD</td>");
    expect(mail.subject).toBe("Tempra sign-in code: K7QMX2PD");
    // The link is a hyperlink, never its raw address as text.
    expect(mail.html.replace(/href="[^"]*"/g, "")).not.toContain("sign-in/link");
    expect(mail.text).toContain(link);
    expect(signInMail(link, null).subject).toBe("Your Tempra sign-in link");
  });

  test("the link's page names its email and uses nothing up (TEMPRA-287)", async () => {
    const s = setup();
    invite(s, "ann@example.com");
    const link = await askLink(s, "Ann@Example.com");
    for (let i = 0; i < 2; i++) {
      const page = await (await s.anon.request(`/sign-in/link?t=${link?.t}&next=%2Fagents`)).text();
      expect(page).toContain("<h1>Sign in</h1>");
      expect(page).toContain("Continue as <strong>ann@example.com</strong> on this device.");
      expect(page).toContain('href="/sign-in?next=%2Fagents">Use another email</a>');
    }
    const r = await post(s, "/sign-in/link", { t: link?.t ?? "", next: "/" });
    expect(r.status).toBe(303);
  });

  test("Check your email: the same words for everyone, the code and the small print", async () => {
    const s = setup();
    const page = await (await post(s, "/sign-in", { email: "ann@example.com" })).text();
    expect(page).toContain("<h1>Check your email</h1>");
    expect(page).toContain(
      "If <strong>ann@example.com</strong> can sign in here, we've sent it an email.",
    );
    expect(page).toContain(">Continue</button>");
    expect(page).toContain("Works once, within 15 minutes. Nothing? Check spam, or ");
    expect(page).toContain(">use another email</a>.");
  });

  test("an expired link is refused", async () => {
    const s = setup();
    invite(s, "late@example.com");
    const link = await askLink(s, "late@example.com");
    s.db.run("UPDATE sign_in_links SET expires = '2000-01-01T00:00:00.000Z'");
    const r = await post(s, "/sign-in/link", { t: link?.t ?? "", next: "/" });
    expect(r.status).toBe(400);
  });

  test("too many links: the same answer, but no more email", async () => {
    const s = setup();
    invite(s, "x@y.z");
    for (let i = 0; i < LINKS_PER_EMAIL_AND_IP_HOUR; i++)
      expect(await askLink(s, "x@y.z")).not.toBeNull();
    expect(await askLink(s, "x@y.z")).toBeNull();
    expect(s.outbox).toHaveLength(LINKS_PER_EMAIL_AND_IP_HOUR);
  });

  test("someone else asking for links to an address does not use up its owner's own", async () => {
    const s = setup();
    invite(s, "x@y.z");
    const ask = async (ip: string) => {
      const sent = s.outbox.length;
      await s.anon.request("/sign-in", {
        method: "POST",
        headers: { Origin: ORIGIN, "CF-Connecting-IP": ip },
        body: form({ email: "x@y.z", next: "/" }),
      });
      await s.settled();
      return s.outbox.length > sent;
    };
    for (let i = 0; i < LINKS_PER_EMAIL_AND_IP_HOUR; i++) expect(await ask("192.0.2.1")).toBe(true);
    expect(await ask("192.0.2.1")).toBe(false);
    expect(await ask("192.0.2.2")).toBe(true);
    // One address still gets only so many in all, however many ask.
    let n = LINKS_PER_EMAIL_AND_IP_HOUR + 1;
    for (let i = 3; i < 40; i++) if (await ask(`192.0.2.${i}`)) n++;
    expect(n).toBe(LINKS_PER_EMAIL_HOUR);
  });

  test("the owner's link from the command line signs the owner in, once and for an hour", async () => {
    const s = setup();
    const sql: Sql = {
      all: async <T>(q: string, params: unknown[]) =>
        s.db.query(q).all(...(params as SQLQueryBindings[])) as T[],
      run: async (q, params) => s.db.query(q).run(...(params as SQLQueryBindings[])).changes,
    };
    const made = await createOwnerLink(sql);
    const t = made?.secret ?? "";
    expect(JSON.stringify(s.db.query("SELECT * FROM sign_in_links").all())).not.toContain(t);
    const page = await s.anon.request(`/sign-in/link?t=${t}`);
    expect(await page.text()).toContain(made?.email ?? "?");
    const r = await post(s, "/sign-in/link", { t, next: "/" });
    expect(r.status).toBe(303);
    const secret = new RegExp(`${SESSION_COOKIE}=([^;]+)`).exec(
      r.headers.get("Set-Cookie") ?? "",
    )?.[1];
    const account = await s.anon.request("/api/v1/account", { headers: withSession(secret ?? "") });
    expect(await account.json()).toMatchObject({ email: made?.email });
    expect((await post(s, "/sign-in/link", { t, next: "/" })).status).toBe(400);

    const late = await createOwnerLink(sql, () => Date.now() - (OWNER_LINK_MINUTES + 1) * 60_000);
    expect((await post(s, "/sign-in/link", { t: late?.secret ?? "", next: "/" })).status).toBe(400);
  });

  test("sign out, and sign out everywhere", async () => {
    const s = setup();
    invite(s, "me@example.com");
    const a = await signIn(s, "me@example.com");
    const b = await signIn(s, "me@example.com");
    const c = await signIn(s, "me@example.com");
    const out = await s.anon.request("/sign-out", {
      method: "POST",
      headers: { Origin: ORIGIN, ...withSession(a.secret) },
      redirect: "manual",
    });
    expect(out.status).toBe(303);
    expect(out.headers.get("Set-Cookie")).toContain("Max-Age=0");
    expect(
      (await s.anon.request("/account", { headers: withSession(a.secret), redirect: "manual" }))
        .status,
    ).toBe(302);
    expect(
      (await s.anon.request("/account", { headers: withSession(b.secret), redirect: "manual" }))
        .status,
    ).toBe(200);

    await s.anon.request("/sign-out/everywhere", {
      method: "POST",
      headers: { Origin: ORIGIN, ...withSession(b.secret) },
    });
    expect(
      (await s.anon.request("/account", { headers: withSession(b.secret), redirect: "manual" }))
        .status,
    ).toBe(302);
    expect(
      (await s.anon.request("/account", { headers: withSession(c.secret), redirect: "manual" }))
        .status,
    ).toBe(302);
    // The owner's session is untouched.
    expect((await s.app.request("/")).status).toBe(200);
  });

  test("sessions end after 30 idle days or 90 in all; suspension ends them at once", async () => {
    const s = setup();
    invite(s, "me@example.com");
    const { secret } = await signIn(s, "me@example.com");
    const ok = () =>
      s.anon.request("/account", { headers: withSession(secret), redirect: "manual" });
    expect((await ok()).status).toBe(200);
    s.db.run("UPDATE sessions SET idle_expires = '2000-01-01T00:00:00.000Z'");
    expect((await ok()).status).toBe(302);
    s.db.run("UPDATE sessions SET idle_expires = '2999-01-01T00:00:00.000Z'");
    expect((await ok()).status).toBe(200);
    s.db.run("UPDATE sessions SET expires = '2000-01-01T00:00:00.000Z'");
    expect((await ok()).status).toBe(302);

    s.db.run("UPDATE users SET suspended = '2026-10-02T00:00:00Z' WHERE id = 'user_1'");
    expect((await s.app.request("/")).status).toBe(302);
  });

  test("a suspended account's tokens are refused", async () => {
    const s = setup();
    const other = await s.stranger();
    expect((await other.app.request("/")).status).toBe(200);
    const tree = () =>
      s.anon.request("/api/v1/libraries/stranger/demo/tree", {
        headers: { Authorization: `Bearer ${other.writer}` },
      });
    expect((await tree()).status).toBe(200);
    s.db.run("UPDATE users SET suspended = '2026-10-02T00:00:00Z' WHERE id = ?", [other.user.id]);
    expect((await tree()).status).toBe(401);
  });

  test("without a mail provider, only local dev with DEV_SIGNIN=1 can sign in", async () => {
    const s = setup();
    s.deps.mailer = null;
    const remote = await s.anon.request("https://tempra.example.com/sign-in");
    expect(remote.status).toBe(503);
    expect((await s.anon.request("/sign-in")).status).toBe(503);

    Object.assign(s.env, { DEV_SIGNIN: "1" });
    invite(s, "dev@localhost");
    expect((await s.anon.request("https://tempra.example.com/sign-in")).status).toBe(503);
    const r = await post(s, "/sign-in", { email: "dev@localhost", next: "/" });
    const html = await r.text();
    expect(html).toContain('id="dev-link"');
    const t = /t=([0-9a-f]{64})/.exec(html)?.[1] ?? "";
    const done = await post(s, "/sign-in/link", { t, next: "/" });
    expect(done.status).toBe(303);
  });

  test("a next with a tab in it lands on this site, not //evil.example", async () => {
    const s = setup();
    invite(s, "tab@example.com");
    const smuggled = decodeURIComponent("%2F%09%2Fevil.example");
    const { r, link } = await signIn(s, "tab@example.com", smuggled);
    expect(link.next).toBe("/");
    expect(r.headers.get("Location")).toBe("/");
  });

  test("after sign-in, only a path on this site", () => {
    expect(safeNext("/owner/demo/?at=3")).toBe("/owner/demo/?at=3");
    for (const bad of [
      "https://evil.example/",
      "//evil.example",
      "/\\evil",
      "",
      decodeURIComponent("%2F%09%2Fevil.example"),
      "/\n/evil.example",
      "/\r/evil.example",
      "/\x00/evil.example",
      "/\x7f/evil.example",
      "/\t\t/evil.example",
    ]) {
      expect(safeNext(bad)).toBe("/");
    }
  });
});

describe("same-site posts, as browsers send them", () => {
  test("sign-in pages let form posts carry Origin; Origin: null falls back to Sec-Fetch-Site", async () => {
    const s = setup();
    // A no-referrer page makes browsers post with Origin: null, which looked cross-site.
    const page = await s.anon.request("/sign-in");
    expect(page.headers.get("Referrer-Policy")).not.toBe("no-referrer");
    const as = (headers: Record<string, string>) =>
      s.anon.request("/sign-in", {
        method: "POST",
        headers,
        body: new URLSearchParams({ email: "x@example.com", next: "/" }),
      });
    expect((await as({ Origin: "null", "Sec-Fetch-Site": "same-origin" })).status).toBe(200);
    expect((await as({ "Sec-Fetch-Site": "same-origin" })).status).toBe(200);
    expect((await as({ Origin: "null", "Sec-Fetch-Site": "cross-site" })).status).toBe(403);
    expect((await as({ Origin: "null" })).status).toBe(403);
    expect(
      (await as({ Origin: "https://evil.example", "Sec-Fetch-Site": "same-origin" })).status,
    ).toBe(403);
  });
});

describe("who may sign in (TEMPRA-244: no sign-up, no waitlist)", () => {
  const ask = async (s: S, email: string) => {
    const r = await s.anon.request("/sign-in", {
      method: "POST",
      headers: { Origin: ORIGIN },
      body: new URLSearchParams({ email, next: "/" }),
    });
    await s.settled();
    return r;
  };

  test("existing accounts and invited emails get links; anyone else gets the same page and nothing", async () => {
    const s = setup();
    invite(s, "friend@example.com");
    const answers = new Set<string>();
    for (const email of ["owner@example.com", "friend@example.com", "stranger@example.com"]) {
      const r = await ask(s, email);
      expect(r.status).toBe(200);
      answers.add((await r.text()).replaceAll(email, "EMAIL"));
    }
    // One answer for all three: the page tells nothing about lists or accounts.
    expect(answers.size).toBe(1);
    expect(s.outbox.map((m) => m.to)).toEqual(["owner@example.com", "friend@example.com"]);
    // Nothing is kept of the stranger: no link, no account, no waitlist row.
    expect(
      s.db
        .query("SELECT COUNT(*) AS n FROM sign_in_links WHERE email = 'stranger@example.com'")
        .get(),
    ).toEqual({ n: 0 });
    expect(s.db.query("SELECT COUNT(*) AS n FROM waitlist").get()).toEqual({ n: 0 });
    expect(
      s.db.query("SELECT COUNT(*) AS n FROM users WHERE email = 'stranger@example.com'").get(),
    ).toEqual({ n: 0 });
  });

  test("the owner inviting an email to a library lets it in", async () => {
    const s = setup();
    const r = await s.app.request("/api/v1/libraries/owner/demo/invitations", {
      method: "POST",
      headers: { Origin: ORIGIN, "Content-Type": "application/json" },
      body: JSON.stringify({ to: "guest@example.com", role: "read" }),
    });
    expect(r.status).toBe(202);
    s.outbox.length = 0;
    await ask(s, "guest@example.com");
    expect(s.outbox.map((m) => m.to)).toEqual(["guest@example.com"]);
  });

  test("an invite withdrawn after the link was sent stops the account being created", async () => {
    const s = setup();
    invite(s, "friend@example.com");
    await ask(s, "friend@example.com");
    const t = new URL(
      /https?:\/\/\S+/.exec(s.outbox.at(-1)?.text ?? "")?.[0] ?? "",
    ).searchParams.get("t");
    s.db.run("DELETE FROM invites");
    const r = await s.anon.request("/sign-in/link", {
      method: "POST",
      headers: { Origin: ORIGIN },
      body: new URLSearchParams({ t: t ?? "", next: "/" }),
    });
    expect(r.status).toBe(403);
    // A dead end with a way onward (TEMPRA-125).
    expect(await r.text()).toContain('href="/sign-in">Back to sign in</a>');
    expect(
      s.db.query("SELECT COUNT(*) AS n FROM users WHERE email = 'friend@example.com'").get(),
    ).toEqual({ n: 0 });
  });

  test("the sign-in page: a private instance, by invitation from its owner, and nothing else", async () => {
    const s = setup();
    const r = await s.anon.request("/sign-in");
    const html = await r.text();
    expect(r.status).toBe(200);
    expect(html).toContain("<h1>Sign in</h1>");
    expect(html).toContain(
      "This is a private Tempra instance. Access is by invitation from its owner.",
    );
    expect(html).toContain('<meta name="robots" content="noindex">');
    expect(r.headers.get("X-Robots-Tag")).toBe("noindex");
    for (const word of ["request", "join", "sign up", "sign-up", "waitlist", "@tempra.dev"]) {
      expect([word, html.toLowerCase().includes(word)]).toEqual([word, false]);
    }
  });

  test("an invited email answers before its mail goes, so it takes no longer than a stranger's", async () => {
    const s = setup();
    invite(s, "slow@example.com");
    let release = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    const mailer = s.deps.mailer;
    s.deps.mailer = {
      async send(msg) {
        await held;
        await mailer?.send(msg);
      },
    };
    const r = await s.anon.request("/sign-in", {
      method: "POST",
      headers: { Origin: ORIGIN },
      body: new URLSearchParams({ email: "slow@example.com", next: "/" }),
    });
    // Answered while the mail is still held back.
    expect(r.status).toBe(200);
    expect(await r.text()).toContain("<h1>Check your email</h1>");
    expect(s.outbox).toHaveLength(0);
    release();
    await s.settled();
    expect(s.outbox.map((m) => m.to)).toEqual(["slow@example.com"]);
  });

  test("a failed send answers as every other address does", async () => {
    const s = setup();
    invite(s, "friend@example.com");
    s.deps.mailer = {
      async send() {
        throw new Error("mail down");
      },
    };
    const errors: unknown[] = [];
    const log = console.error;
    console.error = (...a: unknown[]) => errors.push(a);
    try {
      const pages = new Set<string>();
      for (const email of ["friend@example.com", "stranger@example.com"]) {
        const r = await ask(s, email);
        expect([email, r.status]).toEqual([email, 200]);
        pages.add((await r.text()).replaceAll(email, "EMAIL"));
      }
      expect(pages.size).toBe(1);
      // Said in the logs instead.
      expect(JSON.stringify(errors)).toContain("mail_failed");
    } finally {
      console.error = log;
    }
  });

  test("a link used once its email is no longer invited: no invitation, and nothing of the owner", async () => {
    const s = setup();
    invite(s, "gone@example.com");
    await ask(s, "gone@example.com");
    const t = new URL(
      /https?:\/\/\S+/.exec(s.outbox.at(-1)?.text ?? "")?.[0] ?? "",
    ).searchParams.get("t");
    s.db.run("DELETE FROM invites");
    const r = await post(s, "/sign-in/link", { t: t ?? "", next: "/" });
    const html = await r.text();
    expect(r.status).toBe(403);
    expect(html).toContain("<h1>No invitation</h1>");
    expect(html).toContain(
      "gone@example.com has no invitation to this private Tempra instance. Invitations come from its owner.",
    );
    expect(html).not.toContain("owner@example.com");
  });

  test("/request-access is gone", async () => {
    const s = setup();
    expect((await s.anon.request("/request-access", { redirect: "manual" })).status).toBe(404);
  });
});
