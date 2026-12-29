/**
 * The `tempra` CLI's day-two commands (tempra-dev `service/instances.md`, Release): `status`
 * (reads only), `logs`, `update` and `destroy`. Like the rest, they reach Cloudflare through cf
 * (`Ctx.cf`) and the machine through `Ctx`, so tests run them on stand-ins.
 */
import type { Deployment } from "../../worker/config.ts";
import { cfApi, SIGN_IN_PATH } from "../../worker/scripts/access-app.ts";
import { buckets, cfReason, d1Id, kvTitle } from "../../worker/scripts/cf-run.ts";
import { instanceOwner } from "../../worker/src/claim-owner.ts";
import {
  CliError,
  type Ctx,
  cfSql,
  deployment,
  firstLine,
  inCi,
  installedVersion,
  packageJson,
  secretNames,
  takeFlags,
} from "./commands.ts";
import { markBucket, notOurs, type Ownership, ownership, workerInfo } from "./ownership.ts";

// ------------------------------------------------------------------ what exists

/** The instance's Queues that exist, by name, with their ids. */
async function queuesFound(ctx: Ctx, d: Deployment): Promise<{ name: string; id: string }[]> {
  const wanted = [d.queue, d.agentQueue, d.mailQueue];
  const list = JSON.parse(await ctx.cf(["queues", "list"])) as {
    queue_name: string;
    queue_id?: string;
  }[];
  return list
    .filter((q) => wanted.includes(q.queue_name))
    .map((q) => ({ name: q.queue_name, id: q.queue_id ?? "" }));
}

/** The instance's OAuth KV namespace: the id the settings name, else the one titled for it. */
async function kvFound(ctx: Ctx, d: Deployment): Promise<{ id: string; title: string } | null> {
  const title = kvTitle(d.name);
  for (let page = 1; page < 50; page++) {
    const batch = JSON.parse(
      await ctx.cf(["kv", "namespaces", "list", "--per-page", "100", "--page", String(page)]),
    ) as { id: string; title: string }[];
    const hit = batch.find((n) => (d.kv ? n.id === d.kv : n.title === title));
    if (hit) return hit;
    if (batch.length < 100) return null;
  }
  return null;
}

/** The instance's Access application: by the audience tag in its settings, else by its path. */
async function accessAppFound(
  ctx: Ctx,
  d: Deployment,
  host: string | null,
): Promise<{ id: string; domain: string; aud?: string } | null> {
  const apps = (await cfApi(ctx.cf)("GET", "/access/apps")) as {
    id: string;
    domain?: string;
    aud?: string;
  }[];
  const hit =
    (d.access?.aud && apps.find((a) => a.aud === d.access?.aud)) ||
    (host && apps.find((a) => a.domain === `${host}${SIGN_IN_PATH}`));
  return hit ? { id: hit.id, domain: hit.domain ?? "", ...(hit.aud && { aud: hit.aud }) } : null;
}

/** The Access policy setup made for the instance (access-app.ts names it). */
async function accessPolicyFound(ctx: Ctx, d: Deployment): Promise<{ id: string } | null> {
  const policies = (await cfApi(ctx.cf)("GET", "/access/policies")) as {
    id: string;
    name: string;
  }[];
  return policies.find((p) => p.name === `${d.name}: sign-in`) ?? null;
}

/** The version a deployment runs, from the tag `tempra deploy` gives each version. */
async function deployedVersion(ctx: Ctx, worker: string): Promise<string | null> {
  try {
    const deployments = JSON.parse(
      await ctx.cf(["workers", "deployments", "list", "--worker", worker]),
    ) as { deployments?: { versions?: { version_id: string }[] }[] };
    const live = deployments.deployments?.[0]?.versions?.[0]?.version_id;
    const versions = JSON.parse(
      await ctx.cf(["workers", "versions", "list", "--worker-id", worker, "--per-page", "20"]),
    ) as { id: string; annotations?: Record<string, string> }[];
    // A secret's change makes a version with no tag: the code is the newest tagged one's.
    const from = Math.max(
      0,
      versions.findIndex((v) => v.id === live),
    );
    for (const v of versions.slice(from)) {
      const tag = v.annotations?.["workers/tag"];
      if (tag?.startsWith("v")) return tag.slice(1);
    }
    return null;
  } catch {
    return null;
  }
}

