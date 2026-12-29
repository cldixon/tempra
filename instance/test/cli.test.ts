import { Database, type SQLQueryBindings } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveDeployment } from "../../worker/config.ts";
import {
  type Ctx,
  deployPermissions,
  inCi,
  instanceUrl,
  main,
  migrationsSummary,
  newSetupCode,
  subdomainFromUrl,
  takeFlags,
  tokenUrl,
  zoneCandidates,
} from "../cli/commands.ts";
import { LOCAL_D1_ID } from "../config.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const CODE = /\b[0-9a-z]{4}-[0-9a-z]{4}-[0-9a-z]{4}-[0-9a-z]{4}\b/;
const MIGRATIONS = join(import.meta.dir, "../../worker/migrations");

/** A D1 database as the instance's migrations make it, in memory. */
function migratedDb(): Database {
  const db = new Database(":memory:");
  for (const file of readdirSync(MIGRATIONS)
    .filter((f) => f.endsWith(".sql"))
    .sort()) {
    const statements = readFileSync(join(MIGRATIONS, file), "utf8")
      .replace(/--.*$/gm, "")
      .split(";")
      .map((s) => s.trim())
      .filter(Boolean);
    db.transaction(() => {
      for (const s of statements) db.run(s);
    })();
  }
  return db;
}

interface Account {
  /** `cf auth whoami`; null: not signed in. */
  whoami?: Record<string, unknown> | null;
  zones?: { name: string; status?: string }[];
  /** R2's answer to listing buckets: an Error when R2 is off. */
  r2?: Error | null;
  /** The Zero Trust team domain; null: no organization. An Error: refused. */
  team?: string | null | Error;
  idps?: Record<string, unknown>[];
  policies?: Record<string, unknown>[];
  apps?: Record<string, unknown>[];
  /** A D1 database for the instance that already exists, migrated. */
  existingDb?: boolean;
  secrets?: string[];
  queues?: string[];
  /** Fail creating an Access application (not for want of permission) this many times. */
  appCreateFailures?: number;
  /**
   * Other Workers in the account, as `cf workers list` answers (each with its workers.dev URL);
   * `version` is its live version as `cf workers versions get` answers, bindings included.
   */
  workers?: {
    name: string;
    subdomain?: { enabled?: boolean; url?: string };
    version?: Record<string, unknown>;
  }[];
  /** The instance's D1 database exists, holding someone else's tables. */
  foreignDb?: boolean;
  /** DNS records in the account's zones, as `cf dns records list` answers. */
  dns?: { name: string; type: string; content: string }[];
  /** Workers' Custom Domains, as GET /workers/domains answers (with an API token). */
  domains?: { hostname: string; service: string }[];
  /** Zero Trust organization creation refused (not the name, not permission). */
  orgCreateRefused?: boolean;
  /** Email Sending: the sending domains each zone has, and whether their DNS is ready. */
  sending?: { name: string; zone: string; ready?: boolean }[];
  /** Refuse onboarding a sending domain. */
  sendingCreateRefused?: boolean;
  /** Refuse fixing a sending domain's DNS. */
  dnsFixRefused?: boolean;
  /** KV namespaces in the account. */
  kv?: { id: string; title: string }[];
  /** An R2 bucket that already exists. */
  bucketsExisting?: string[];
}

/**
 * One Cloudflare account behind cf: what `cf <args>` answers, and every change made, in order.
 * D1 queries run on a real SQLite database with the instance's migrations. Nothing real is called.
 */
function fakeCloudflare(a: Account = {}) {
  const state = {
    db: null as Database | null,
    dbId: null as string | null,
    migrated: false,
    buckets: [...(a.bucketsExisting ?? [])] as string[],
    queues: [...(a.queues ?? [])],
    workers: [...(a.workers ?? [])] as {
      name: string;
      subdomain?: { enabled?: boolean; url?: string };
      deployed_on?: string;
      version?: Record<string, unknown>;
    }[],
    sending: [...(a.sending ?? [])].map((x, i) => ({ id: `snd-${i}`, ...x })) as {
      id: string;
      name: string;
      zone: string;
      ready?: boolean;
    }[],
    kv: [...(a.kv ?? [])],
    /** The Queues a Worker consumes, as a deploy leaves them. */
    consumers: [] as { consumer_id: string; queue_id: string; script: string }[],
    /** Object keys in the instance's bucket. */
    objects: [] as string[],
    versions: [] as {
      id: string;
      annotations: Record<string, string>;
      bindings?: Record<string, unknown>[];
    }[],
    /** Secrets' values as cf read them (from the file `--text @<file>` names). */
    secretValues: {} as Record<string, string>,
    /** The permission bits of the file each secret's value came in. */
    secretModes: {} as Record<string, number>,
    team: a.team === undefined ? "acme.cloudflareaccess.com" : a.team,
    idps: [...(a.idps ?? [{ id: "otp", type: "onetimepin" }])],
    policies: [...(a.policies ?? [])],
    apps: [...(a.apps ?? [])],
    secrets: [...(a.secrets ?? [])],
    appCreateFailures: a.appCreateFailures ?? 0,
  };
  if (a.existingDb) {
    state.db = migratedDb();
    state.dbId = "old-d1";
    state.migrated = true;
  }
  if (a.foreignDb) {
    state.db = new Database(":memory:");
    state.db.run("CREATE TABLE orders (id INTEGER PRIMARY KEY)");
    state.db.run("CREATE TABLE customers (id INTEGER PRIMARY KEY)");
    state.dbId = "their-d1";
  }
  /** What changed, as "verb thing", in order (with `deploy` entries pushed by the harness). */
  const events: string[] = [];
  const bodies: Record<string, unknown>[] = [];
  let n = 0;
  const body = (args: string[]) => {
    const i = args.indexOf("--body");
    const b = i === -1 ? {} : (JSON.parse(args[i + 1] ?? "{}") as Record<string, unknown>);
    bodies.push(b);
    return b;
  };
  const whoami =
    a.whoami === null
      ? { authenticated: false }
      : {
          authenticated: true,
          email: "Owner@Example.com",
          accounts: [{ id: "acc1", name: "Acme" }],
          ...a.whoami,
        };

  async function cf(args: string[]): Promise<string> {
    const j = args.join(" ");
    const on = (prefix: string) => j === prefix || j.startsWith(`${prefix} `);
    if (on("auth whoami")) return JSON.stringify(whoami);
    if (on("zones list")) {
      const name = args[args.indexOf("--name") + 1];
      return JSON.stringify(
        (a.zones ?? []).filter((z) => z.name === name).map((z) => ({ id: `zone-${z.name}`, ...z })),
      );
    }
    if (on("workers list")) return JSON.stringify(state.workers);
    if (on("workers get")) {
      const w = state.workers.find((x) => x.name === args[2]);
      if (!w) throw new Error("cf workers get exited 1: [10007] This Worker does not exist");
      return JSON.stringify({ id: `w-${w.name}`, ...w });
    }
    // cf's deletes stop to ask without --force.
    if (/ (delete|bulk-delete)( |$)/.test(` ${j}`) && !args.includes("--force")) {
      throw new Error(`cf ${j} asked for confirmation (pass --force)`);
    }
    if (on("workers delete")) {
      if (state.consumers.some((c) => c.script === args[2])) {
        throw new Error(
          "cf workers delete exited 1: [10064] Cannot delete this Worker as it is a consumer for a Queue.",
        );
      }
      state.workers = state.workers.filter((x) => x.name !== args[2]);
      events.push(`delete worker ${args[2]}`);
      return "{}";
    }
    if (on("workers deployments list")) {
      const live = state.versions[0];
      return JSON.stringify({
        deployments: live ? [{ versions: [{ version_id: live.id, percentage: 100 }] }] : [],
      });
    }
    if (on("workers versions list")) return JSON.stringify(state.versions);
    if (on("workers versions get")) {
      const worker = state.workers.find((w) => w.name === args[args.indexOf("--worker-id") + 1]);
      if (!worker) throw new Error("cf workers versions get exited 1: [10007] no such Worker");
      if (worker.version) return JSON.stringify(worker.version);
      const v =
        args[3] === "latest" ? state.versions[0] : state.versions.find((x) => x.id === args[3]);
      if (!v) throw new Error("cf workers versions get exited 1: [10007] no such version");
      return JSON.stringify(v);
    }
    if (on("dns records list")) {
      const name = args[args.indexOf("--name") + 1];
      return JSON.stringify((a.dns ?? []).filter((r) => r.name === name));
    }
    const zoneOf = () => args[args.indexOf("-z") + 1]?.replace(/^zone-/, "");
    if (on("email-sending subdomains list")) {
      return JSON.stringify(
        state.sending
          .filter((x) => x.zone === zoneOf())
          .map((x) => ({ id: x.id, name: x.name, enabled: true })),
      );
    }
    if (on("email-sending subdomains create")) {
      if (a.sendingCreateRefused) {
        throw new Error(
          "cf email-sending subdomains create exited 1:\n│ [2010] Email Sending is not available on this account",
        );
      }
      const name = args[args.indexOf("--name") + 1] ?? "";
      const made = { id: `snd-${state.sending.length}`, name, zone: zoneOf() ?? "" };
      state.sending.push(made);
      events.push(`onboard sending ${name}`);
      return JSON.stringify({ id: made.id, name, enabled: true });
    }
    if (on("email-sending subdomains dns status")) {
      const x = state.sending.find((y) => y.id === args[4]);
      return JSON.stringify({ status: x?.ready ? "ready" : "missing", errors: [] });
    }
    if (on("email-sending subdomains dns fix")) {
      if (a.dnsFixRefused) {
        throw new Error(
          "cf email-sending subdomains dns fix exited 1:\n│ [409] multiple SPF records",
        );
      }
      const x = state.sending.find((y) => y.id === args[4]);
      if (x) x.ready = true;
      events.push(`fix dns ${x?.name}`);
      return "{}";
    }
    if (on("kv namespaces list")) return JSON.stringify(state.kv);
    if (on("kv namespaces delete")) {
      state.kv = state.kv.filter((k) => k.id !== args[3]);
      events.push(`delete kv ${args[3]}`);
      return "{}";
    }
    if (on("queues delete")) {
      state.queues = state.queues.filter((q) => `q-${q}` !== args[2]);
      events.push(`delete queue ${args[2]}`);
      return "{}";
    }
    if (on("d1 delete")) {
      state.dbId = null;
      state.db = null;
      events.push(`delete d1 ${args[2]}`);
      return "{}";
    }
    if (on("queues consumers list")) {
      const queue = args[args.indexOf("--queue-id") + 1];
      return JSON.stringify(state.consumers.filter((c) => c.queue_id === queue));
    }
    if (on("queues consumers delete")) {
      state.consumers = state.consumers.filter((c) => c.consumer_id !== args[3]);
      events.push(`delete consumer ${args[3]}`);
      return "{}";
    }
    if (on("r2 objects list")) {
      const prefix = args.includes("--prefix") ? (args[args.indexOf("--prefix") + 1] ?? "") : "";
      return JSON.stringify(
        state.objects.filter((k) => k.startsWith(prefix)).map((key) => ({ key })),
      );
    }
    if (on("r2 objects put")) {
      const bucket = args[args.indexOf("--bucket-name") + 1] ?? "";
      if (!state.buckets.includes(bucket))
        throw new Error("cf r2 objects put exited 1: [10006] no such bucket");
      if (!state.objects.includes(args[3] ?? "")) state.objects.push(args[3] ?? "");
      events.push(`mark bucket ${bucket}`);
      return "{}";
    }
    if (on("r2 objects bulk-delete")) {
      // cf cannot send the bodyless delete-everything form.
      if (!args.includes("--body")) throw new Error("--body is required for this command.");
      const keys = JSON.parse(args[args.indexOf("--body") + 1] ?? "[]") as string[];
      state.objects = state.objects.filter((k) => !keys.includes(k));
      events.push(`empty bucket ${args[args.indexOf("--bucket-name") + 1]}`);
      return "{}";
    }
    if (on("r2 buckets delete")) {
      if (state.objects.length) throw new Error("cf r2 buckets delete exited 1: [10008] not empty");
      state.buckets = state.buckets.filter((b) => b !== args[3]);
      events.push(`delete bucket ${args[3]}`);
      return "{}";
    }
    if (on("zero-trust access applications delete")) {
      state.apps = state.apps.filter((x) => x.id !== args[4]);
      events.push(`delete app ${args[4]}`);
      return "{}";
    }
    if (on("zero-trust access policies delete")) {
      state.policies = state.policies.filter((x) => x.id !== args[4]);
      events.push(`delete policy ${args[4]}`);
      return "{}";
    }
    if (on("r2 buckets list")) {
      if (a.r2) throw a.r2;
      return JSON.stringify({ buckets: state.buckets.map((name) => ({ name })) });
    }
    if (on("r2 buckets create")) {
      state.buckets.push(args[4] ?? "");
      events.push(`create bucket ${args[4]}`);
      return "{}";
    }
    if (on("d1 list")) {
      return JSON.stringify(state.dbId ? [{ uuid: state.dbId, name: args[3] }] : []);
    }
    if (on("d1 create")) {
      state.db = new Database(":memory:");
      state.dbId = "new-d1";
      events.push(`create d1 ${args[3]}`);
      return "{}";
    }
    if (on("d1 migrations apply")) {
      if (args[3] === LOCAL_D1_ID) return "[]";
      if (!state.migrated) {
        state.db = migratedDb();
        state.migrated = true;
        events.push("migrate");
      }
      return "[]";
    }
    if (on("d1 query")) {
      if (args[2] !== state.dbId || !state.db)
        throw new Error("cf d1 query exited 1: [7404] no such database");
      const { sql, params } = body(args) as { sql: string; params: SQLQueryBindings[] };
      const q = state.db.query(sql);
      if (/^\s*select/i.test(sql)) {
        return JSON.stringify([{ results: q.all(...params), success: true, meta: { changes: 0 } }]);
      }
      const r = q.run(...params);
      if (r.changes) events.push(`write ${sql.trim().split(/\s+/).slice(0, 3).join(" ")}`);
      return JSON.stringify([{ results: [], success: true, meta: { changes: r.changes } }]);
    }
    if (on("queues list"))
      return JSON.stringify(
        state.queues.map((queue_name) => ({ queue_name, queue_id: `q-${queue_name}` })),
      );
    if (on("queues create")) {
      state.queues.push(args.at(-1) ?? "");
      events.push(`create queue ${args.at(-1)}`);
      return "{}";
    }
    if (on("workers secrets list")) {
      if (!events.some((e) => e.startsWith("deploy")) && !a.secrets) {
        throw new Error("cf workers secrets list exited 1: Worker not found");
      }
      return JSON.stringify(state.secrets.map((name) => ({ name })));
    }
    if (on("workers secrets update")) {
      const text = args[args.indexOf("--text") + 1] ?? "";
      // cf reads a text flag's value from the file `@<path>` names.
      state.secretValues[args[3] ?? ""] = text.startsWith("@")
        ? readFileSync(text.slice(1), "utf8")
        : text;
      if (text.startsWith("@"))
        state.secretModes[args[3] ?? ""] = statSync(text.slice(1)).mode & 0o777;
      state.secrets.push(args[3] ?? "");
      events.push(`secret ${args[3]}`);
      return "{}";
    }
    if (on("zero-trust organization get")) {
      if (state.team instanceof Error) throw state.team;
      if (!state.team) throw new Error("cf zero-trust organization get exited 1: [9999] not found");
      return JSON.stringify({ auth_domain: state.team, name: "Acme" });
    }
    if (on("zero-trust organization create")) {
      const b = body(args);
      if (a.orgCreateRefused) {
        throw new Error(
          "cf zero-trust organization create exited 1:\n│ [12006] a Zero Trust plan must be chosen first",
        );
      }
      state.team = String(b.auth_domain);
      events.push(`create organization ${state.team}`);
      return JSON.stringify({ auth_domain: state.team, name: b.name });
    }
    if (on("zero-trust identity-providers list")) return JSON.stringify(state.idps);
    if (on("zero-trust identity-providers create")) {
      const made = { id: `idp-${++n}`, ...body(args) };
      state.idps.push(made);
      events.push("create idp");
      return JSON.stringify(made);
    }
    if (on("zero-trust access policies list")) return JSON.stringify(state.policies);
    if (on("zero-trust access policies create")) {
      const made = { id: `pol-${++n}`, ...body(args) };
      state.policies.push(made);
      events.push("create policy");
      return JSON.stringify(made);
    }
    if (on("zero-trust access policies update")) {
      const id = args[4];
      const made = { id, ...body(args) };
      state.policies = state.policies.map((p) => (p.id === id ? made : p));
      events.push("update policy");
      return JSON.stringify(made);
    }
    if (on("zero-trust access applications list")) return JSON.stringify(state.apps);
    if (on("zero-trust access applications create")) {
      const b = body(args);
      if (state.appCreateFailures > 0) {
        state.appCreateFailures--;
        throw new Error(
          "cf zero-trust access applications create exited 1: [12130] domain does not belong to zone",
        );
      }
      const made = { id: `app-${++n}`, aud: "aud123", ...b };
      state.apps.push(made);
      events.push(`create app ${b.domain}`);
      return JSON.stringify(made);
    }
    if (on("zero-trust access applications update")) {
      const id = args[4];
      const made = { id, aud: "aud123", ...body(args) };
      state.apps = state.apps.map((x) => (x.id === id ? made : x));
      events.push("update app");
      return JSON.stringify(made);
    }
    throw new Error(`unexpected cf ${j}`);
  }
  return { cf, state, events, bodies };
}

