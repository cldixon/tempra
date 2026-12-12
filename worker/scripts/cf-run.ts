/**
 * Runs `cf` (the Cloudflare CLI) for scripts, and finds or makes resources by name. Free of any
 * Cloudflare config: scripts/cf.ts wraps it for this repository's deployments (and points it at
 * worker/), and the instance CLI (instance/cli, TEMPRA-316) runs it in an owner's folder.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { retryDelayMs, transientCfError } from "./cf-retry";

let cfDir = process.cwd();

/** A way to run cf: `cf` itself, or a stand-in in tests. */
export type Run = (args: string[], opts?: CfOptions) => Promise<string>;

/** The folder cf runs in (where its config is) unless a call says otherwise: the working directory by default. */
export function setCfDir(dir: string): void {
  cfDir = dir;
}

/** Where `cf dev` keeps local state in the folder cf runs in; local D1 commands use it too. */
export function localState(): string {
  return join(cfDir, ".wrangler/state");
}

export interface CfOptions {
  /** Run against local dev state instead of the account. */
  local?: boolean;
  /** Local state directory; defaults to `localState()`. */
  persistTo?: string;
  cwd?: string;
  /**
   * Per attempt; a call that times out, or fails with a transient API error, is retried twice.
   * Default 20 s local, 120 s remote.
   */
  timeoutMs?: number;
}

/** Whether `text` is a complete JSON document (cf prints its result as one at the end). */
function completeJson(text: string): boolean {
  if (!text.trim()) return false;
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * Runs `cf <args>`, resolving to stdout (JSON for most commands); rejects with cf's output on
 * failure. cf (beta) sometimes finishes its work and prints its result, then never exits: a
 * confirmation prompt it already answered keeps it alive (seen on `d1 migrations apply`, and
 * now and then on `d1 raw`). So once stdout holds a complete JSON result and cf has been quiet
 * for a moment, the result counts and the process is stopped. A call that still hangs times out
 * and is retried, and so is one that fails with a transient error from Cloudflare's API (a
 * timeout, a reset connection, a 5xx, a 429; TEMPRA-52); every call made through this helper
 * must be safe to repeat.
 */