/** Runs a lookup; what it cannot read is said, not thrown. */
async function read<T>(f: () => Promise<T>): Promise<T | Error> {
  try {
    return await f();
  } catch (e) {
    return e instanceof Error ? e : new Error(String(e));
  }
}

// ------------------------------------------------------------------ status

/**
 * What exists of the instance and how it stands: its URL, the version deployed and installed, the
 * owner, its resources, and whether Access, mail and @tempra are on. Reads only.
 */
export async function status(ctx: Ctx, _args: string[]): Promise<void> {
  const d = deployment(ctx);
  const lines: [string, string][] = [];
  const say = (k: string, v: string) => lines.push([k, v]);
  const why = (e: Error) => `could not be read (${cfReason(e)})`;

  const worker = await workerInfo(ctx, d.name);
  const url = d.host
    ? `https://${d.host}`
    : worker?.subdomain?.enabled !== false
      ? (worker?.subdomain?.url?.replace(/\/$/, "") ?? null)
      : null;
  say("URL", url ?? (worker ? "none: the Worker has no route" : "none yet: not deployed"));

  const installed = installedVersion(ctx);
  const live = worker ? await deployedVersion(ctx, d.name) : null;
  if (worker) {
    const when = worker.deployed_on ? `, deployed ${worker.deployed_on.slice(0, 10)}` : "";
    say(
      "Worker",
      `${d.name}${when}, running ${live ? `@tempra/instance ${live}` : "a version deployed without a tag"}`,
    );
  } else {
    say("Worker", `${d.name}: not deployed (\`bun run setup\`)`);
  }
  say("Installed", installed ? `@tempra/instance ${installed}` : "unknown");

  // The database and its owner.
  const dbId = await read(() => d1Id(d.d1.name, ctx.cf));
  if (dbId instanceof Error) say("D1", `${d.d1.name} ${why(dbId)}`);
  else if (!dbId) say("D1", `${d.d1.name}: missing`);
  else {
    say("D1", d.d1.name);
    const owner = await read(async () => {
      const sql = cfSql(cfApi(ctx.cf), dbId);
      const id = await instanceOwner(sql);
      if (!id) return null;
      const rows = await sql.all<{ email: string; handle: string }>(
        "SELECT email, handle FROM users WHERE id = ?1",
        [id],
      );
      return rows[0] ?? null;
    });
    say(
      "Owner",
      owner instanceof Error
        ? why(owner)
        : owner
          ? `${owner.email} (@${owner.handle})`
          : "none yet: `bun run setup --email you@example.com`",
    );
  }

  const bucket = await read(async () => (await buckets(ctx.cf)).includes(d.r2));
  say(
    "R2",
    bucket instanceof Error ? `${d.r2} ${why(bucket)}` : `${d.r2}${bucket ? "" : ": missing"}`,
  );

  const queues = await read(() => queuesFound(ctx, d));
  if (queues instanceof Error) say("Queues", why(queues));
  else {
    const have = queues.map((q) => q.name);
    const need = [d.queue, d.agentQueue, ...(d.mailFrom ? [d.mailQueue] : [])];
    const missing = need.filter((q) => !have.includes(q));
    say(
      "Queues",
      `${need.filter((q) => have.includes(q)).join(", ") || "none"}${missing.length ? `; missing ${missing.join(", ")}` : ""}`,
    );
  }

  const kv = await read(() => kvFound(ctx, d));
  say("KV", kv instanceof Error ? why(kv) : kv ? kv.title : "none yet (the first deploy makes it)");

  // Sign-in.
  if (d.signin === "access") {
    const host = d.host ?? (url ? new URL(url).host : null);
    const app = await read(() => accessAppFound(ctx, d, host));
    say(
      "Sign-in",
      app instanceof Error
        ? `Cloudflare Access; the application ${why(app)}`
        : app && d.access && (!app.aud || app.aud === d.access.aud)
          ? `Cloudflare Access (${d.access.team}), ${app.domain}`
          : app
            ? "Cloudflare Access: the application exists but the Worker was not deployed with it; run `bun run setup`"
            : "Cloudflare Access: not set up; run `bun run setup`",
    );
  } else {
    say(
      "Sign-in",
      d.mailFrom
        ? "links mailed by the instance"
        : "email links, but mail is off: nobody can sign in. Run `bun run mail setup`",
    );
  }
  say(
    "Mail",
    d.mailFrom
      ? `on, from ${d.mailFrom}`
      : `off${d.host ? ": `bun run mail setup` turns it on" : " (workers.dev has no domain to send from)"}`,
  );
  if (worker) {
    const secrets = await secretNames(ctx, d.name);
    say(
      "@tempra",
      secrets?.includes("ANTHROPIC_API_KEY")
        ? "on (ANTHROPIC_API_KEY is set)"
        : "off: `bun run secrets set ANTHROPIC_API_KEY` turns it on",
    );
    const missing = ["BRUTAL_URL", "BRUTAL_INGEST_KEY"].filter((n) => !secrets?.includes(n));
    say(
      "Feedback",
      missing.length === 0
        ? "on: agents' reports about Tempra's tools go to your Brutal"
        : `off: set ${missing.join(" and ")} with \`bun run secrets set\` to turn it on`,
    );
  }
  const width = Math.max(...lines.map(([k]) => k.length));
  ctx.log(lines.map(([k, v]) => `${k.padEnd(width)}  ${v}`).join("\n"));
  if (installed && live && live !== installed) {
    ctx.log(`\nInstalled ${installed} is not what runs (${live}): \`bun run deploy\`.`);
  }
}