interface Options extends Account {
  config?: Record<string, unknown> | null;
  env?: Record<string, string>;
  deployOutput?: string;
  deployCode?: number;
  /** Answers to questions, in order; null: no terminal. */
  answers?: (string | null)[] | null;
  /**
   * An API token's view of the account's workers.dev subdomain (Ctx.tokenApi): a name, null for
   * none; undefined: no token, so only `cf workers list` can tell.
   */
  subdomain?: string | null | undefined;
  /** Files Ctx.readFile reads, by path (package.json of the package and of the folder). */
  readable?: Record<string, string>;
  /** What gh and git answer. */
  gh?: { installed?: boolean; signedIn?: boolean; remote?: string | null; fail?: boolean };
  /** Answers a command run with the terminal before the default (bun add, bunx tempra). */
  run?: (cmd: string[]) => { code: number; output: string } | undefined;
}

/** A folder and a Ctx whose cf, terminal and machine are stand-ins that record what was asked. */
/** The folder's tempra.config.json as it is now. */
const savedConfig = (h: { dir: string }) =>
  JSON.parse(readFileSync(join(h.dir, "tempra.config.json"), "utf-8"));

function harness(o: Options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "tempra-cli-"));
  dirs.push(dir);
  if (o.config !== null) {
    writeFileSync(
      join(dir, "tempra.config.json"),
      JSON.stringify(
        o.config ?? { worker: "acme-docs", domain: "docs.acme.dev", signin: "access" },
      ),
    );
  }
  const cloud = fakeCloudflare({ zones: [{ name: "acme.dev", status: "active" }], ...o });
  const cfCalls: string[][] = [];
  const runs: string[][] = [];
  const quietRuns: string[][] = [];
  const run = o.run;
  const execs: { cmd: string[]; input?: string }[] = [];
  const logs: string[] = [];
  const asked: { q: string; secret: boolean }[] = [];
  const opened: string[] = [];
  const files = new Map<string, string>();
  const answers = o.answers === undefined ? null : o.answers;
  let tokenSub = o.subdomain ?? null;
  const readable = new Map(Object.entries(o.readable ?? {}));
  const gh = { installed: true, signedIn: true, remote: "git@github.com:acme/docs.git", ...o.gh };
  const ctx: Ctx = {
    dir,
    pkgDir: "/pkg",
    env: { ...o.env },
    log: (line) => logs.push(line),
    async cf(args) {
      cfCalls.push(args);
      return cloud.cf(args);
    },
    async run(cmd, opts = {}) {
      runs.push(cmd);
      if (opts.quiet) quietRuns.push(cmd);
      const runOwn = run?.(cmd);
      if (runOwn) return runOwn;
      if (cmd.includes("deploy") && !cmd.includes("--dry-run") && (o.deployCode ?? 0) === 0) {
        // What the Worker was deployed with: the settings as they are now.
        const saved = JSON.parse(readFileSync(join(dir, "tempra.config.json"), "utf-8"));
        cloud.events.push(
          `deploy${saved.access ? ` with access ${saved.access.aud}` : ""}${saved.mail ? ` with mail ${saved.mail.from}` : ""}`,
        );
        const name = String(saved.worker);
        const tag = cmd[cmd.indexOf("--tag") + 1];
        cloud.state.versions.unshift({
          id: `ver-${cloud.state.versions.length + 1}`,
          annotations: cmd.includes("--tag") && tag ? { "workers/tag": tag } : {},
          // What cf deploy binds (worker/config.ts), as the version reports it.
          bindings: [
            { type: "durable_object_namespace", name: "LIBRARY", class_name: "Library" },
            { type: "d1", name: "DB", id: cloud.state.dbId },
            { type: "r2_bucket", name: "BLOBS", bucket_name: `${name}-blobs` },
          ],
        });
        if (!cloud.state.workers.some((w) => w.name === name)) {
          cloud.state.workers.push({
            name,
            deployed_on: "2026-12-12T10:00:00Z",
            subdomain: { enabled: !saved.domain, url: `https://${name}.acme.workers.dev` },
          });
        }
      }
      return {
        code: o.deployCode ?? 0,
        output: o.deployOutput ?? "Uploaded acme-docs\nhttps://acme-docs.acme.workers.dev\n",
      };
    },
    async exec(cmd, opts = {}) {
      execs.push({ cmd, ...(opts.input !== undefined && { input: opts.input }) });
      const j = cmd.join(" ");
      if (cmd[0] === "gh" && !gh.installed) return { code: 127, output: "" };
      if (j === "gh --version") return { code: 0, output: "gh version 2" };
      if (j === "gh auth status") return { code: gh.signedIn ? 0 : 1, output: "" };
      if (j.startsWith("gh secret set")) {
        return gh.fail
          ? { code: 1, output: `HTTP 403 setting ${opts.input}` }
          : { code: 0, output: "" };
      }
      if (j === "git remote get-url origin") {
        return gh.remote ? { code: 0, output: `${gh.remote}\n` } : { code: 2, output: "" };
      }
      throw new Error(`unexpected exec ${j}`);
    },
    ask(q, opts = {}) {
      asked.push({ q, secret: !!opts.secret });
      if (answers === null) return null;
      return answers.shift() ?? "";
    },
    async tokenApi() {
      if (o.subdomain === undefined) return null;
      return async (method, path, body) => {
        cfCalls.push(["(api)", method, path]);
        if (method === "GET" && path.startsWith("/workers/domains?hostname=")) {
          const host = decodeURIComponent(path.split("=")[1] ?? "");
          return (o.domains ?? []).filter((x) => x.hostname === host);
        }
        if (path !== "/workers/subdomain") throw new Error(`unexpected api ${method} ${path}`);
        if (method === "PUT") {
          tokenSub = (body as { subdomain: string }).subdomain;
          cloud.events.push(`register subdomain ${tokenSub}`);
          return { subdomain: tokenSub };
        }
        if (!tokenSub) throw new Error("GET /workers/subdomain: 404 10007 no subdomain.");
        return { subdomain: tokenSub };
      };
    },
    readFile: (path) => readable.get(path) ?? null,
    async open(url) {
      opened.push(url);
    },
    writeFile: (path, text) => files.set(path, text),
    exists: (path) => files.has(path),
  };
  const out = () => logs.join("\n");
  const saved = () => JSON.parse(readFileSync(join(dir, "tempra.config.json"), "utf-8"));
  const owner = () => {
    const db = cloud.state.db;
    if (!db) return null;
    return db
      .query(
        "SELECT u.email, u.handle, u.actor FROM instance i JOIN users u ON u.id = i.owner WHERE i.id = 1",
      )
      .get() as { email: string; handle: string; actor: string } | null;
  };
  return {
    ctx,
    dir,
    cfCalls,
    runs,
    quietRuns,
    execs,
    logs,
    asked,
    opened,
    out,
    files,
    cloud,
    saved,
    owner,
    readable,
  };
}

