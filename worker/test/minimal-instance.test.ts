import { describe, expect, mock, test } from "bun:test";

// `cloudflare:workers` only exists inside workerd; stub it for unit tests under bun.
mock.module("cloudflare:workers", () => ({ DurableObject: class {}, WorkerEntrypoint: class {} }));

import { callStore } from "../src/client";
import { sha256Hex } from "../src/format/hash";
import { SESSION_COOKIE } from "../src/session";
import { LibraryStore } from "../src/store/store";
import { bunD1 } from "./d1";
import { memoryBlobs, memoryKV, ORIGIN, OWNER, setup } from "./harness";
import { bunSqlHandle } from "./sqlite";

const { default: worker } = await import("../src/index");

// An instance with only the required parts (TEMPRA-245; tempra-dev: service/instances, Required
// and optional parts): the Worker, LIBRARY, ACCOUNT_FEEDS, DB, BLOBS and OAUTH_KV, through the
// Worker's real entry (src/index.ts) with no limiters, Queues, EMAIL, IMAGES or RENDER.

/** Enough of an R2 bucket for the Worker's blobs and the daily sweep. */
function memoryR2() {
  const objects = new Map<string, Uint8Array>();
  const obj = (key: string, b: Uint8Array) => ({
    key,
    size: b.length,
    body: new Response(b).body,
    arrayBuffer: async () => b.buffer,
  });
  return {
    objects,
    async put(key: string, body: Uint8Array | string) {
      objects.set(key, typeof body === "string" ? new TextEncoder().encode(body) : body);
    },
    async get(key: string) {
      const b = objects.get(key);
      return b ? obj(key, b) : null;
    },
    async head(key: string) {
      const b = objects.get(key);
      return b ? { key, size: b.length } : null;
    },
    async list(o: { prefix?: string } = {}) {
      const keys = [...objects.keys()].filter((k) => k.startsWith(o.prefix ?? ""));
      return { objects: keys.map((key) => ({ key })), delimitedPrefixes: [], truncated: false };
    },
    async delete(keys: string | string[]) {
      for (const k of Array.isArray(keys) ? keys : [keys]) objects.delete(k);
    },
  };
}

/** The required bindings only, with the demo owner signed in and owning the instance. */
function minimalInstance(extra: Record<string, unknown> = {}) {
  const { d1, db } = bunD1();
  const blobs = memoryBlobs();
  const stores = new Map<string, LibraryStore>();
  const storeOf = (name: string) => {
    let s = stores.get(name);
    if (!s) {
      s = new LibraryStore(bunSqlHandle());
      stores.set(name, s);
    }
    return s;
  };
  // The Library DO's RPC as the Worker calls it, on bun:sqlite.
  const LIBRARY = {
    idFromName: (n: string) => n,
    get: (name: string) => ({
      call: (method: never, args: unknown[]) => callStore(storeOf(name), blobs, method, args, {}),
      announce: async () => {},
      ping: async () => "ok",
    }),
  };
  const now = new Date().toISOString();
  db.run("INSERT INTO users (id, email, actor, handle, created) VALUES (?, ?, ?, ?, ?)", [
    OWNER.id,
    OWNER.email,
    `human:${OWNER.handle}`,
    OWNER.handle,
    now,
  ]);
  db.run(
    "INSERT INTO libraries (id, slug, owner, visibility, created, do_id) VALUES ('lib-1', 'demo', ?, 'private', ?, 'lib-1')",
    [OWNER.id, now],
  );
  db.run("INSERT INTO instance (id, owner, claimed) VALUES (1, ?, ?)", [OWNER.id, now]);
  const sessionFor = (userId: string) => {
    const secret = `session-${userId}-${crypto.randomUUID()}`;
    const later = new Date(Date.now() + 86_400_000).toISOString();
    db.run(
      "INSERT INTO sessions (hash, user, created, last_seen, idle_expires, expires) VALUES (?, ?, ?, ?, ?, ?)",
      [sha256Hex(secret), userId, now, now, later, later],
    );
    return secret;
  };
  const env = {
    DB: d1,
    BLOBS: memoryR2(),
    LIBRARY,
    ACCOUNT_FEEDS: { idFromName: (n: string) => n, get: () => ({}) },
    OAUTH_KV: memoryKV(),
    APP_ORIGIN: ORIGIN,
    SIGNIN: "email",
    ACCESS_TEAM: "",
    ACCESS_AUD: "",
    MAIL_FROM: "",
    LIBRARY_STORAGE_MB: "100",
    EXPORT_RETENTION_DAYS: "30",
    ALIAS_HOSTS: "",
    REDIRECT_HOSTS: "",
    ...extra,
  } as unknown as Env;
  const waits: Promise<unknown>[] = [];
  const ctx = {
    waitUntil: (p: Promise<unknown>) => waits.push(p),
    passThroughOnException() {},
    props: {},
  } as unknown as ExecutionContext;
  const as =
    (secret: string) =>
    (path: string, init: RequestInit = {}) => {
      const headers = new Headers(init.headers);
      headers.set("Cookie", `${SESSION_COOKIE}=${secret}`);
      headers.set("Origin", ORIGIN);
      return worker.fetch(
        new Request(new URL(path, ORIGIN), { ...init, headers }) as Request<
          unknown,
          IncomingRequestCfProperties
        >,
        env,
        ctx,
      ) as Promise<Response>;
    };
  const settled = async () => {
    while (waits.length) await Promise.allSettled(waits.splice(0));
  };
  return { env, db, ctx, owner: as(sessionFor(OWNER.id)), as, sessionFor, settled };
}