// ------------------------------------------------------------------ logs

/**
 * The Worker's live logs. cf has no live tail (it reads stored Workers Logs only), so this is
 * `wrangler tail`, which signs in on its own: with CLOUDFLARE_API_TOKEN set, or after
 * `bunx wrangler login` once. Arguments pass through (`--status error`, `--search`, `--format json`).
 */
export async function logs(ctx: Ctx, args: string[]): Promise<number> {
  const d = deployment(ctx);
  if (!ctx.env.CLOUDFLARE_API_TOKEN) {
    ctx.log(
      "Live logs come through wrangler, which has its own Cloudflare login: if it asks, run `bunx wrangler login` once. Ctrl-C stops.",
    );
  }
  const format = args.some((a) => a === "--format" || a.startsWith("--format="))
    ? []
    : ["--format", "pretty"];
  return (await ctx.run(["bunx", "wrangler", "tail", d.name, ...format, ...args])).code;
}

// ------------------------------------------------------------------ update

/**
 * Moves the folder to the latest @tempra/instance (or the version given), with cf and wrangler at
 * the versions it pins, then deploys with the new package's own CLI, so its migrations and Worker
 * go out together. Already there: says so and deploys nothing.
 */
export async function update(ctx: Ctx, args: string[]): Promise<number> {
  const [wanted, ...rest] = args[0] && !args[0].startsWith("--") ? args : ["latest", ...args];
  deployment(ctx);
  const before = installedVersion(ctx);
  ctx.log(`Updating @tempra/instance${before ? ` from ${before}` : ""} to ${wanted}`);
  const added = await ctx.run(["bun", "add", `@tempra/instance@${wanted}`]);
  if (added.code !== 0) throw new CliError(`bun add @tempra/instance@${wanted} failed.`);
  const after = installedVersion(ctx);
  // The cf and wrangler the new version is built for, pinned in the folder as it pins them.
  const peers = packageJson(ctx, ctx.pkgDir)?.peerDependencies ?? {};
  const own = packageJson(ctx, ctx.dir)?.dependencies ?? {};
  const pins = ["cf", "wrangler"]
    .filter((name) => peers[name] && own[name] !== peers[name])
    .map((name) => `${name}@${peers[name]}`);
  if (pins.length) {
    const pinned = await ctx.run(["bun", "add", "--exact", ...pins]);
    if (pinned.code !== 0) throw new CliError(`bun add --exact ${pins.join(" ")} failed.`);
  }
  if (before && after === before && !pins.length && !rest.includes("--deploy")) {
    ctx.log(`@tempra/instance ${after} is already installed; nothing to deploy.`);
    return 0;
  }
  ctx.log(`Installed @tempra/instance ${after ?? wanted}; deploying it`);
  const code = (
    await ctx.run(["bunx", "tempra", "deploy", ...rest.filter((a) => a !== "--deploy")])
  ).code;
  if (code === 0)
    ctx.log("Commit package.json and bun.lock, so deploys from CI run this version too.");
  return code;
}