const calls = (h: { cfCalls: string[][] }, start: string) =>
  h.cfCalls.filter((c) => c.join(" ").startsWith(start));

/** cf calls that change something in the account. */
const changes = (h: { cloud: { events: string[] } }) =>
  h.cloud.events.filter((e) => !e.startsWith("deploy"));

describe("arguments", () => {
  test("no command, help and --help print the usage", async () => {
    for (const argv of [[], ["help"], ["--help"], ["-h"]]) {
      const h = harness();
      expect(await main(argv, h.ctx)).toBe(0);
      expect(h.out()).toContain("Usage: tempra <command>");
      expect(h.cfCalls).toEqual([]);
    }
  });

  test("the usage names setup's three answers as flags, ci, and no access sync", async () => {
    const h = harness();
    await main(["help"], h.ctx);
    for (const word of ["--worker", "--domain", "--email", "TEMPRA_OWNER_EMAIL", "  ci "]) {
      expect(h.out()).toContain(word);
    }
    expect(h.out()).not.toContain("access sync");
  });

  test("an unknown command is refused with the usage", async () => {
    const h = harness();
    expect(await main(["deploi"], h.ctx)).toBe(1);
    expect(h.out()).toContain("Unknown command: deploi");
    expect(h.cfCalls).toEqual([]);
  });

  test("unknown subcommands are refused", async () => {
    for (const argv of [["secrets", "rotate"], ["access", "open"], ["access"]]) {
      const h = harness();
      expect(await main(argv, h.ctx)).toBe(1);
      expect(h.out()).toContain("Unknown:");
    }
  });

  test("without settings, deploy says how to get them and calls nothing", async () => {
    const h = harness({ config: null });
    expect(await main(["deploy"], h.ctx)).toBe(1);
    expect(h.out()).toContain("No tempra.config.json");
    expect(h.out()).toContain("bun run setup");
    expect(h.cfCalls).toEqual([]);
    expect(h.runs).toEqual([]);
  });

  test("a bad Worker name is refused before anything runs", async () => {
    const h = harness({ config: { worker: "Not A Name" } });
    expect(await main(["deploy"], h.ctx)).toBe(1);
    expect(h.out()).toContain("Not a Worker name");
    expect(h.runs).toEqual([]);
  });

  test("CI is any value but empty, 0 and false", () => {
    expect(inCi({ CI: "true" })).toBe(true);
    expect(inCi({ CI: "1" })).toBe(true);
    expect(inCi({ CI: "false" })).toBe(false);
    expect(inCi({ CI: "0" })).toBe(false);
    expect(inCi({ CI: "" })).toBe(false);
    expect(inCi({})).toBe(false);
  });

  test("flags are taken out by name, with or without =, and the rest kept in order", () => {
    expect(
      takeFlags(
        ["--email", "a@b.c", "--message", "v1", "--domain=", "--worker=x", "--keep-vars"],
        ["worker", "domain", "email"],
      ),
    ).toEqual({
      flags: { email: "a@b.c", domain: "", worker: "x" },
      rest: ["--message", "v1", "--keep-vars"],
    });
    expect(takeFlags(["--domain", "--email", "a@b.c"], ["domain", "email"]).flags).toEqual({
      domain: "",
      email: "a@b.c",
    });
  });
});

describe("deploy", () => {
  test("finds or makes the database, migrates it, makes missing queues, then deploys", async () => {
    const h = harness({ config: { worker: "acme-docs", signin: "email" } });
    expect(await main(["deploy", "--message", "v1"], h.ctx)).toBe(0);
    expect(calls(h, "d1 create")).toEqual([["d1", "create", "--name", "acme-docs-accounts"]]);
    expect(calls(h, "d1 migrations apply")).toEqual([
      ["d1", "migrations", "apply", "new-d1", "--dir", "/pkg/migrations"],
    ]);
    expect(calls(h, "queues create").map((c) => c.at(-1))).toEqual([
      "acme-docs-sweep",
      "acme-docs-agent",
    ]);
    expect(h.runs).toEqual([["bunx", "cf", "deploy", "--message", "v1"]]);
    // The migrations come before the deploy: a new Worker must find its tables.
    expect(h.cloud.events.indexOf("migrate")).toBeLessThan(h.cloud.events.indexOf("deploy"));
  });

  test("an existing database is reused, not made again", async () => {
    const h = harness({
      config: { worker: "acme-docs", signin: "email" },
      existingDb: true,
      queues: ["acme-docs-sweep", "acme-docs-agent", "acme-docs-mail"],
    });
    expect(await main(["deploy"], h.ctx)).toBe(0);
    expect(calls(h, "d1 create")).toEqual([]);
    expect(calls(h, "queues create")).toEqual([]);
    expect(calls(h, "d1 migrations apply")[0]?.[3]).toBe("old-d1");
  });

  test("--dry-run touches nothing remote: no migrations, no queues, cf deploy --dry-run only", async () => {
    const h = harness();
    expect(await main(["deploy", "--dry-run"], h.ctx)).toBe(0);
    expect(h.cfCalls).toEqual([]);
    expect(h.runs).toEqual([["bunx", "cf", "deploy", "--dry-run"]]);
  });

  test("a failed cf deploy fails the command", async () => {
    const h = harness({ deployCode: 2, deployOutput: "boom" });
    expect(await main(["deploy"], h.ctx)).toBe(2);
  });

  test("never calls Access, and never sets or prints a setup code", async () => {
    for (const env of [{}, { CI: "true" }] as Record<string, string>[]) {
      const h = harness({
        env,
        config: {
          worker: "acme-docs",
          domain: "docs.acme.dev",
          signin: "access",
          access: { team: "acme.cloudflareaccess.com", aud: "aud123" },
        },
      });
      expect(await main(["deploy"], h.ctx)).toBe(0);
      expect(calls(h, "zero-trust")).toEqual([]);
      expect(calls(h, "workers secrets update")).toEqual([]);
      expect(h.out()).not.toMatch(CODE);
      expect(h.out()).not.toContain("Setup code");
    }
  });

  test("Access not set up yet: deploy says to run setup, and succeeds", async () => {
    const h = harness();
    expect(await main(["deploy"], h.ctx)).toBe(0);
    expect(h.out()).toContain("bun run setup");
  });
});

describe("setup: check first", () => {
  test("signed out of Cloudflare: one gap, and nothing is touched", async () => {
    const h = harness({ whoami: null });
    expect(await main(["setup", "--email", "owner@example.com"], h.ctx)).toBe(1);
    expect(h.out()).toContain("Nothing was changed");
    expect(h.out()).toContain("bunx cf auth login");
    expect(changes(h)).toEqual([]);
    expect(h.runs).toEqual([]);
  });

  test("a login reaching several accounts lists them, with the line to pick one", async () => {
    const h = harness({
      whoami: {
        accounts: [
          { id: "acc1", name: "Acme" },
          { id: "acc2", name: "Side project" },
        ],
      },
    });
    expect(await main(["setup", "--email", "owner@example.com"], h.ctx)).toBe(1);
    expect(h.out()).toContain("reaches 2 accounts");
    expect(h.out()).toContain("export CLOUDFLARE_ACCOUNT_ID=acc1   # Acme");
    expect(h.out()).toContain("export CLOUDFLARE_ACCOUNT_ID=acc2   # Side project");
    expect(h.runs).toEqual([]);

    const picked = harness({
      env: { CLOUDFLARE_ACCOUNT_ID: "acc2" },
      whoami: {
        accounts: [
          { id: "acc1", name: "Acme" },
          { id: "acc2", name: "Side project" },
        ],
      },
    });
    expect(await main(["setup", "--email", "owner@example.com"], picked.ctx)).toBe(0);
    expect(picked.out()).toContain('account "Side project"');
    expect(calls(picked, "zones list")[0]).toContain("acc2");
    // Setup saves the account, so the next command needs no variable.
    expect(savedConfig(picked).account).toBe("acc2");
  });

  test("the settings file's account is cf's, unless CLOUDFLARE_ACCOUNT_ID names another", async () => {
    const config = { worker: "acme-docs", account: "acc2", signin: "access" };
    const h = harness({ config });
    expect(await main(["deploy", "--dry-run"], h.ctx)).toBe(0);
    expect(h.ctx.env.CLOUDFLARE_ACCOUNT_ID).toBe("acc2");

    const named = harness({ config, env: { CLOUDFLARE_ACCOUNT_ID: "acc1" } });
    expect(await main(["deploy", "--dry-run"], named.ctx)).toBe(0);
    expect(named.ctx.env.CLOUDFLARE_ACCOUNT_ID).toBe("acc1");

    const wrong = harness({ config, whoami: { accounts: [{ id: "acc1", name: "Acme" }] } });
    expect(await main(["setup", "--email", "owner@example.com"], wrong.ctx)).toBe(1);
    expect(wrong.out()).toContain("acc2");
    expect(wrong.out()).toContain("is not one this login reaches");
    expect(savedConfig(wrong).account).toBe("acc2");
  });

  test("every gap is reported at once, each with its fix, before anything is made", async () => {
    const h = harness({
      zones: [],
      r2: new Error(
        "cf r2 buckets list exited 1:\n[10042] Please enable R2 through the Cloudflare Dashboard.",
      ),
      team: new Error("cf zero-trust organization get exited 1: [10000] Authentication error"),
    });
    expect(await main(["setup", "--email", "owner@example.com"], h.ctx)).toBe(1);
    const out = h.out();
    expect(out).toContain("Fix these first");
    expect(out).toContain("docs.acme.dev is not on a zone in this account");
    expect(out).toContain("https://dash.cloudflare.com/?to=/:account/add-site");
    expect(out).toContain('--domain ""');
    expect(out).toContain("R2 is not enabled");
    expect(out).toContain("https://dash.cloudflare.com/?to=/:account/r2/overview");
    expect(out).toContain("Zero Trust organization");
    expect(changes(h)).toEqual([]);
    expect(h.runs).toEqual([]);
    expect(h.asked).toEqual([]);
  });

  test("a zone not yet active is a gap", async () => {
    const h = harness({ zones: [{ name: "acme.dev", status: "pending" }] });
    expect(await main(["setup", "--email", "owner@example.com"], h.ctx)).toBe(1);
    expect(h.out()).toContain("acme.dev is pending");
  });

  test("an account known to have no workers.dev subdomain is a gap", async () => {
    const h = harness({ config: { worker: "acme-docs", signin: "access" }, subdomain: null });
    expect(await main(["setup", "--email", "owner@example.com"], h.ctx)).toBe(1);
    expect(h.out()).toContain("no workers.dev subdomain");
    expect(h.runs).toEqual([]);
  });

  test("the plan lists what is about to be made, before it is made", async () => {
    const h = harness({ team: null });
    expect(await main(["setup", "--email", "owner@example.com"], h.ctx)).toBe(0);
    const out = h.out();
    const plan = out.slice(out.indexOf("About to:"), out.indexOf("D1 migrations"));
    for (const line of [
      "create D1 acme-docs-accounts",
      "create R2 bucket acme-docs-blobs",
      "create Queues acme-docs-sweep, acme-docs-agent",
      "create a Zero Trust organization (free), team acme-docs.cloudflareaccess.com",
      "Access application for docs.acme.dev/sign-in/access",
      "make owner@example.com the owner",
      "deploy the Worker acme-docs on docs.acme.dev",
    ]) {
      expect(plan).toContain(line);
    }
  });

  test("zones are looked up from the most specific name", () => {
    expect(zoneCandidates("docs.acme.co.uk")).toEqual(["docs.acme.co.uk", "acme.co.uk", "co.uk"]);
    expect(zoneCandidates("acme.dev")).toEqual(["acme.dev"]);
  });
});

