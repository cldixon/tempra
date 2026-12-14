import { describe, expect, test } from "bun:test";
import { ACCESS_PATH } from "../src/access-signin";
import { AUD, claims, signer, TEAM } from "./access-jwt";
import { ORIGIN, setup } from "./harness";

/**
 * What a stranger can learn of a private instance (tempra-dev `service/accounts.md`, What a
 * stranger sees): one sign-in page that says it is a private Tempra instance, by invitation from
 * its owner, and nothing of who that owner is, who else is here or what they keep. Every response
 * a signed-out visitor can get is walked here, in both sign-in modes, and none may carry the
 * owner's email, handle or name, a member's, or a library's slug or title, in its body or headers.
 * Where a path names a library, the answer must be the same as for a library that does not exist.
 */

type S = ReturnType<typeof setup>;

const OWNER = { email: "zelda.private@example.net", handle: "zelda-quux", name: "Zelda Quux" };
const MEMBER = { email: "mallory.member@example.net", handle: "mallory-member" };
const INVITED = "invited.friend@example.net";
const LIBRARY = { slug: "secret-garden", title: "Garden of Secrets" };
const MEMBER_LIBRARY = { slug: "hidden-orchard", title: "Orchard Notes" };

/** Everything of the people and libraries on this instance that a stranger must never see. */
const SECRETS = [
  OWNER.email,
  OWNER.handle,
  OWNER.name,
  MEMBER.email,
  MEMBER.handle,
  INVITED,
  LIBRARY.slug,
  LIBRARY.title,
  MEMBER_LIBRARY.slug,
  MEMBER_LIBRARY.title,
];

/** An instance claimed by OWNER, with a member, an invited email and a library each. */
async function instance(env: Record<string, unknown> = {}) {
  const s = setup({ unclaimed: true });
  Object.assign(s.env, env);
  const owner = await s.accounts.claim(OWNER.email);
  if (!owner) throw new Error("not claimed");
  s.db.run("UPDATE users SET handle = ?, actor = ?, name = ? WHERE id = ?", [
    OWNER.handle,
    `human:${OWNER.handle}`,
    OWNER.name,
    owner.id,
  ]);
  const me = { id: owner.id, handle: OWNER.handle };
  const lib = await s.accounts.createLibrary(LIBRARY.slug, me, { title: LIBRARY.title });
  const member = await s.accounts.user(MEMBER.email);
  s.db.run("UPDATE users SET handle = ?, actor = ? WHERE id = ?", [
    MEMBER.handle,
    `human:${MEMBER.handle}`,
    member.id,
  ]);
  await s.accounts.setMayCreateLibraries(member.id, true);
  await s.accounts.share(lib.id, member.id, "write", owner.id);
  await s.accounts.createLibrary(
    MEMBER_LIBRARY.slug,
    { id: member.id, handle: MEMBER.handle },
    { title: MEMBER_LIBRARY.title },
  );
  await s.accounts.inviteEmail(INVITED);
  return s;
}

/** The response as text: status, every header and the body. */
async function dump(r: Response): Promise<string> {
  const headers = [...r.headers].map(([k, v]) => `${k}: ${v}`).join("\n");
  return `${r.status}\n${headers}\n\n${await r.text()}`;
}

function expectNothingOf(what: string, text: string) {
  const lower = text.toLowerCase();
  const found = SECRETS.filter((secret) => lower.includes(secret.toLowerCase()));
  expect({ what, found }).toEqual({ what, found: [] });
}

const HTML = { Accept: "text/html" };
const JSON_ = { Accept: "application/json" };

/** Paths that name nothing of this instance's people or libraries. */
const PLAIN: [string, RequestInit][] = [
  ["/", { headers: HTML }],
  ["/sign-in", { headers: HTML }],
  ["/sign-in?next=%2Fagents", { headers: HTML }],
  ["/sign-in/link?t=bogus", { headers: HTML }],
  ["/sign-in/access", { headers: HTML }],
  ["/claim", { headers: HTML }],
  ["/welcome", { headers: HTML }],
  ["/agents", { headers: HTML }],
  ["/account", { headers: HTML }],
  ["/instance", { headers: HTML }],
  ["/invitations", { headers: HTML }],
  ["/account/email/confirm?t=bogus", { headers: HTML }],
  ["/no-such-page", { headers: HTML }],
  ["/robots.txt", {}],
  ["/healthz", { headers: JSON_ }],
  ["/mcp", { method: "POST", headers: JSON_, body: "{}" }],
  ["/mcp", { method: "GET", headers: JSON_ }],
  ["/token", { method: "POST", body: new URLSearchParams({ grant_type: "x" }) }],
  ["/register", { method: "POST", headers: JSON_, body: "{}" }],
  ["/.well-known/oauth-authorization-server", { headers: JSON_ }],
  ["/.well-known/oauth-protected-resource/mcp", { headers: JSON_ }],
  ["/authorize?response_type=code&client_id=x&redirect_uri=https%3A%2F%2Fa.example%2Fcb", {}],
  ["/api/v1/me", { headers: JSON_ }],
  ["/api/v1/account", { headers: JSON_ }],
  ["/api/v1/libraries", { headers: JSON_ }],
  ["/api/v1/instance", { headers: JSON_ }],
  ["/api/v1/instance/people", { headers: JSON_ }],
  ["/api/v1/inbox/count", { headers: JSON_ }],
  ["/api/v1/libraries", { headers: { Authorization: "Bearer tempra_nope" } }],
  ["/dl/x/bogus", {}],
  ["/ul/x/bogus", { method: "PUT", body: "x" }],
];