// ------------------------------------------------------------------ destroy

/** One thing `destroy` deletes: what it is, and how. */
interface Doomed {
  what: string;
  remove: () => Promise<void>;
}

/**
 * Deletes the instance from Cloudflare: its Worker (and with it the libraries' Durable Objects),
 * its Access application and policy, Queues, KV namespace, D1 database and R2 bucket, each found
 * by the name the instance gives it, nothing else. What has the instance's name but is not its own
 * (ownership.ts: a Worker, database or bucket that fails the test setup applies, a Queue another
 * Worker consumes) is left, and said with why. It first prints exactly what it will delete, then
 * asks for the Worker's name typed back; in CI or without a terminal only with `--yes <name>`.
 * `--dry-run` only prints. Safe to run again: it finds what is left.
 */
export async function destroy(ctx: Ctx, args: string[]): Promise<void> {
  const { flags, rest } = takeFlags(args, ["yes"]);
  const dryRun = rest.includes("--dry-run");
  // `--yes <worker>` is the name typed ahead: for a script that made the instance it deletes.
  const named = flags.yes;
  if (inCi(ctx.env) && !dryRun && named === undefined) {
    throw new CliError(
      "Not in CI: destroy deletes an instance for good, so it only runs on a terminal (or with --yes <the Worker's name>).",
    );
  }
  const d = deployment(ctx);
  ctx.log(`Looking for what ${d.name} has in this Cloudflare account`);
  const doomed: Doomed[] = [];
  const kept: string[] = [];
  const unread: string[] = [];
  const note = (what: string, e: unknown) => unread.push(`${what}: ${cfReason(e)}`);
  const keep = (x: Ownership) => kept.push(`${x.what}: ${x.why}`);
  const cf = (args: string[]) => ctx.cf(args);

  const found = await ownership(ctx, d);
  const foreign = notOurs(found);
  for (const x of foreign) keep(x);
  const { worker, d1, r2 } = found;
  // A Worker of this name that is not the instance's: nothing found by a name alone is taken to
  // be the instance's either (the KV namespace cf names after any Worker's OAUTH_KV binding).
  const strangerWorker = worker.exists && worker.ours !== true;

  if (worker.exists && worker.ours === true) {
    doomed.push({
      what: `the Worker ${d.name}, with every library's pages, history and comments (its Durable Objects)`,
      remove: async () => {
        // Cloudflare refuses to delete a Worker that still consumes a Queue.
        await removeConsumers(ctx, d.name);
        await cf(["workers", "delete", d.name, "--force"]);
      },
    });
  }
  const host = d.host ?? subdomainHost(worker.url);
  try {
    const app = await accessAppFound(ctx, d, host);
    if (app) {
      doomed.push({
        what: `the Access application for ${app.domain || d.name}`,
        remove: async () => {
          await cf(["zero-trust", "access", "applications", "delete", app.id, "--force"]);
        },
      });
    }
    const policy = await accessPolicyFound(ctx, d);
    if (policy) {
      doomed.push({
        what: `the Access policy "${d.name}: sign-in"`,
        remove: async () => {
          await cf(["zero-trust", "access", "policies", "delete", policy.id, "--force"]);
        },
      });
    }
  } catch (e) {
    // No Zero Trust organization, or no permission to read it: nothing of Access is deleted.
    if (d.access) note("Access", e);
  }
  try {
    for (const q of await queuesFound(ctx, d)) {
      if (strangerWorker) {
        kept.push(
          `the Queue ${q.name}: found by its name only, beside a Worker ${d.name} that is not this instance's`,
        );
        continue;
      }
      const others = await consumersOtherThan(ctx, q.id, d.name);
      if (others.length) {
        kept.push(`the Queue ${q.name}: the Worker ${others.join(", ")} consumes it`);
        continue;
      }
      doomed.push({
        what: `the Queue ${q.name}`,
        remove: async () => {
          await cf(["queues", "delete", q.id, "--force"]);
        },
      });
    }
  } catch (e) {
    note("Queues", e);
  }
  try {
    const kv = await kvFound(ctx, d);
    if (kv && strangerWorker && !d.kv) {
      kept.push(
        `the KV namespace ${kv.title}: found by its name only, beside a Worker ${d.name} that is not this instance's`,
      );
    } else if (kv) {
      doomed.push({
        what: `the KV namespace ${kv.title} (OAuth's clients and grants)`,
        remove: async () => {
          await cf(["kv", "namespaces", "delete", kv.id, "--force"]);
        },
      });
    }
  } catch (e) {
    note("KV", e);
  }
  if (d1.exists && d1.ours === true && d1.id) {
    const id = d1.id;
    doomed.push({
      what: `the D1 database ${d.d1.name} (accounts, invitations, tokens)`,
      remove: async () => {
        await cf(["d1", "delete", id, "--force"]);
      },
    });
  }
  if (!r2) {
    try {
      await buckets(ctx.cf);
    } catch (e) {
      note("R2", e);
    }
  } else if (r2.exists && r2.ours === true) {
    doomed.push({
      what: `the R2 bucket ${d.r2}, emptied first (attachments and exports)`,
      remove: () => emptyAndDeleteBucket(ctx, d.r2),
    });
  }

  if (unread.length) {
    ctx.log(`Could not look at:\n${unread.map((u) => `  - ${u}`).join("\n")}`);
  }
  const keptNote = kept.length
    ? `\nNot deleted, because ${kept.length === 1 ? "it is" : "they are"} not this instance's:\n${kept.map((k) => `  - ${k}`).join("\n")}\nIf the Worker's name is wrong in tempra.config.json, correct it; if ${kept.length === 1 ? "this is" : "these are"} the instance's after all, delete ${kept.length === 1 ? "it" : "them"} in the dashboard.`
    : "";
  if (!doomed.length) {
    ctx.log(
      kept.length
        ? `Nothing of ${d.name} to delete.${keptNote}`
        : `Nothing of ${d.name} is left in this account.`,
    );
    if (kept.length && !dryRun) throw new CliError(`Nothing was deleted.`);
    return;
  }
  ctx.log(
    `\nThis deletes, for good:\n${doomed.map((x) => `  - ${x.what}`).join("\n")}\n\nIt keeps: the Zero Trust organization and its one-time PIN login, any sending domain and its DNS records, the zone, and this folder.${keptNote}`,
  );
  if (dryRun) return;
  const typed = named ?? ctx.ask(`\nType the Worker's name, ${d.name}, to delete all of this:`);
  if (typed === null) {
    throw new CliError(
      "Nothing was deleted: destroy asks for the Worker's name, so it needs a terminal (or --yes <the Worker's name>).",
    );
  }
  if (typed.trim() !== d.name) {
    throw new CliError(`Nothing was deleted: "${typed.trim()}" is not ${d.name}.`);
  }
  // A bucket known to be the instance's only by its Worker's binding is marked first, so a run
  // that stops after the Worker is gone still knows it next time.
  if (r2?.exists && r2.ours === true && !r2.marked) await markBucket(ctx, d);
  const failed: string[] = [];
  for (const x of doomed) {
    try {
      await x.remove();
      ctx.log(`Deleted ${x.what.replace(/^the /, "")}`);
    } catch (e) {
      failed.push(`${x.what}: ${firstLine(cfReason(e))}`);
    }
  }
  if (failed.length) {
    throw new CliError(
      `Not everything was deleted:\n${failed.map((f) => `  - ${f}`).join("\n")}\nRun \`bun run destroy\` again; it finds what is left.`,
    );
  }
  if (kept.length) {
    throw new CliError(
      `The rest of ${d.name} is gone from Cloudflare; what is not this instance's was left, as listed above.`,
    );
  }
  ctx.log(
    `\n${d.name} is gone from Cloudflare. tempra.config.json and this folder are yours to delete.`,
  );
}