describe("setup: one command, one deploy, then sign in", () => {
  test("with a domain: the owner written, Access made, one deploy that carries it", async () => {
    const h = harness();
    expect(await main(["setup", "--email", "Owner@Example.com"], h.ctx)).toBe(0);
    expect(h.cloud.events).toEqual([
      "create d1 acme-docs-accounts",
      "migrate",
      "create bucket acme-docs-blobs",
      "mark bucket acme-docs-blobs",
      "create queue acme-docs-sweep",
      "create queue acme-docs-agent",
      "write INSERT OR IGNORE",
      "write INSERT INTO instance",
      "create policy",
      "create app docs.acme.dev/sign-in/access",
      "deploy with access aud123",
    ]);
    expect(h.owner()).toEqual({
      email: "owner@example.com",
      handle: "owner",
      actor: "human:owner",
    });
    expect(h.saved()).toMatchObject({
      signin: "access",
      access: { team: "acme.cloudflareaccess.com", aud: "aud123" },
    });
    // No setup code on this path, and the last line says where to sign in.
    expect(calls(h, "workers secrets")).toEqual([]);
    expect(h.out()).not.toMatch(CODE);
    expect(h.logs.at(-1)).toBe(
      "\nOpen https://docs.acme.dev and sign in as owner@example.com (Cloudflare mails you a one-time PIN).",
    );
  });

  test("the Access policy admits the owner alone; invited people use links and passkeys (TEMPRA-327)", async () => {
    const h = harness();
    await main(["setup", "--email", "owner@example.com"], h.ctx);
    expect(h.cloud.state.policies[0]).toMatchObject({
      name: "acme-docs: sign-in",
      decision: "allow",
      include: [{ email: { email: "owner@example.com" } }],
    });
  });

  test("the owner's email is asked once, the Cloudflare login's as the default", async () => {
    const h = harness({ answers: [""] });
    expect(await main(["setup"], h.ctx)).toBe(0);
    expect(h.asked.map((a) => a.q)).toEqual([
      "Your email, to own the instance and sign in with [owner@example.com]:",
    ]);
    expect(h.owner()?.email).toBe("owner@example.com");

    const typed = harness({ answers: ["not an email", "Ann@Example.com"] });
    expect(await main(["setup"], typed.ctx)).toBe(0);
    expect(typed.owner()?.email).toBe("ann@example.com");
  });

  test("TEMPRA_OWNER_EMAIL answers it, in CI too; a bad --email is refused", async () => {
    const h = harness({ env: { CI: "true", TEMPRA_OWNER_EMAIL: "ann@example.com" } });
    expect(await main(["setup"], h.ctx)).toBe(0);
    expect(h.owner()?.email).toBe("ann@example.com");
    expect(h.asked).toEqual([]);

    const bad = harness();
    expect(await main(["setup", "--email", "nope"], bad.ctx)).toBe(1);
    expect(bad.out()).toContain("Not an email address");
    expect(bad.runs).toEqual([]);
  });

  test("an existing account for the email is made the owner, not a second one", async () => {
    const h = harness({ existingDb: true });
    const db = h.cloud.state.db as Database;
    db.run("INSERT INTO users (id, email, actor, handle, created) VALUES (?, ?, ?, ?, ?)", [
      "user_ann",
      "ann@example.com",
      "human:annie",
      "annie",
      new Date().toISOString(),
    ]);
    expect(await main(["setup", "--email", "ann@example.com"], h.ctx)).toBe(0);
    expect(h.owner()).toEqual({ email: "ann@example.com", handle: "annie", actor: "human:annie" });
    expect((db.query("SELECT COUNT(*) AS n FROM users").get() as { n: number }).n).toBe(1);
  });

  test("a taken handle gets the next free one, as the Worker's sign-up does", async () => {
    const h = harness({ existingDb: true });
    (h.cloud.state.db as Database).run(
      "INSERT INTO users (id, email, actor, handle, created) VALUES (?, ?, ?, ?, ?)",
      ["user_o", "owner@other.example", "human:owner", "owner", new Date().toISOString()],
    );
    expect(await main(["setup", "--email", "owner@example.com"], h.ctx)).toBe(0);
    expect(h.owner()).toMatchObject({ email: "owner@example.com", handle: "owner-2" });
  });

  test("run again on a claimed instance: no question, no owner change, nothing to correct", async () => {
    const h = harness();
    expect(await main(["setup", "--email", "owner@example.com"], h.ctx)).toBe(0);
    const before = h.cloud.events.length;
    const again = { ...h.ctx, ask: h.ctx.ask };
    h.logs.length = 0;
    expect(await main(["setup", "--email", "eve@example.com"], again)).toBe(0);
    expect(h.out()).toContain("already has an owner; --email changes nothing");
    expect(h.owner()?.email).toBe("owner@example.com");
    expect(h.asked).toEqual([]);
    // Only a deploy: Access was as it should be, and nothing else was made.
    expect(h.cloud.events.slice(before)).toEqual(["deploy with access aud123"]);
    expect(h.out()).toContain("Access is as it should be");
  });

  test("a policy that admits anyone with a PIN is converged to the owner alone, once", async () => {
    const listed = {
      id: "pol-old",
      name: "acme-docs: sign-in",
      decision: "allow",
      include: [{ login_method: { id: "otp" } }],
      exclude: [],
      require: [],
    };
    const app = {
      id: "app-old",
      aud: "aud123",
      name: "acme-docs",
      domain: "docs.acme.dev/sign-in/access",
      destinations: [{ type: "public", uri: "docs.acme.dev/sign-in/access" }],
      type: "self_hosted",
      session_duration: "5m",
      allowed_idps: ["otp"],
      auto_redirect_to_identity: true,
      app_launcher_visible: false,
      policies: [{ id: "pol-old", precedence: 1 }],
    };
    const h = harness({
      existingDb: true,
      policies: [listed],
      apps: [app],
      config: {
        worker: "acme-docs",
        domain: "docs.acme.dev",
        signin: "access",
        access: { team: "acme.cloudflareaccess.com", aud: "aud123" },
      },
    });
    expect(await main(["setup", "--email", "owner@example.com"], h.ctx)).toBe(0);
    expect(changes(h).filter((e) => /policy|app|organization|idp/.test(e))).toEqual([
      "update policy",
    ]);
    expect(h.cloud.state.policies).toEqual([
      expect.objectContaining({
        id: "pol-old",
        include: [{ email: { email: "owner@example.com" } }],
      }),
    ]);
    expect(h.cloud.state.apps).toHaveLength(1);
    const before = h.cloud.events.length;
    expect(await main(["setup"], h.ctx)).toBe(0);
    expect(changes({ cloud: { events: h.cloud.events.slice(before) } })).toEqual([]);
  });

  test("access setup before there is an owner admits nobody; access sync is no longer needed", async () => {
    const listed = {
      id: "pol-old",
      name: "acme-docs: sign-in",
      decision: "allow",
      include: [{ login_method: { id: "otp" } }],
    };
    const h = harness({ policies: [listed] });
    expect(await main(["access", "setup"], h.ctx)).toBe(0);
    expect(h.cloud.state.policies[0]).toMatchObject({
      include: [{ email_domain: { domain: "invalid" } }],
    });
    expect(h.saved().access).toEqual({ team: "acme.cloudflareaccess.com", aud: "aud123" });
    expect(h.out()).toContain("bun run deploy");

    const sync = harness();
    expect(await main(["access", "sync"], sync.ctx)).toBe(0);
    expect(sync.out()).toContain("Nothing to sync");
    expect(sync.cfCalls).toEqual([]);
  });

  test("no Zero Trust organization: one is made before the application", async () => {
    const h = harness({ team: null });
    expect(await main(["setup", "--email", "owner@example.com"], h.ctx)).toBe(0);
    expect(h.cloud.events).toContain("create organization acme-docs.cloudflareaccess.com");
    expect(
      h.cloud.events.indexOf("create organization acme-docs.cloudflareaccess.com"),
    ).toBeLessThan(h.cloud.events.indexOf("create app docs.acme.dev/sign-in/access"));
    expect(h.saved().access.team).toBe("acme-docs.cloudflareaccess.com");
    expect(h.cloud.bodies).toContainEqual({
      name: "Tempra",
      auth_domain: "acme-docs.cloudflareaccess.com",
    });
  });

  test("workers.dev with a known subdomain: Access first, one deploy", async () => {
    const h = harness({ config: { worker: "acme-docs", signin: "access" }, subdomain: "acme" });
    expect(await main(["setup", "--email", "owner@example.com"], h.ctx)).toBe(0);
    expect(
      h.cloud.events.filter((e) => e.startsWith("create app") || e.startsWith("deploy")),
    ).toEqual([
      "create app acme-docs.acme.workers.dev/sign-in/access",
      "deploy with access aud123",
    ]);
    expect(h.logs.at(-1)).toContain("Open https://acme-docs.acme.workers.dev and sign in");
  });

  test("workers.dev, subdomain unknown: deploy, make the application, deploy again by itself", async () => {
    const h = harness({ config: { worker: "acme-docs", signin: "access" }, subdomain: undefined });
    expect(await main(["setup", "--email", "owner@example.com"], h.ctx)).toBe(0);
    expect(
      h.cloud.events.filter((e) => e.startsWith("create app") || e.startsWith("deploy")),
    ).toEqual([
      "deploy",
      "create app acme-docs.acme.workers.dev/sign-in/access",
      "deploy with access aud123",
    ]);
    expect(h.runs).toHaveLength(2);
    expect(h.logs.at(-1)).toBe(
      "\nOpen https://acme-docs.acme.workers.dev and sign in as owner@example.com (Cloudflare mails you a one-time PIN).",
    );
  });

  test("workers.dev with only a login: the subdomain from another Worker's URL, one deploy", async () => {
    const h = harness({
      config: { worker: "acme-docs", signin: "access" },
      workers: [
        { name: "blog", subdomain: { enabled: true, url: "https://blog.acme.workers.dev" } },
      ],
    });
    expect(await main(["setup", "--email", "owner@example.com"], h.ctx)).toBe(0);
    expect(calls(h, "workers list")).not.toEqual([]);
    expect(
      h.cloud.events.filter((e) => e.startsWith("create app") || e.startsWith("deploy")),
    ).toEqual([
      "create app acme-docs.acme.workers.dev/sign-in/access",
      "deploy with access aud123",
    ]);
    expect(h.runs).toHaveLength(1);
  });

  test("no workers.dev subdomain: --subdomain registers one with a token, then one deploy", async () => {
    const h = harness({ config: { worker: "acme-docs", signin: "access" }, subdomain: null });
    expect(
      await main(["setup", "--email", "owner@example.com", "--subdomain", "acme"], h.ctx),
    ).toBe(0);
    expect(h.out()).toContain("register acme.workers.dev as the account's workers.dev subdomain");
    expect(
      h.cloud.events.filter(
        (e) => e.startsWith("register") || e.startsWith("create app") || e.startsWith("deploy"),
      ),
    ).toEqual([
      "register subdomain acme",
      "create app acme-docs.acme.workers.dev/sign-in/access",
      "deploy with access aud123",
    ]);
  });

  test("no workers.dev subdomain and no --subdomain: a gap that says both ways out", async () => {
    const h = harness({ config: { worker: "acme-docs", signin: "access" }, subdomain: null });
    expect(await main(["setup", "--email", "owner@example.com"], h.ctx)).toBe(1);
    expect(h.out()).toContain("--subdomain <name>");
    expect(h.out()).toContain("workers-and-pages");
    expect(changes(h)).toEqual([]);
    expect(await main(["setup", "--subdomain", "Not_ok"], h.ctx)).toBe(1);
    expect(h.out()).toContain("a workers.dev subdomain is lowercase");
  });

  test("setup deploys quietly, with cf's output shown only when the deploy fails", async () => {
    const ok = harness();
    expect(await main(["setup", "--email", "owner@example.com"], ok.ctx)).toBe(0);
    expect(ok.quietRuns).toHaveLength(1);
    expect(ok.out()).not.toContain("Uploaded acme-docs");
    const bad = harness({
      deployCode: 1,
      deployOutput: "Building\n✘ [ERROR] binding EMAIL is wrong",
    });
    expect(await main(["setup", "--email", "owner@example.com"], bad.ctx)).toBe(1);
    expect(bad.out()).toContain("✘ [ERROR] binding EMAIL is wrong");
    expect(bad.logs.at(-1)).toBe("cf deploy failed (exit 1).");
  });

  test("a deploy refused for want of a workers.dev subdomain says how to get one", async () => {
    const h = harness({
      config: { worker: "acme-docs", signin: "email" },
      deployCode: 1,
      deployOutput: "You need to register a workers.dev subdomain before publishing to workers.dev",
    });
    expect(await main(["deploy"], h.ctx)).toBe(1);
    expect(h.out()).toContain("This account has no workers.dev subdomain yet");
  });

  test("no Zero Trust organization and Cloudflare will not make one: what to click, exactly", async () => {
    const h = harness({ team: null, orgCreateRefused: true });
    expect(await main(["setup", "--email", "owner@example.com"], h.ctx)).toBe(1);
    expect(h.out()).toContain("[12006] a Zero Trust plan must be chosen first");
    expect(h.out()).toContain("https://one.dash.cloudflare.com/");
    expect(h.out()).toContain("team name acme-docs");
    expect(h.out()).toContain("Zero Trust Free plan");
    expect(h.out()).toContain("bun run setup");
    expect(h.runs).toEqual([]);
  });

  test("an application refused before the Worker exists: deploy, make it, deploy again", async () => {
    const h = harness({ appCreateFailures: 1 });
    expect(await main(["setup", "--email", "owner@example.com"], h.ctx)).toBe(0);
    expect(h.out()).toContain("could not be made before the Worker exists");
    expect(
      h.cloud.events.filter((e) => e.startsWith("create app") || e.startsWith("deploy")),
    ).toEqual(["deploy", "create app docs.acme.dev/sign-in/access", "deploy with access aud123"]);
  });

  test("Access refused for want of permission stops setup with the way to fix it", async () => {
    const h = harness({ team: null });
    // The organization cannot be created with this login.
    const cf = h.ctx.cf;
    h.ctx.cf = async (args, opts) => {
      if (args.join(" ").startsWith("zero-trust organization create")) {
        throw new Error("cf zero-trust organization create exited 1: [10000] Authentication error");
      }
      return cf(args, opts);
    };
    expect(await main(["setup", "--email", "owner@example.com"], h.ctx)).toBe(1);
    expect(h.out()).toContain("bunx cf auth login --force");
    expect(h.runs).toEqual([]);
  });

  test("with flags and no settings file, nothing is asked and the domain is kept", async () => {
    const h = harness({ config: null, answers: [] });
    expect(
      await main(
        ["setup", "--worker", "team-docs", "--domain", "Docs.Acme.dev", "--email", "a@b.co"],
        h.ctx,
      ),
    ).toBe(0);
    expect(h.asked).toEqual([]);
    expect(h.saved()).toMatchObject({
      worker: "team-docs",
      domain: "docs.acme.dev",
      signin: "access",
    });
    expect(h.runs[0]).toEqual(["bunx", "cf", "deploy"]);

    const workersDev = harness({ config: null, answers: [], subdomain: "acme" });
    expect(
      await main(
        ["setup", "--worker", "x-docs", "--domain", "", "--email", "a@b.co"],
        workersDev.ctx,
      ),
    ).toBe(0);
    expect(workersDev.saved().domain).toBeNull();
  });

  test("bad flags are refused before anything runs", async () => {
    for (const argv of [
      ["setup", "--worker", "Bad Name"],
      ["setup", "--domain", "https://docs.acme.dev"],
    ]) {
      const h = harness({ config: null });
      expect(await main(argv, h.ctx)).toBe(1);
      expect(h.cfCalls).toEqual([]);
    }
  });

  test("with no settings file and no terminal, the defaults are written", async () => {
    const h = harness({ config: null, subdomain: "acme" });
    expect(await main(["setup", "--email", "a@b.co"], h.ctx)).toBe(0);
    expect(h.saved()).toMatchObject({
      worker: "tempra",
      domain: null,
      title: "Tempra",
      signin: "access",
      render: false,
    });
  });

  test("in CI with no settings file and no --worker, it refuses rather than guess", async () => {
    const h = harness({ config: null, env: { CI: "1" } });
    expect(await main(["setup"], h.ctx)).toBe(1);
    expect(h.runs).toEqual([]);
  });

  test("other arguments pass through to cf deploy", async () => {
    const h = harness();
    expect(await main(["setup", "--email", "a@b.co", "--keep-vars"], h.ctx)).toBe(0);
    expect(h.runs).toEqual([["bunx", "cf", "deploy", "--keep-vars"]]);
  });
});