/**
 * Paths under a library, asked of the real one and of one that does not exist: the answers must
 * be the same once the path itself is swapped.
 */
const UNDER = [
  "/",
  "/-/settings",
  "/-/activity",
  "/-/raw/guide.md",
  "/-/download/x.png",
  "/-/export",
  "/-/upload/bogus",
  "/guide.md",
];
const API_UNDER = ["/tree", "/files/guide.md", "/members", "/agents", "/comments"];

async function walk(s: S, mode: string) {
  for (const [path, init] of PLAIN) {
    const r = await s.anon.request(path, { ...init, redirect: "manual" });
    expectNothingOf(`${mode}: ${init.method ?? "GET"} ${path}`, await dump(r));
  }
  for (const [real, fake] of [
    [`/${OWNER.handle}/${LIBRARY.slug}`, "/nobody-here/nothing-here"],
    [`/${MEMBER.handle}/${MEMBER_LIBRARY.slug}`, "/nobody-here/nothing-here"],
    [`/${OWNER.handle}/${MEMBER_LIBRARY.slug}`, "/nobody-here/nothing-here"],
  ] as const) {
    const pairs = [
      ...UNDER.map((p) => [`${real}${p}`, `${fake}${p}`, HTML] as const),
      ...API_UNDER.map(
        (p) => [`/api/v1/libraries${real}${p}`, `/api/v1/libraries${fake}${p}`, JSON_] as const,
      ),
    ];
    for (const [a, b, headers] of pairs) {
      const ra = await dump(await s.anon.request(a, { headers, redirect: "manual" }));
      const rb = await dump(await s.anon.request(b, { headers, redirect: "manual" }));
      const swap = (t: string, path: string, real: string) =>
        t
          .replaceAll(path, "PATH")
          .replaceAll(encodeURIComponent(path), "PATH")
          .replaceAll(real, "LIB");
      expect({ path: a, answer: swap(ra, a, real) }).toEqual({
        path: a,
        answer: swap(rb, b, fake),
      });
    }
  }
}

/** The sign-in form, posted as a browser does; settles the mail it leaves to send. */
async function post(s: S, path: string, fields: Record<string, string>) {
  const r = await s.anon.request(path, {
    method: "POST",
    headers: { Origin: ORIGIN },
    body: new URLSearchParams(fields),
    redirect: "manual",
  });
  await s.settled();
  return r;
}

describe("a signed-out stranger learns nothing of a private instance", () => {
  test("email sign-in: every page, error and endpoint", async () => {
    const s = await instance();
    await walk(s, "email");
  });

  test("access sign-in: every page, error and endpoint", async () => {
    const s = await instance({ SIGNIN: "access", ACCESS_TEAM: TEAM, ACCESS_AUD: AUD });
    const k = await signer();
    s.deps.accessKeys = async () => [k.jwk];
    await walk(s, "access");
    // A stranger who proves an email with Access's PIN is told only that it has no invitation.
    const r = await s.anon.request(ACCESS_PATH, {
      headers: {
        "Cf-Access-Jwt-Assertion": await k.sign(claims(Date.now(), { email: "eve@x.example" })),
      },
      redirect: "manual",
    });
    const text = await dump(r);
    expect(r.status).toBe(403);
    expect(text).toContain("eve@x.example has no invitation to this private Tempra instance.");
    expectNothingOf("access: a stranger's refusal", text);
  });

  test("the sign-in page says what this is and nothing more", async () => {
    const s = await instance();
    const r = await s.anon.request("/sign-in");
    const html = await r.text();
    expect(html).toContain(
      "This is a private Tempra instance. Access is by invitation from its owner.",
    );
    // No way to ask for access, join, sign up or reach anyone; no hosted service.
    for (const word of [
      "request",
      "join",
      "sign up",
      "sign-up",
      "waitlist",
      "mailto:",
      "tempra.dev",
    ]) {
      expect([word, html.toLowerCase().includes(word)]).toEqual([word, false]);
    }
    expect(r.headers.get("X-Robots-Tag")).toBe("noindex");
    expect(html).toContain('<meta name="robots" content="noindex">');
  });

  test("sign-in answers the owner, a member, an invited email and a stranger alike", async () => {
    const s = await instance();
    const answers = new Set<string>();
    const codes = new Set<string>();
    for (const email of [OWNER.email, MEMBER.email, INVITED, "nobody@x.example"]) {
      const r = await post(s, "/sign-in", { email, next: "/" });
      answers.add(`${r.status} ${(await r.text()).replaceAll(email, "EMAIL")}`);
      const wrong = await post(s, "/sign-in/code", { email, code: "AAAAAAAA", next: "/" });
      codes.add(`${wrong.status} ${(await wrong.text()).replaceAll(email, "EMAIL")}`);
    }
    expect(answers.size).toBe(1);
    expect(codes.size).toBe(1);
    // Only the three who may sign in were mailed.
    expect(s.outbox.map((m) => m.to).sort()).toEqual([INVITED, MEMBER.email, OWNER.email].sort());
  });

  test("the claim, once there is an owner, names nobody", async () => {
    const s = await instance();
    for (const r of [
      await s.anon.request("/claim"),
      await post(s, "/claim", { code: "wrong", email: "eve@x.example" }),
    ]) {
      expectNothingOf("claim", await dump(r));
    }
  });
});
