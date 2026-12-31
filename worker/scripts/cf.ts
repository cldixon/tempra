/**
 * Runs the project's `cf` (the Cloudflare CLI, a dev dependency) for scripts, and reads binding
 * details from cloudflare.config.ts. cf resource commands take resource IDs, not names or bindings,
 * so D1 commands get the ID from the config.
 */
import { join } from "node:path";
import config from "../cloudflare.config";
import { type CfOptions, cf, d1Raw, setCfDir } from "./cf-run";

// The runner and the by-name helpers live in cf-run.ts, free of this repository's config, so the
// instance CLI (instance/cli) uses them too. Here they run in worker/.
export {
  buckets,
  type CfOptions,
  cf,
  d1Id,
  d1Raw,
  findOrCreateBucket,
  findOrCreateD1,
  findOrCreateKv,
  kvId,
  kvNamespaces,
  kvTitle,
} from "./cf-run";

export const WORKER_DIR = new URL("..", import.meta.url).pathname;
setCfDir(WORKER_DIR);

/** Where `cf dev` keeps local state (it runs the Wrangler bundler); local D1 commands use it too. */
export const LOCAL_STATE = join(WORKER_DIR, ".wrangler/state");

/** The local Worker (cloudflare.config.ts): nothing deploys from this repository. */
const resolved = await config({ isPreview: false, mode: undefined });
const worker = await resolved.worker;
if (!worker) throw new Error("cloudflare.config.ts defines no worker.");

/** The account database (binding DB). */
export function accountsDb(): { name: string; id: string } {
  const db = worker?.env?.DB as { type?: string; name?: string; id?: string } | undefined;
  if (db?.type !== "d1" || !db.id || !db.name) {
    throw new Error("cloudflare.config.ts must bind DB to a D1 database with a name and an id.");
  }
  return { name: db.name, id: db.id };
}

/**
 * Applies D1 migrations (./migrations) to the account database (locally, with `{ local: true }`), or
 * to the database `id` when given.
 */
export function applyMigrations(opts: CfOptions = {}, id = accountsDb().id): Promise<string> {
  return cf(["d1", "migrations", "apply", id, "--dir", "migrations"], opts);
}

/** Runs SQL against the account database; returns the rows of the last statement. */
export async function d1Sql(sql: string, opts: CfOptions = {}): Promise<unknown[][]> {
  return (await d1Raw(accountsDb().id, sql, opts)).rows;
}