describe("setup: the setup code is the fallback", () => {
  test("no terminal and no email: no owner, a setup code printed once with /claim", async () => {
    const h = harness();
    expect(await main(["setup"], h.ctx)).toBe(0);
    expect(h.owner()).toBeNull();
    const set = calls(h, "workers secrets update");
    expect(set).toHaveLength(1);
    expect(set[0]?.slice(0, 6)).toEqual([
      "workers",
      "secrets",
      "update",
      "SETUP_CODE",
      "--worker",
      "acme-docs",
    ]);
    // The code goes to cf in a file, never on its command line.
    expect(set[0]?.at(-1)).toMatch(/^@.*tempra-secret-/);
    expect(set[0]?.join(" ")).not.toMatch(CODE);
    const code = h.cloud.state.secretValues.SETUP_CODE ?? "";
    expect(code).toMatch(CODE);
    expect(h.out().split(code)).toHaveLength(2); // printed exactly once
    expect(h.out()).toContain("https://docs.acme.dev/claim");
    // Access is set up all the same: the claim's page is not behind it.
    expect(h.saved().access).toBeDefined();
  });

  test("in CI with no email, sets no setup code and prints none", async () => {
    const h = harness({ env: { CI: "true" } });
    expect(await main(["setup"], h.ctx)).toBe(0);
    expect(calls(h, "workers secrets update")).toEqual([]);
    expect(h.out()).not.toMatch(CODE);
    expect(h.out()).toContain("CI logs may be public");
    expect(h.out()).toContain("--email");
  });

  test("run again, it makes no new code when the Worker has one", async () => {
    const h = harness({ secrets: ["SETUP_CODE"] });
    expect(await main(["setup"], h.ctx)).toBe(0);
    expect(calls(h, "workers secrets update")).toEqual([]);
    expect(h.out()).not.toMatch(CODE);
    expect(h.out()).toContain("bun run setup --email");
  });

  test("once claimed, no code and no question", async () => {
    const h = harness({ existingDb: true });
    const db = h.cloud.state.db as Database;
    db.run(
      "INSERT INTO users (id, email, actor, handle, created) VALUES ('u1', 'o@x.y', 'human:o', 'o', '2026-01-01')",
    );
    db.run("INSERT INTO instance (id, owner, claimed) VALUES (1, 'u1', '2026-01-01')");
    expect(await main(["setup"], h.ctx)).toBe(0);
    expect(calls(h, "workers secrets update")).toEqual([]);
    expect(h.asked).toEqual([]);
    expect(h.logs.at(-1)).toBe(
      "\nOpen https://docs.acme.dev and sign in (Cloudflare mails you a one-time PIN).",
    );
  });
});

describe("deploy: the version", () => {
  const pkg = (version: string, peers = { cf: "1.0.0-beta.9", wrangler: "4.0.0" }) =>
    JSON.stringify({ name: "@tempra/instance", version, peerDependencies: peers });

  test("each deploy is tagged with the installed version, unless a tag is given", async () => {
    const h = harness({
      config: { worker: "acme-docs", signin: "email" },
      readable: { "/pkg/package.json": pkg("0.3.0") },
    });
    expect(await main(["deploy"], h.ctx)).toBe(0);
    expect(h.runs.at(-1)).toEqual(["bunx", "cf", "deploy", "--tag", "v0.3.0"]);
    expect(await main(["deploy", "--tag", "mine"], h.ctx)).toBe(0);
    expect(h.runs.at(-1)).toEqual(["bunx", "cf", "deploy", "--tag", "mine"]);
    // From the repository there is no package version: no tag.
    const repo = harness({ config: { worker: "acme-docs", signin: "email" } });
    expect(await main(["deploy"], repo.ctx)).toBe(0);
    expect(repo.runs.at(-1)).toEqual(["bunx", "cf", "deploy"]);
  });

  test("the migrations are said in one line", () => {
    expect(migrationsSummary("[]")).toBe("up to date");
    expect(migrationsSummary('[{"name":"0001.sql"},{"name":"0002.sql"}]')).toBe(
      "applied 2 migrations",
    );
    expect(migrationsSummary("Migrations applied\n✅ 0042_x.sql\n")).toBe("✅ 0042_x.sql");
  });

  test("update installs the latest, pins cf and wrangler as it does, and deploys with its CLI", async () => {
    let version = "0.2.0";
    const h = harness({
      config: { worker: "acme-docs", signin: "email" },
      run: (cmd) => {
        if (cmd.join(" ") === "bun add @tempra/instance@latest") {
          version = "0.3.0";
          h.readable.set(
            "/pkg/package.json",
            pkg(version, { cf: "1.0.0-beta.10", wrangler: "4.1.0" }),
          );
        }
        return cmd[0] === "bun" || cmd[1] === "tempra" ? { code: 0, output: "" } : undefined;
      },
    });
    h.readable.set("/pkg/package.json", pkg(version));
    h.readable.set(
      join(h.dir, "package.json"),
      JSON.stringify({ dependencies: { cf: "1.0.0-beta.9", wrangler: "4.0.0" } }),
    );
    expect(await main(["update"], h.ctx)).toBe(0);
    expect(h.runs).toEqual([
      ["bun", "add", "@tempra/instance@latest"],
      ["bun", "add", "--exact", "cf@1.0.0-beta.10", "wrangler@4.1.0"],
      ["bunx", "tempra", "deploy"],
    ]);
    expect(h.out()).toContain("from 0.2.0");
    expect(h.out()).toContain("Commit package.json and bun.lock");
  });

  test("update with nothing new deploys nothing; a version can be named", async () => {
    const h = harness({
      config: { worker: "acme-docs", signin: "email" },
      readable: { "/pkg/package.json": pkg("0.3.0") },
      run: () => ({ code: 0, output: "" }),
    });
    h.readable.set(
      join(h.dir, "package.json"),
      JSON.stringify({ dependencies: { cf: "1.0.0-beta.9", wrangler: "4.0.0" } }),
    );
    expect(await main(["update", "0.3.0"], h.ctx)).toBe(0);
    expect(h.runs).toEqual([["bun", "add", "@tempra/instance@0.3.0"]]);
    expect(h.out()).toContain("already installed; nothing to deploy");
  });
});