const API = "/api/v1/libraries/owner/demo";
const doc = (title: string, body = "Revenue minus cost.") =>
  `---\ntitle: ${title}\ndescription: A metric.\n---\n# ${title}\n\n${body}\n`;
const json = (body: unknown) => ({
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

/** Captures console output while `fn` runs. */
async function logs<T>(fn: () => Promise<T>): Promise<{ value: T; lines: string[] }> {
  const lines: string[] = [];
  const saved = { log: console.log, warn: console.warn, error: console.error };
  for (const k of ["log", "warn", "error"] as const) {
    console[k] = (...a: unknown[]) => lines.push(a.map(String).join(" "));
  }
  try {
    return { value: await fn(), lines };
  } finally {
    Object.assign(console, saved);
  }
}

describe("an instance with only the required parts", () => {
  test("requests are not limited, and not a 500, without the rate limiters", async () => {
    const i = minimalInstance();
    const { value: statuses, lines } = await logs(async () => {
      const out: number[] = [];
      for (let n = 0; n < 3; n++) out.push((await i.owner("/api/v1/libraries")).status);
      return out;
    });
    expect(statuses).toEqual([200, 200, 200]);
    // Said at most once per isolate, never per request.
    expect(lines.filter((l) => l.includes('"part_missing":"limits"')).length).toBeLessThanOrEqual(
      1,
    );
  });

  test("a write and a read work", async () => {
    const i = minimalInstance();
    const put = await i.owner(`${API}/files/metrics/margin.md`, {
      method: "PUT",
      headers: { "Content-Type": "text/markdown", "X-Note": "test" },
      body: doc("Margin"),
    });
    expect(put.status).toBeLessThan(300);
    const got = await i.owner(`${API}/files/metrics/margin.md`);
    expect(got.status).toBe(200);
    expect(await got.text()).toContain("Revenue minus cost.");
  });

  test("a mention of @tempra with a key but no agent queue is plain text, not a failure", async () => {
    const i = minimalInstance({ ANTHROPIC_API_KEY: "sk-test" });
    await i.owner(`${API}/files/metrics/margin.md`, {
      method: "PUT",
      headers: { "Content-Type": "text/markdown", "X-Note": "test" },
      body: doc("Margin"),
    });
    const r = await i.owner(`${API}/comments`, {
      method: "POST",
      ...json({ path: "metrics/margin.md", body: "@tempra what is margin?" }),
    });
    expect(r.status).toBe(201);
    await i.settled();
    const t = (await (await i.owner(`${API}/comments?status=all`)).json()) as {
      threads: { comments: { mentions?: string[] }[] }[];
    };
    expect(t.threads[0]?.comments[0]?.mentions ?? []).toEqual([]);
  });

  test("the daily cron runs without the sweep queue, and logs rather than throws", async () => {
    const i = minimalInstance();
    // The library is uncounted, so the sweep has a recount to send.
    const run = (cron: string) =>
      worker.scheduled?.(
        { cron, scheduledTime: Date.now(), noRetry() {} } as ScheduledController,
        i.env,
      );
    const { lines } = await logs(async () => {
      await run("30 4 * * *");
      // The 5-minute cron is not bound without EMAIL; were it to fire, it sends nothing.
      await run("*/5 * * * *");
    });
    expect(lines.some((l) => l.startsWith('{"sweep"'))).toBe(true);
    expect(lines.some((l) => l.includes('"part_missing":"SWEEP_QUEUE"'))).toBe(true);
  });

  test("the parts route says what is off", async () => {
    const i = minimalInstance();
    const r = await i.owner("/api/v1/instance/parts");
    expect(r.status).toBe(200);
    const { parts } = (await r.json()) as { parts: { id: string; on: boolean }[] };
    expect(parts.map((p) => [p.id, p.on])).toEqual([
      ["email", false],
      ["agent", false],
      ["images", false],
      ["render", false],
      ["posters", false],
      ["limits", false],
      ["feedback", false],
    ]);
  });
});

describe("without EMAIL (the harness's minimal deps)", () => {
  test("an invitation stays in the app: the inbox has it, no mail is queued", async () => {
    const s = setup({ minimal: true });
    const friend = await s.stranger("friend@example.com");
    const r = await s.app.request(`/api/v1/libraries/owner/demo/invitations`, {
      method: "POST",
      headers: { Origin: ORIGIN, "Content-Type": "application/json" },
      body: JSON.stringify({ to: "@friend", role: "read" }),
    });
    expect(r.status).toBe(202);
    const inbox = (await (
      await friend.app.request("/api/v1/inbox", { headers: { Origin: ORIGIN } })
    ).json()) as { items: { kind: string }[] };
    expect(inbox.items.map((x) => x.kind)).toEqual(["invitation"]);
    const pending = (await (
      await friend.app.request("/api/v1/invitations", { headers: { Origin: ORIGIN } })
    ).json()) as { invitations: unknown[] };
    expect(pending.invitations).toHaveLength(1);
    expect(s.mailQueue).toEqual([]);
    expect(s.outbox).toEqual([]);
    // The owner's Members view says so, to tell the person where to come.
    const members = await s.app.request("/api/v1/libraries/owner/demo/members");
    expect(await members.json()).toMatchObject({ mail: false });
    // A member's view carries neither invitations nor the mail flag.
    const theirs = await friend.app.request("/api/v1/libraries/owner/demo/members");
    expect(((await theirs.json()) as object) ?? {}).not.toHaveProperty("mail");
  });

  test("the account says there is no mail, and the email cannot be changed (no 502)", async () => {
    const s = setup({ minimal: true });
    expect(await (await s.app.request("/api/v1/account")).json()).toMatchObject({
      mail: false,
      owner: true,
    });
    const r = await s.app.request("/api/v1/account/email", {
      method: "POST",
      headers: { Origin: ORIGIN, "Content-Type": "application/json" },
      body: JSON.stringify({ email: "new@example.org" }),
    });
    expect(r.status).toBe(409);
    expect(await r.json()).toMatchObject({
      code: "no_mail",
      error: "This Tempra sends no email, so your email cannot be changed here.",
    });
    expect(s.outbox).toEqual([]);
    expect(s.db.query("SELECT COUNT(*) AS n FROM sign_in_links").get()).toEqual({ n: 0 });
  });
});

describe("GET /api/v1/instance/parts", () => {
  test("the owner sees each part on or off, in plain words", async () => {
    const s = setup({
      env: {
        EMAIL: {},
        MAIL_FROM: "docs@acme.example",
        MAIL_QUEUE: {},
        IMAGES: {},
        WRITE_LIMITER: {},
        REQUEST_LIMITER: {},
        SESSION_LIMITER: {},
        // A key but no AGENT_QUEUE: @tempra is off.
        ANTHROPIC_API_KEY: "sk-test",
        // An address but no key: agent feedback is off.
        BRUTAL_URL: "https://brutal.acme.example",
      },
    });
    const r = await s.app.request("/api/v1/instance/parts");
    expect(r.status).toBe(200);
    const { parts } = (await r.json()) as {
      parts: { id: string; on: boolean; label: string; detail: string }[];
    };
    expect(Object.fromEntries(parts.map((p) => [p.id, p.on]))).toEqual({
      email: true,
      agent: false,
      images: true,
      render: false,
      posters: false,
      limits: true,
      feedback: false,
    });
    expect(parts.find((p) => p.id === "render")).toEqual({
      id: "render",
      on: false,
      label: "Diagrams drawn on the server",
      detail: "Diagrams aren't drawn on the server; the app still draws them in the browser.",
    });
    for (const p of parts) expect(p.label && p.detail).toBeTruthy();
  });

  test("anyone else, or a token, is refused as from /api/v1/instance/people", async () => {
    const s = setup();
    const other = await s.stranger();
    for (const path of ["/api/v1/instance/parts", "/api/v1/instance/people"]) {
      const r = await other.app.request(path);
      expect(r.status).toBe(404);
      expect(await r.json()).toMatchObject({ code: "no_route" });
      const token = await s.anon.request(path, { headers: { Authorization: "Bearer human" } });
      expect(token.status).not.toBe(200);
    }
    const [a, b] = await Promise.all(
      ["/api/v1/instance/parts", "/api/v1/instance/people"].map(async (p) =>
        (await s.anon.request(p, { headers: { Authorization: "Bearer human" } })).json(),
      ),
    );
    expect(a).toEqual(b as object);
  });
});