/** The workers.dev host from a Worker's URL, or null. */
function subdomainHost(url: string | undefined): string | null {
  return url ? new URL(url).host : null;
}

/** The Workers other than `worker` that consume a Queue. */
async function consumersOtherThan(ctx: Ctx, queueId: string, worker: string): Promise<string[]> {
  const consumers = JSON.parse(
    await ctx.cf(["queues", "consumers", "list", "--queue-id", queueId]),
  ) as { script?: string; script_name?: string }[];
  return (Array.isArray(consumers) ? consumers : [])
    .map((c) => c.script ?? c.script_name ?? "")
    .filter((s) => s && s !== worker);
}

/** Removes this Worker as a consumer of every Queue it consumes. */
async function removeConsumers(ctx: Ctx, worker: string): Promise<void> {
  const queues = JSON.parse(await ctx.cf(["queues", "list"])) as { queue_id: string }[];
  for (const q of Array.isArray(queues) ? queues : []) {
    const consumers = JSON.parse(
      await ctx.cf(["queues", "consumers", "list", "--queue-id", q.queue_id]),
    ) as { script?: string; consumer_id: string }[];
    for (const c of Array.isArray(consumers) ? consumers : []) {
      if (c.script !== worker) continue;
      await ctx.cf([
        "queues",
        "consumers",
        "delete",
        c.consumer_id,
        "--queue-id",
        q.queue_id,
        "--force",
      ]);
    }
  }
}

/** How many objects one bulk delete takes. */
const DELETE_BATCH = 500;

/**
 * Empties a bucket and deletes it: its objects are listed and deleted by key, a page at a time,
 * until none are left (cf's bulk delete takes a list of keys; its delete-everything form needs a
 * request without a body, which cf cannot send).
 */
async function emptyAndDeleteBucket(ctx: Ctx, name: string): Promise<void> {
  for (let page = 0; page < 10_000; page++) {
    const objects = JSON.parse(
      await ctx.cf([
        "r2",
        "objects",
        "list",
        "--bucket-name",
        name,
        "--per-page",
        String(DELETE_BATCH),
      ]),
    ) as { key: string }[];
    const keys = (Array.isArray(objects) ? objects : []).map((o) => o.key);
    if (keys.length === 0) break;
    await ctx.cf([
      "r2",
      "objects",
      "bulk-delete",
      "--bucket-name",
      name,
      "--body",
      JSON.stringify(keys),
      "--force",
    ]);
  }
  await ctx.cf(["r2", "buckets", "delete", name, "--force"]);
}