describe("mail", () => {
  const withDomain = { worker: "acme-docs", domain: "docs.acme.dev", signin: "access" };

  test("on workers.dev it is refused before anything is read, and says what to do instead", async () => {
    const h = harness({ config: { worker: "acme-docs", signin: "access" } });
    expect(await main(["mail", "setup"], h.ctx)).toBe(1);
    expect(h.out()).toContain("is on workers.dev, so it cannot send mail");
    expect(h.out()).toContain("bun run setup --domain");
    expect(h.out()).toContain("send them the instance's address yourself");
    expect(h.cfCalls).toEqual([]);
  });

  test("a sending address on no zone of the account is refused, and nothing changes", async () => {
    const h = harness({ config: withDomain });
    expect(await main(["mail", "setup", "--from", "hi@elsewhere.org"], h.ctx)).toBe(1);
    expect(h.out()).toContain("elsewhere.org is not on a zone in this Cloudflare account");
    expect(changes(h)).toEqual([]);
    expect(h.runs).toEqual([]);
  });

  test("onboards the domain, adds its records, makes the Queue, saves mail and deploys", async () => {
    const h = harness({ config: withDomain, existingDb: true });
    expect(await main(["mail", "setup"], h.ctx)).toBe(0);
    expect(h.out()).toContain("onboard mail.docs.acme.dev for Cloudflare Email Sending");
    expect(changes(h)).toEqual([
      "onboard sending mail.docs.acme.dev",
      "fix dns mail.docs.acme.dev",
      "create queue acme-docs-mail",
      "create queue acme-docs-sweep",
      "create queue acme-docs-agent",
    ]);
    expect(h.cloud.events.at(-1)).toBe("deploy with mail noreply@mail.docs.acme.dev");
    expect(h.saved().mail).toEqual({ from: "noreply@mail.docs.acme.dev" });
    expect(h.saved().signin).toBe("access");
    expect(h.out()).toContain("Sign-in stays Cloudflare Access");
    expect(h.out()).toContain("Workers Free");
    // The zone is passed by id.
    expect(calls(h, "email-sending subdomains create")[0]).toContain("zone-acme.dev");
  });

  test("run again with everything in place: no onboarding, no records, only the deploy", async () => {
    const h = harness({
      config: { ...withDomain, mail: { from: "hi@acme.dev" } },
      sending: [{ name: "acme.dev", zone: "acme.dev", ready: true }],
      queues: ["acme-docs-sweep", "acme-docs-agent", "acme-docs-mail"],
    });
    expect(await main(["mail", "setup"], h.ctx)).toBe(0);
    expect(changes(h).filter((e) => !e.startsWith("create d1") && e !== "migrate")).toEqual([]);
    expect(h.cloud.events.at(-1)).toBe("deploy with mail hi@acme.dev");
  });

  test("--dry-run says what it would do and changes nothing", async () => {
    const h = harness({ config: withDomain });
    expect(await main(["mail", "setup", "--dry-run"], h.ctx)).toBe(0);
    expect(h.out()).toContain("Would:");
    expect(changes(h)).toEqual([]);
    expect(h.runs).toEqual([]);
    expect(h.saved().mail).toBeUndefined();
  });

  test("Cloudflare refusing to onboard or to add records: where to do it by hand", async () => {
    const onboard = harness({ config: withDomain, sendingCreateRefused: true });
    expect(await main(["mail", "setup"], onboard.ctx)).toBe(1);
    expect(onboard.out()).toContain("[2010] Email Sending is not available on this account");
    expect(onboard.out()).toContain("email-service/sending");
    expect(onboard.saved().mail).toBeUndefined();
    expect(onboard.runs).toEqual([]);

    const dns = harness({ config: withDomain, dnsFixRefused: true });
    expect(await main(["mail", "setup"], dns.ctx)).toBe(1);
    expect(dns.out()).toContain("multiple SPF records");
    expect(dns.out()).toContain("another MX, SPF, DKIM or DMARC record");
    expect(dns.saved().mail).toBeUndefined();
  });

  test("--signin email switches sign-in to mailed links with mail", async () => {
    const h = harness({ config: withDomain });
    expect(await main(["mail", "setup", "--signin", "email"], h.ctx)).toBe(0);
    expect(h.saved().signin).toBe("email");
    expect(h.out()).toContain("People sign in with a link mailed to them");
    expect(await main(["mail", "setup", "--signin", "pigeon"], h.ctx)).toBe(1);
  });

  test("mail off removes it and deploys, but not while sign-in needs it", async () => {
    const h = harness({ config: { ...withDomain, mail: { from: "hi@acme.dev" } } });
    expect(await main(["mail", "off"], h.ctx)).toBe(0);
    expect(h.saved().mail).toBeUndefined();
    expect(h.cloud.events.at(-1)).toBe("deploy");
    const email = harness({
      config: { ...withDomain, signin: "email", mail: { from: "hi@acme.dev" } },
    });
    expect(await main(["mail", "off"], email.ctx)).toBe(1);
    expect(email.out()).toContain("nobody could sign in");
    expect(email.saved().mail).toEqual({ from: "hi@acme.dev" });
  });
});

/** A Worker's live version as cf reports it: Tempra's bindings, for this database and bucket. */
const tempraVersion = (d1: string, bucket = "acme-docs-blobs") => ({
  id: "ver-old",
  annotations: { "workers/tag": "v0.3.0" },
  bindings: [
    { type: "durable_object_namespace", name: "LIBRARY", class_name: "Library" },
    { type: "d1", name: "DB", id: d1 },
    { type: "r2_bucket", name: "BLOBS", bucket_name: bucket },
  ],
});

/** Someone else's Worker that happens to have the instance's name. */
const strangerWorker = {
  name: "acme-docs",
  subdomain: { enabled: true, url: "https://acme-docs.acme.workers.dev" },
  version: {
    id: "ver-x",
    bindings: [
      { type: "kv_namespace", name: "OAUTH_KV", namespace_id: "kvx" },
      { type: "d1", name: "DB", id: "their-d1" },
    ],
  },
};

describe("setup: the instance's names must be its own", () => {
  test("a Worker of the name that is not Tempra's is a gap, and nothing is made", async () => {
    const h = harness({ workers: [strangerWorker] });
    expect(await main(["setup", "--email", "owner@example.com"], h.ctx)).toBe(1);
    const out = h.out();
    expect(out).toContain("Nothing was changed");
    expect(out).toContain(
      "The Worker acme-docs already exists and is not this instance's: it is not a Tempra instance: it binds no Library Durable Object",
    );
    expect(out).toContain("bun run setup --worker <another>");
    expect(changes(h)).toEqual([]);
    expect(h.runs).toEqual([]);
  });

  test("a database or bucket of the names that is not Tempra's is a gap; all are listed at once", async () => {
    const h = harness({
      foreignDb: true,
      bucketsExisting: ["acme-docs-blobs"],
      workers: [strangerWorker],
    });
    expect(await main(["setup", "--email", "owner@example.com"], h.ctx)).toBe(1);
    const out = h.out();
    expect(out).toContain("Fix these first");
    expect(out).toContain(
      "The D1 database acme-docs-accounts already exists and is not this instance's: it is not a Tempra database: it has tables Tempra does not make (orders, customers)",
    );
    expect(out).toContain(
      "The R2 bucket acme-docs-blobs already exists and is not this instance's: it does not hold Tempra's marker",
    );
    expect(out).toContain("The Worker acme-docs already exists");
    // Nothing was migrated, written, made or deployed.
    expect(changes(h)).toEqual([]);
    expect(calls(h, "d1 migrations")).toEqual([]);
    expect(h.runs).toEqual([]);
    expect(
      (h.cloud.state.db as Database).query("SELECT name FROM sqlite_master").all(),
    ).toHaveLength(2);
  });

  test("another Tempra's Worker, bound to another database, is not this instance's", async () => {
    const h = harness({
      existingDb: true,
      workers: [{ ...strangerWorker, version: tempraVersion("someone-elses-d1") }],
    });
    expect(await main(["setup", "--email", "owner@example.com"], h.ctx)).toBe(1);
    expect(h.out()).toContain(
      "it runs Tempra, but not with this instance's database acme-docs-accounts",
    );
    expect(h.runs).toEqual([]);
  });

  test("a Worker whose bindings cannot be read is a gap that says so", async () => {
    // A Worker with no version cf can show.
    const h = harness({ workers: [{ name: "acme-docs" }] });
    expect(await main(["setup", "--email", "owner@example.com"], h.ctx)).toBe(1);
    expect(h.out()).toContain(
      "The Worker acme-docs exists, and whether it is this instance's could not be checked: its bindings could not be read",
    );
    expect(h.runs).toEqual([]);
  });

  test("an instance set up before the marker passes, and its bucket is marked", async () => {
    const h = harness({
      existingDb: true,
      bucketsExisting: ["acme-docs-blobs"],
      queues: ["acme-docs-sweep", "acme-docs-agent"],
      workers: [
        {
          name: "acme-docs",
          subdomain: { enabled: false, url: "https://acme-docs.acme.workers.dev" },
          version: tempraVersion("old-d1"),
        },
      ],
    });
    expect(await main(["setup", "--email", "owner@example.com"], h.ctx)).toBe(0);
    expect(changes(h).filter((e) => /^create (d1|bucket)/.test(e))).toEqual([]);
    expect(changes(h)).toContain("mark bucket acme-docs-blobs");
    expect(h.cloud.state.objects).toEqual([".tempra/instance.json"]);
  });

  test("an empty database (a setup that stopped before migrating) is taken up", async () => {
    const h = harness();
    h.cloud.state.db = new Database(":memory:");
    h.cloud.state.dbId = "empty-d1";
    expect(await main(["setup", "--email", "owner@example.com"], h.ctx)).toBe(0);
    expect(calls(h, "d1 create")).toEqual([]);
    expect(h.owner()?.email).toBe("owner@example.com");
  });

  test("run twice, the second run passes the test it made the first time", async () => {
    const h = harness({ config: { worker: "acme-docs", signin: "email" } });
    expect(await main(["setup", "--email", "owner@example.com"], h.ctx)).toBe(0);
    const before = h.cloud.events.length;
    h.logs.length = 0;
    expect(await main(["setup"], h.ctx)).toBe(0);
    expect(h.cloud.events.slice(before)).toEqual(["deploy"]);
  });
});

describe("setup: the domain must be free", () => {
  test("another Worker's Custom Domain is a gap (read with an API token)", async () => {
    const h = harness({
      subdomain: "acme",
      domains: [{ hostname: "docs.acme.dev", service: "marketing-site" }],
    });
    expect(await main(["setup", "--email", "owner@example.com"], h.ctx)).toBe(1);
    expect(h.out()).toContain(
      'docs.acme.dev is already the Custom Domain of the Worker "marketing-site", and deploying acme-docs would take it over.',
    );
    expect(h.cfCalls).toContainEqual(["(api)", "GET", "/workers/domains?hostname=docs.acme.dev"]);
    expect(changes(h)).toEqual([]);
    expect(h.runs).toEqual([]);
  });

  test("the instance's own Custom Domain is no gap", async () => {
    const h = harness({
      subdomain: "acme",
      domains: [{ hostname: "docs.acme.dev", service: "acme-docs" }],
      dns: [{ name: "docs.acme.dev", type: "AAAA", content: "100::" }],
    });
    expect(await main(["setup", "--email", "owner@example.com"], h.ctx)).toBe(0);
  });

  test("DNS records on the hostname are a gap before the instance exists, not after", async () => {
    const dns: { name: string; type: string; content: string }[] = [
      { name: "docs.acme.dev", type: "A", content: "192.0.2.1" },
    ];
    const h = harness({ dns });
    expect(await main(["setup", "--email", "owner@example.com"], h.ctx)).toBe(1);
    expect(h.out()).toContain(
      "docs.acme.dev already has DNS records (A 192.0.2.1): another Worker or site serves it, and deploying acme-docs would replace them.",
    );
    expect(calls(h, "dns records list")[0]).toEqual([
      "dns",
      "records",
      "list",
      "-z",
      "zone-acme.dev",
      "--name",
      "docs.acme.dev",
    ]);
    expect(h.runs).toEqual([]);

    // Set up on a free hostname, the Worker's own record then is no gap.
    dns.length = 0;
    expect(await main(["setup", "--email", "owner@example.com"], h.ctx)).toBe(0);
    dns.push({ name: "docs.acme.dev", type: "AAAA", content: "100::" });
    h.logs.length = 0;
    expect(await main(["setup"], h.ctx)).toBe(0);
  });

  test("on workers.dev nothing of the domain is read", async () => {
    const h = harness({ config: { worker: "acme-docs", signin: "access" }, subdomain: "acme" });
    expect(await main(["setup", "--email", "owner@example.com"], h.ctx)).toBe(0);
    expect(calls(h, "dns")).toEqual([]);
  });
});