export async function cf(args: string[], opts: CfOptions = {}): Promise<string> {
  const full = ["bunx", "cf", ...args];
  if (opts.local) full.push("--local", "--persist-to", opts.persistTo ?? localState());
  const timeout = opts.timeoutMs ?? (opts.local ? 20_000 : 120_000);
  const attempts = 3;
  for (let attempt = 1; ; attempt++) {
    const dir = mkdtempSync(join(tmpdir(), "tempra-cf-"));
    const outFile = join(dir, "out");
    const errFile = join(dir, "err");
    try {
      // Its own process group: cf runs under bunx as a child process, which a kill of bunx alone
      // leaves running (the gate leaked one per call, reparented to init, until the runner ended).
      const p = Bun.spawn(full, {
        detached: true,
        cwd: opts.cwd ?? cfDir,
        env: { ...process.env, CF_SEND_TELEMETRY: "false", CI: "1" },
        stdin: "ignore",
        stdout: Bun.file(outFile),
        stderr: Bun.file(errFile),
      });
      let exited = false;
      p.exited.then(() => {
        exited = true;
      });
      const started = Date.now();
      let lastOut = "";
      let quietSince = Date.now();
      let lingered = false;
      while (!exited) {
        await Bun.sleep(250);
        if (exited) break;
        const out = readFileSync(outFile, "utf8");
        if (out !== lastOut) {
          lastOut = out;
          quietSince = Date.now();
        } else if (completeJson(out) && Date.now() - quietSince > 1500) {
          lingered = true;
          break;
        }
        if (Date.now() - started > timeout) break;
      }
      // The whole group, whether cf exited or not: what it started must not outlive the call.
      try {
        process.kill(-p.pid, "SIGKILL");
      } catch {
        // The group is already gone.
      }
      await p.exited;
      const out = readFileSync(outFile, "utf8");
      const err = readFileSync(errFile, "utf8");
      // A command that wants confirmation prints "Aborted." without --force and still exits 0.
      if (/^Aborted\.\s*$/m.test(`${out}\n${err}`)) {
        throw new Error(
          `cf ${args.join(" ")} asked for confirmation (pass --force):\n${err}${out}`,
        );
      }
      if (lingered || p.exitCode === 0) return out;
      const timedOut = !lingered && p.signalCode !== null;
      if (timedOut && attempt < attempts) {
        console.error(
          `cf ${args.slice(0, 3).join(" ")} timed out; retrying (${attempt}/${attempts - 1})`,
        );
        continue;
      }
      if (!timedOut && attempt < attempts && transientCfError(`${err}\n${out}`)) {
        const wait = retryDelayMs(attempt);
        console.error(
          `cf ${args.slice(0, 3).join(" ")} failed with a transient error; retrying in ${wait / 1000} s (${attempt}/${attempts - 1})`,
        );
        await Bun.sleep(wait);
        continue;
      }
      const why = timedOut ? "timed out" : `exited ${p.exitCode}`;
      throw new Error(`cf ${args.join(" ")} ${why}:\n${err}${out}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

/** cf's own reason for a failure (an API error such as "[10000] Authentication error"). */
export function cfReason(e: unknown): string {
  // The first line of cf's output only names the command; the API's error is a later one.
  const lines = String((e as Error)?.message ?? e)
    .split("\n")
    .map((l) => l.replace(/^[│┌└\s]+/, "").trim());
  return lines.find((l) => /\[\d+\]/.test(l)) ?? lines.find(Boolean) ?? "unknown error";
}

/** Runs SQL against a D1 database by id; returns the columns and rows of the last statement. */
export async function d1Raw(
  id: string,
  sql: string,
  opts: CfOptions = {},
  run: Run = cf,
): Promise<{ columns: string[]; rows: unknown[][] }> {
  type Result = { results?: { columns?: string[]; rows?: unknown[][] } };
  const out = JSON.parse(await run(["d1", "raw", id, "--sql", sql], opts)) as Result[] | Result;
  const last = Array.isArray(out) ? out.at(-1) : out;
  return { columns: last?.results?.columns ?? [], rows: last?.results?.rows ?? [] };
}

// ------------------------------------------------------------------ resources by name
//
// An instance names its resources after its Worker and gives no ids (config.ts). cf deploy
// provisions bindings itself: a D1 database, an R2 bucket or a Queue given by name is connected
// if one of that name exists and created if not; a KV binding has no name in cf, so one with no
// id is inherited from the Worker's last deploy or else created as `<worker>-oauth-kv`. But cf's
// resource commands take ids, and migrations run before the deploy, so scripts find or make the
// same resources by name here. Each is safe to repeat, and takes the runner to use (`cf` unless
// given; tests pass a stub).

/** A D1 database's id by its name, or null. */
export async function d1Id(name: string, run: Run = cf): Promise<string | null> {
  const list = JSON.parse(await run(["d1", "list", "--name", name])) as {
    uuid: string;
    name: string;
  }[];
  return list.find((d) => d.name === name)?.uuid ?? null;
}

/** A D1 database's id by name, creating the database when there is none. */
export async function findOrCreateD1(name: string, run: Run = cf): Promise<string> {
  const found = await d1Id(name, run);
  if (found) return found;
  console.log(`Creating D1 ${name}`);
  await run(["d1", "create", "--name", name]);
  const made = await d1Id(name, run);
  if (!made) throw new Error(`Created D1 ${name}, but cannot find it.`);
  return made;
}

/** Every KV namespace, a page at a time. */
export async function kvNamespaces(): Promise<{ id: string; title: string }[]> {
  const all: { id: string; title: string }[] = [];
  for (let page = 1; ; page++) {
    const batch = JSON.parse(
      await cf(["kv", "namespaces", "list", "--per-page", "100", "--page", String(page)]),
    ) as { id: string; title: string }[];
    all.push(...batch);
    if (batch.length < 100) return all;
  }
}

/** A KV namespace's id by its title, or null. */
export async function kvId(title: string): Promise<string | null> {
  return (await kvNamespaces()).find((n) => n.title === title)?.id ?? null;
}

/**
 * A KV namespace's id by title, creating it when there is none. For an instance's OAUTH_KV the
 * title is `kvTitle(worker)`, the one cf gives the namespace it provisions, so either finds the
 * other's.
 */
export async function findOrCreateKv(title: string): Promise<string> {
  const found = await kvId(title);
  if (found) return found;
  console.log(`Creating KV ${title}`);
  await cf(["kv", "namespaces", "create", "--title", title]);
  const made = await kvId(title);
  if (!made) throw new Error(`Created KV ${title}, but cannot find it.`);
  return made;
}

/** The title cf gives a KV namespace it provisions for a binding with no id. */
export function kvTitle(worker: string, binding = "OAUTH_KV"): string {
  return `${worker}-${binding.toLowerCase().replaceAll("_", "-")}`;
}

/** Every R2 bucket's name. */
export async function buckets(run: Run = cf): Promise<string[]> {
  const r = JSON.parse(await run(["r2", "buckets", "list"])) as { buckets?: { name: string }[] };
  return (r.buckets ?? []).map((b) => b.name);
}

/** Creates an R2 bucket unless it exists. */
export async function findOrCreateBucket(name: string, run: Run = cf): Promise<void> {
  if ((await buckets(run)).includes(name)) return;
  console.log(`Creating R2 ${name}`);
  try {
    await run(["r2", "buckets", "create", "--name", name]);
  } catch (e) {
    // A listing that missed it, or another run: Cloudflare says it is ours already.
    if (!/already exists, and you own it/i.test(String(e))) throw e;
  }
}

/** Creates the named Queues that do not exist yet. Safe to repeat; it never deletes one. */
export async function ensureQueuesNamed(names: string[], run: Run = cf): Promise<void> {
  const existing = new Set(
    (JSON.parse(await run(["queues", "list"])) as { queue_name: string }[]).map(
      (q) => q.queue_name,
    ),
  );
  for (const name of names) {
    if (existing.has(name)) continue;
    console.log(`Creating Queue ${name}`);
    await run(["queues", "create", "--queue-name", name]);
  }
}