describe("status", () => {
  test("not deployed: says so and how, and changes nothing", async () => {
    const h = harness();
    expect(await main(["status"], h.ctx)).toBe(0);
    expect(h.out()).toContain("acme-docs: not deployed (`bun run setup`)");
    expect(h.out()).toMatch(/^D1 +acme-docs-accounts: missing$/m);
    expect(changes(h)).toEqual([]);
  });

  test("after setup: URL, versions, owner, resources, Access, mail and @tempra", async () => {
    const h = harness({
      readable: {
        "/pkg/package.json": JSON.stringify({ name: "@tempra/instance", version: "0.3.0" }),
      },
      kv: [{ id: "kv1", title: "acme-docs-oauth-kv" }],
      apps: [],
    });
    expect(await main(["setup", "--email", "owner@example.com"], h.ctx)).toBe(0);
    h.logs.length = 0;
    expect(await main(["status"], h.ctx)).toBe(0);
    const out = h.out();
    expect(out).toContain("https://docs.acme.dev");
    expect(out).toContain("running @tempra/instance 0.3.0");
    expect(out).toContain("Installed  @tempra/instance 0.3.0");
    expect(out).toContain("owner@example.com (@owner)");
    expect(out).toContain("acme-docs-sweep, acme-docs-agent");
    expect(out).toContain("acme-docs-oauth-kv");
    expect(out).toContain(
      "Cloudflare Access (acme.cloudflareaccess.com), docs.acme.dev/sign-in/access",
    );
    expect(out).toContain("Mail       off: `bun run mail setup` turns it on");
    expect(out).toContain("@tempra    off");
    expect(out).toContain("Feedback   off: set BRUTAL_URL and BRUTAL_INGEST_KEY");
  });
});

describe("logs", () => {
  test("live logs through wrangler tail, flags passed on", async () => {
    const h = harness();
    expect(await main(["logs", "--status", "error"], h.ctx)).toBe(0);
    expect(h.runs).toEqual([
      ["bunx", "wrangler", "tail", "acme-docs", "--format", "pretty", "--status", "error"],
    ]);
    expect(h.out()).toContain("bunx wrangler login");
  });
});

describe("destroy", () => {
  /** An instance set up, beside things that are not its own. */
  async function setUp(answers: (string | null)[] | null) {
    const h = harness({
      answers,
      kv: [
        { id: "kv1", title: "acme-docs-oauth-kv" },
        { id: "kv2", title: "other-oauth-kv" },
      ],
      queues: ["other-sweep"],
      bucketsExisting: ["other-blobs"],
      workers: [
        { name: "other", subdomain: { enabled: true, url: "https://other.acme.workers.dev" } },
      ],
    });
    expect(await main(["setup", "--email", "owner@example.com"], h.ctx)).toBe(0);
    // What a deploy and some use leave behind: the Worker consumes its Queues, the bucket has files.
    h.cloud.state.consumers.push(
      { consumer_id: "c1", queue_id: "q-acme-docs-sweep", script: "acme-docs" },
      { consumer_id: "c2", queue_id: "q-acme-docs-agent", script: "acme-docs" },
    );
    h.cloud.state.objects.push("blobs/a", "blobs/b");
    h.logs.length = 0;
    h.cloud.events.length = 0;
    return h;
  }

  test("lists exactly what it deletes, and deletes only when the Worker's name is typed", async () => {
    const h = await setUp(["acme-docs"]);
    expect(await main(["destroy"], h.ctx)).toBe(0);
    const out = h.out();
    for (const what of [
      "the Worker acme-docs",
      "the Access application for docs.acme.dev/sign-in/access",
      'the Access policy "acme-docs: sign-in"',
      "the Queue acme-docs-sweep",
      "the Queue acme-docs-agent",
      "the KV namespace acme-docs-oauth-kv",
      "the D1 database acme-docs-accounts",
      "the R2 bucket acme-docs-blobs",
    ]) {
      expect(out).toContain(what);
    }
    expect(out).toContain("It keeps: the Zero Trust organization");
    expect(h.asked.at(-1)?.q).toContain("Type the Worker's name, acme-docs");
    // Its Queue consumers, then the Worker; nothing that is not the instance's.
    expect(h.cloud.events.slice(0, 3)).toEqual([
      "delete consumer c1",
      "delete consumer c2",
      "delete worker acme-docs",
    ]);
    expect(h.cloud.state.objects).toEqual([]);
    expect(h.cloud.events).toContain("empty bucket acme-docs-blobs");
    expect(h.cloud.events).toContain("delete bucket acme-docs-blobs");
    expect(h.cloud.events.join(" ")).not.toMatch(/other|kv2/);
    expect(h.cloud.state.workers.map((w) => w.name)).toEqual(["other"]);
    expect(h.cloud.state.queues).toEqual(["other-sweep"]);
    expect(h.cloud.state.buckets).toEqual(["other-blobs"]);
    expect(h.cloud.state.kv.map((k) => k.id)).toEqual(["kv2"]);
    // Again: nothing is left.
    h.logs.length = 0;
    expect(await main(["destroy"], h.ctx)).toBe(0);
    expect(h.out()).toContain("Nothing of acme-docs is left in this account.");
  });

  test("a wrong name, no terminal, CI and --dry-run delete nothing", async () => {
    const wrong = await setUp(["acme"]);
    expect(await main(["destroy"], wrong.ctx)).toBe(1);
    expect(wrong.out()).toContain('Nothing was deleted: "acme" is not acme-docs.');
    expect(wrong.cloud.events).toEqual([]);

    const noTerminal = await setUp(null);
    expect(await main(["destroy"], noTerminal.ctx)).toBe(1);
    expect(noTerminal.out()).toContain("needs a terminal");
    expect(noTerminal.cloud.events).toEqual([]);

    const dry = await setUp(["acme-docs"]);
    expect(await main(["destroy", "--dry-run"], dry.ctx)).toBe(0);
    expect(dry.out()).toContain("This deletes, for good:");
    expect(dry.asked).toEqual([]);
    expect(dry.cloud.events).toEqual([]);

    const ci = await setUp(["acme-docs"]);
    ci.ctx.env.CI = "true";
    expect(await main(["destroy"], ci.ctx)).toBe(1);
    expect(ci.out()).toContain("Not in CI");
    expect(ci.cfCalls.filter((c) => c.includes("delete"))).toEqual([]);
  });

  test("--yes with the Worker's name stands in for the terminal, in CI too", async () => {
    const wrong = await setUp(null);
    wrong.ctx.env.CI = "true";
    expect(await main(["destroy", "--yes", "acme"], wrong.ctx)).toBe(1);
    expect(wrong.out()).toContain('Nothing was deleted: "acme" is not acme-docs.');
    expect(wrong.cloud.events).toEqual([]);

    const bare = await setUp(null);
    expect(await main(["destroy", "--yes"], bare.ctx)).toBe(1);
    expect(bare.cloud.events).toEqual([]);

    const h = await setUp(null);
    h.ctx.env.CI = "true";
    expect(await main(["destroy", "--yes", "acme-docs"], h.ctx)).toBe(0);
    expect(h.asked).toEqual([]);
    expect(h.out()).toContain("acme-docs is gone from Cloudflare.");
    h.logs.length = 0;
    expect(await main(["destroy", "--dry-run"], h.ctx)).toBe(0);
    expect(h.out()).toContain("Nothing of acme-docs is left in this account.");
  });
});

describe("destroy: only what is the instance's", () => {
  test("a Worker, database and bucket of the names that are not Tempra's are left, and said why", async () => {
    const h = harness({
      answers: null,
      foreignDb: true,
      bucketsExisting: ["acme-docs-blobs"],
      queues: ["acme-docs-sweep"],
      kv: [{ id: "kvx", title: "acme-docs-oauth-kv" }],
      workers: [strangerWorker],
    });
    expect(await main(["destroy", "--dry-run"], h.ctx)).toBe(0);
    const out = h.out();
    expect(out).toContain("Nothing of acme-docs to delete.");
    expect(out).toContain("Not deleted, because they are not this instance's:");
    for (const line of [
      "the Worker acme-docs: it is not a Tempra instance: it binds no Library Durable Object",
      "the D1 database acme-docs-accounts: it is not a Tempra database",
      "the R2 bucket acme-docs-blobs: it does not hold Tempra's marker",
      "the Queue acme-docs-sweep: found by its name only",
      "the KV namespace acme-docs-oauth-kv: found by its name only",
    ]) {
      expect(out).toContain(line);
    }

    h.logs.length = 0;
    expect(await main(["destroy", "--yes", "acme-docs"], h.ctx)).toBe(1);
    expect(h.out()).toContain("Nothing was deleted.");
    expect(h.cloud.events).toEqual([]);
    expect(h.cfCalls.filter((c) => c.includes("delete"))).toEqual([]);
  });

  test("a Queue another Worker consumes is left; the rest of the instance goes", async () => {
    const h = harness({ answers: null, kv: [{ id: "kv1", title: "acme-docs-oauth-kv" }] });
    expect(await main(["setup", "--email", "owner@example.com"], h.ctx)).toBe(0);
    h.cloud.state.consumers.push(
      { consumer_id: "c1", queue_id: "q-acme-docs-sweep", script: "acme-docs" },
      { consumer_id: "c2", queue_id: "q-acme-docs-agent", script: "billing" },
    );
    h.logs.length = 0;
    h.cloud.events.length = 0;
    expect(await main(["destroy", "--yes", "acme-docs"], h.ctx)).toBe(1);
    expect(h.out()).toContain("the Queue acme-docs-agent: the Worker billing consumes it");
    expect(h.out()).toContain("what is not this instance's was left");
    expect(h.cloud.events).toContain("delete worker acme-docs");
    expect(h.cloud.events).toContain("delete d1 new-d1");
    expect(h.cloud.events).toContain("delete bucket acme-docs-blobs");
    expect(h.cloud.events).toContain("delete queue q-acme-docs-sweep");
    expect(h.cloud.state.queues).toEqual(["acme-docs-agent"]);
  });

  test("an instance from before the marker: its bucket is known by the Worker's binding, and marked first", async () => {
    const h = harness({
      answers: null,
      existingDb: true,
      bucketsExisting: ["acme-docs-blobs"],
      workers: [
        {
          name: "acme-docs",
          subdomain: { enabled: true, url: "https://acme-docs.acme.workers.dev" },
          version: tempraVersion("old-d1"),
        },
      ],
    });
    expect(await main(["destroy", "--yes", "acme-docs"], h.ctx)).toBe(0);
    expect(h.cloud.events[0]).toBe("mark bucket acme-docs-blobs");
    expect(h.cloud.events).toContain("delete worker acme-docs");
    expect(h.cloud.events).toContain("delete d1 old-d1");
    expect(h.cloud.events).toContain("delete bucket acme-docs-blobs");
    expect(h.out()).toContain("acme-docs is gone from Cloudflare.");
  });
});

describe("secrets", () => {
  test("set takes the value from the environment and never repeats it on failure", async () => {
    const h = harness({ env: { ANTHROPIC_API_KEY: "sk-secret-value" } });
    expect(await main(["secrets", "set", "ANTHROPIC_API_KEY"], h.ctx)).toBe(0);
    const set = calls(h, "workers secrets update")[0] ?? [];
    expect(set.slice(0, 9)).toEqual([
      "workers",
      "secrets",
      "update",
      "ANTHROPIC_API_KEY",
      "--worker",
      "acme-docs",
      "--type",
      "secret_text",
      "--text",
    ]);
    // The value reaches cf in a file only this user reads, gone once cf is done; never in argv.
    const file = (set[9] ?? "").slice(1);
    expect(set[9]).toStartWith("@");
    expect(set.join(" ")).not.toContain("sk-secret-value");
    expect(h.cloud.state.secretValues.ANTHROPIC_API_KEY).toBe("sk-secret-value");
    if (process.platform !== "win32")
      expect(h.cloud.state.secretModes.ANTHROPIC_API_KEY).toBe(0o600);
    expect(existsSync(file)).toBe(false);
    expect(h.out()).not.toContain("sk-secret-value");

    const failing = harness({ env: { ANTHROPIC_API_KEY: "sk-secret-value" } });
    failing.ctx.cf = async () => {
      throw new Error(
        "cf workers secrets update ANTHROPIC_API_KEY --text sk-secret-value exited 1",
      );
    };
    expect(await main(["secrets", "set", "ANTHROPIC_API_KEY"], failing.ctx)).toBe(1);
    expect(failing.out()).toContain("Could not set ANTHROPIC_API_KEY");
    expect(failing.out()).not.toContain("sk-secret-value");
  });

  test("set refuses a missing name, an unknown name, SETUP_CODE and an empty value", async () => {
    for (const argv of [
      ["secrets", "set"],
      ["secrets", "set", "ANTHROPIC_KEY"],
      ["secrets", "set", "SETUP_CODE"],
      ["secrets", "set", "ANTHROPIC_API_KEY"],
    ]) {
      const h = harness();
      expect(await main(argv, h.ctx)).toBe(1);
      expect(calls(h, "workers secrets update")).toEqual([]);
    }
  });

  test("agent feedback's two settings are known, and neither is printed", async () => {
    for (const [name, value] of [
      ["BRUTAL_URL", "https://brutal.acme.dev"],
      ["BRUTAL_INGEST_KEY", "brt-secret-value"],
    ] as const) {
      const h = harness({ env: { [name]: value } });
      expect(await main(["secrets", "set", name], h.ctx)).toBe(0);
      expect(h.cloud.state.secretValues[name]).toBe(value);
      expect(h.out()).not.toContain(value);
    }
  });

  test("list names the Worker's secrets", async () => {
    const h = harness({ secrets: ["SETUP_CODE"] });
    expect(await main(["secrets"], h.ctx)).toBe(0);
    expect(h.out()).toBe("SETUP_CODE");
  });

  test("setup-code is refused in CI", async () => {
    const h = harness({ env: { CI: "true" } });
    expect(await main(["secrets", "setup-code"], h.ctx)).toBe(1);
    expect(calls(h, "workers secrets update")).toEqual([]);
    expect(h.out()).not.toMatch(CODE);
  });

  test("setup-code sets and prints a new code before the claim, and refuses after", async () => {
    const h = harness({ existingDb: true });
    expect(await main(["secrets", "setup-code"], h.ctx)).toBe(0);
    expect(h.out()).toMatch(CODE);
    expect(calls(h, "workers secrets update")).toHaveLength(1);

    const owned = harness({ existingDb: true });
    const db = owned.cloud.state.db as Database;
    db.run(
      "INSERT INTO users (id, email, actor, handle, created) VALUES ('u1', 'o@x.y', 'human:o', 'o', '2026-01-01')",
    );
    db.run("INSERT INTO instance (id, owner, claimed) VALUES (1, 'u1', '2026-01-01')");
    expect(await main(["secrets", "setup-code"], owned.ctx)).toBe(1);
    expect(calls(owned, "workers secrets update")).toEqual([]);
  });
});

describe("access setup", () => {
  test("--dry-run writes nothing, to Cloudflare or the settings", async () => {
    const h = harness();
    const before = readFileSync(join(h.dir, "tempra.config.json"), "utf-8");
    expect(await main(["access", "setup", "--dry-run"], h.ctx)).toBe(0);
    expect(changes(h)).toEqual([]);
    expect(readFileSync(join(h.dir, "tempra.config.json"), "utf-8")).toBe(before);
    expect(h.out()).toContain("Would:");
  });

  test("on workers.dev it finds the host from the application already made, or takes --host", async () => {
    const app = { id: "a1", aud: "audold", domain: "acme-docs.acme.workers.dev/sign-in/access" };
    const h = harness({
      apps: [app],
      config: {
        worker: "acme-docs",
        signin: "access",
        access: { team: "acme.cloudflareaccess.com", aud: "audold" },
      },
    });
    const code = await main(["access", "setup"], h.ctx);
    expect(h.out()).toContain("acme-docs.acme.workers.dev/sign-in/access");
    expect(code).toBe(0);

    const unknown = harness({ config: { worker: "acme-docs", signin: "access" } });
    expect(await main(["access", "setup"], unknown.ctx)).toBe(1);
    expect(unknown.out()).toContain("--host");
    expect(
      await main(["access", "setup", "--host", "acme-docs.acme.workers.dev"], unknown.ctx),
    ).toBe(0);
    expect(unknown.cloud.events).toContain("create app acme-docs.acme.workers.dev/sign-in/access");
  });
});

describe("ci", () => {
  test("the token page asks for what deploy needs, on one account, and nothing for Access", () => {
    const url = new URL(tokenUrl("Tempra deploy (acme-docs)", "acc1"));
    expect(`${url.origin}${url.pathname}`).toBe("https://dash.cloudflare.com/profile/api-tokens");
    expect(url.searchParams.get("accountId")).toBe("acc1");
    // No domain: no zone, and no zone permission.
    expect(url.searchParams.has("zoneId")).toBe(false);
    expect(url.searchParams.get("name")).toBe("Tempra deploy (acme-docs)");
    const keys = JSON.parse(url.searchParams.get("permissionGroupKeys") ?? "[]") as {
      key: string;
      type: string;
    }[];
    expect(keys).toEqual([
      { key: "workers_scripts", type: "edit" },
      { key: "workers_kv_storage", type: "edit" },
      { key: "workers_r2", type: "edit" },
      { key: "d1", type: "edit" },
      { key: "queues", type: "edit" },
    ]);
    expect(keys.some((k) => /access|user|membership|account_settings/.test(k.key))).toBe(false);
    expect(deployPermissions(true).map((p) => p.key)).toContain("workers_routes");
    expect(deployPermissions(false).map((p) => p.key)).not.toContain("workers_routes");

    // A domain: Workers Routes on its zone only.
    const zoned = new URL(tokenUrl("t", "acc1", { id: "zone-acme.dev" }));
    expect(zoned.searchParams.get("zoneId")).toBe("zone-acme.dev");
    expect(zoned.searchParams.get("permissionGroupKeys")).toContain("workers_routes");
    // A domain whose zone was not found: the permission, and the owner picks the zone.
    const unzoned = new URL(tokenUrl("t", "acc1", null));
    expect(unzoned.searchParams.has("zoneId")).toBe(false);
    expect(unzoned.searchParams.get("permissionGroupKeys")).toContain("workers_routes");
    for (const u of [url, zoned, unzoned]) {
      expect(u.searchParams.get("accountId")).not.toBe("*");
      expect(u.searchParams.get("zoneId")).not.toBe("all");
    }
  });

  test("the page opened is for the instance's account and zone; one account must be chosen", async () => {
    const h = harness({ answers: ["cf-token-secret"] });
    expect(await main(["ci"], h.ctx)).toBe(0);
    const opened = new URL(h.opened[0] ?? "");
    expect(opened.searchParams.get("accountId")).toBe("acc1");
    expect(opened.searchParams.get("zoneId")).toBe("zone-acme.dev");

    const devOnly = harness({
      answers: ["cf-token-secret"],
      config: { worker: "acme-docs", signin: "access" },
    });
    expect(await main(["ci"], devOnly.ctx)).toBe(0);
    const plain = new URL(devOnly.opened[0] ?? "");
    expect(plain.searchParams.has("zoneId")).toBe(false);
    expect(plain.searchParams.get("permissionGroupKeys")).not.toContain("workers_routes");

    const several = harness({
      answers: ["cf-token-secret"],
      whoami: {
        accounts: [
          { id: "acc1", name: "Acme" },
          { id: "acc2", name: "Side project" },
        ],
      },
    });
    expect(await main(["ci"], several.ctx)).toBe(1);
    expect(several.out()).toContain("export CLOUDFLARE_ACCOUNT_ID=acc2");
    expect(several.opened).toEqual([]);
    expect(several.asked).toEqual([]);
  });

  test("reads the token hidden, stores it with gh and the account in the settings, and never shows it", async () => {
    const h = harness({ answers: ["  cf-token-secret  "] });
    expect(await main(["ci"], h.ctx)).toBe(0);
    expect(h.asked).toEqual([{ q: "Paste the token (hidden):", secret: true }]);
    expect(h.opened).toHaveLength(1);
    expect(h.opened[0]).toContain("workers_routes"); // a domain: Workers Routes on the zone
    expect(h.execs.filter((e) => e.cmd[1] === "secret")).toEqual([
      { cmd: ["gh", "secret", "set", "CLOUDFLARE_API_TOKEN"], input: "cf-token-secret" },
    ]);
    expect(h.out()).not.toContain("cf-token-secret");
    expect(h.out()).toContain("Stored CLOUDFLARE_API_TOKEN in acme/docs");
    expect(savedConfig(h).account).toBe("acc1");
    expect(h.out()).toContain("Commit and push tempra.config.json");
    // The token never goes on a command line.
    expect(h.execs.flatMap((e) => e.cmd).join(" ")).not.toContain("cf-token-secret");
  });

  test("without gh or a GitHub remote it says how, and still never shows the token", async () => {
    for (const gh of [{ installed: false }, { remote: null }, { signedIn: false }]) {
      const h = harness({ answers: ["cf-token-secret"], gh });
      expect(await main(["ci"], h.ctx)).toBe(0);
      expect(h.execs.filter((e) => e.cmd[1] === "secret")).toEqual([]);
      expect(h.out()).toContain("CLOUDFLARE_API_TOKEN: the token you just made");
      expect(h.out()).not.toContain("CLOUDFLARE_ACCOUNT_ID");
      expect(savedConfig(h).account).toBe("acc1");
      expect(h.out()).not.toContain("cf-token-secret");
    }
  });

  test("a gh failure is reported without the token", async () => {
    const h = harness({ answers: ["cf-token-secret"], gh: { fail: true } });
    expect(await main(["ci"], h.ctx)).toBe(1);
    expect(h.out()).toContain("gh could not set CLOUDFLARE_API_TOKEN");
    expect(h.out()).not.toContain("cf-token-secret");
  });

  test("no token, no terminal: it says where to put one", async () => {
    const h = harness({ answers: null });
    expect(await main(["ci"], h.ctx)).toBe(1);
    expect(h.out()).toContain("No token given");
  });
});

describe("dev", () => {
  test("writes .dev.vars once, migrates the local database, runs cf dev in local mode", async () => {
    const h = harness({ config: null });
    expect(await main(["dev"], h.ctx)).toBe(0);
    const vars = h.files.get(join(h.dir, ".dev.vars")) ?? "";
    expect(vars).toContain("DEV_SIGNIN=1");
    expect(vars).toMatch(/SETUP_CODE=[0-9a-z-]{19}/);
    expect(h.cfCalls).toEqual([
      ["d1", "migrations", "apply", LOCAL_D1_ID, "--dir", "/pkg/migrations"],
    ]);
    expect(h.runs).toEqual([["bunx", "cf", "dev", "--mode", "local"]]);
    await main(["dev"], h.ctx);
    expect(h.files.get(join(h.dir, ".dev.vars"))).toBe(vars);
  });
});

describe("helpers", () => {
  test("a setup code is 16 base32 characters in four groups, with no i, l, o or u", () => {
    for (let i = 0; i < 50; i++) {
      const code = newSetupCode();
      expect(code).toMatch(/^[0-9a-hjkmnp-tv-z]{4}(-[0-9a-hjkmnp-tv-z]{4}){3}$/);
    }
    expect(newSetupCode(() => new Uint8Array(16))).toBe("0000-0000-0000-0000");
  });

  test("the account's subdomain is read from a Worker's workers.dev URL", () => {
    expect(subdomainFromUrl("https://blog.acme-co.workers.dev")).toBe("acme-co");
    expect(subdomainFromUrl("https://blog.acme-co.workers.dev/")).toBe("acme-co");
    expect(subdomainFromUrl("https://docs.acme.dev")).toBeNull();
    expect(subdomainFromUrl(undefined)).toBeNull();
  });

  test("the instance URL is its domain's, else the workers.dev one cf printed", () => {
    const d = resolveDeployment({ worker: "acme-docs" });
    expect(instanceUrl(d, "Deployed\n  https://acme-docs.acme.workers.dev\n")).toBe(
      "https://acme-docs.acme.workers.dev",
    );
    expect(instanceUrl(d, "no url")).toBeNull();
    expect(instanceUrl(resolveDeployment({ worker: "x", domain: "d.example" }), "")).toBe(
      "https://d.example",
    );
  });
});
