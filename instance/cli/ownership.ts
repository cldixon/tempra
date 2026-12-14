/**
 * Whether the resources an instance's names point at are this instance's (tempra-dev
 * `service/instances.md`, Setup and Destroy). An instance names everything after its Worker, so a
 * Worker name already used in the account would have setup migrate, overwrite and later destroy
 * what belongs to something else. Setup refuses such a name and destroy leaves such a resource.
 *
 * The test reads evidence that already exists wherever there is some, so instances set up by an
 * older version pass without a change:
 *
 * - The D1 database is Tempra's when it holds Tempra's own tables (`instance` and `users`, made by
 *   the migrations), or no tables at all (setup creates it, then migrates it; a run that stopped
 *   between the two leaves it empty, and an empty database holds nothing to lose).
 * - The Worker is this instance's when its live version binds Tempra's Durable Object class
 *   (`Library`) and this instance's D1 database, by id.
 * - The R2 bucket is this instance's when it holds the marker object setup writes when it makes
 *   or adopts the bucket (`MARKER_KEY`), or when this instance's Worker binds it (an instance from
 *   before the marker). An R2 bucket has no other place to say whose it is.
 * - The domain: no other Worker holds it as a Custom Domain (read with an API token), and, unless
 *   the Worker is already this instance's, it has no DNS records a deploy would replace.
 */
import type { Deployment } from "../../worker/config.ts";
import { cfApi } from "../../worker/scripts/access-app.ts";
import { buckets, cfReason, d1Id } from "../../worker/scripts/cf-run.ts";
import { type Ctx, cfSql } from "./commands.ts";

/** The object setup puts in the instance's bucket to say whose it is. Not under blobs/. */
export const MARKER_KEY = ".tempra/instance.json";

/** One resource of the instance's names, and whether it is the instance's. */
export interface Ownership {
  /** "the Worker acme-docs", "the D1 database acme-docs-accounts", … */
  what: string;
  exists: boolean;
  /** true: this instance's; false: not; null: could not be told (`why` says why). */
  ours: boolean | null;
  /** Why it is not (or may not be) the instance's; empty when it is or does not exist. */
  why: string;
}

/** What the instance's names point at in the account. */
export interface Found {
  d1: Ownership & { id: string | null };
  worker: Ownership & { url?: string; deployedOn?: string | null };
  /** Null when R2 cannot be listed (a gap of its own). */
  r2: (Ownership & { marked: boolean }) | null;
}

/** The Worker as `cf workers get` answers: its workers.dev URL and when it was deployed. */
export interface WorkerInfo {
  id?: string;
  deployed_on?: string | null;
  subdomain?: { enabled?: boolean; url?: string };
}

export async function workerInfo(ctx: Ctx, name: string): Promise<WorkerInfo | null> {
  try {
    const out = JSON.parse(await ctx.cf(["workers", "get", name])) as WorkerInfo | null;
    return out && typeof out === "object" ? out : null;
  } catch {
    return null;
  }
}

/** Every string in a JSON value, at any depth. */
function strings(v: unknown, out: string[] = []): string[] {
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) for (const x of v) strings(x, out);
  else if (v && typeof v === "object") for (const x of Object.values(v)) strings(x, out);
  return out;
}

/** Whether some object in a JSON value, at any depth, has `key` set to `value`. */
function has(v: unknown, key: string, value: string): boolean {
  if (Array.isArray(v)) return v.some((x) => has(x, key, value));
  if (!v || typeof v !== "object") return false;
  const o = v as Record<string, unknown>;
  return o[key] === value || Object.values(o).some((x) => has(x, key, value));
}

/**
 * The Worker's live version as `cf workers versions get` answers, bindings included; the newest
 * version when no deployment says which is live. Throws when it cannot be read.
 */
async function liveVersion(ctx: Ctx, worker: string): Promise<unknown> {
  const deployments = JSON.parse(
    await ctx.cf(["workers", "deployments", "list", "--worker", worker]),
  ) as { deployments?: { versions?: { version_id: string }[] }[] };
  const live = deployments.deployments?.[0]?.versions?.[0]?.version_id ?? "latest";
  return JSON.parse(await ctx.cf(["workers", "versions", "get", live, "--worker-id", worker]));
}

/** The tables a D1 database holds, Cloudflare's and SQLite's own left out. */
async function tables(ctx: Ctx, id: string): Promise<string[]> {
  const rows = await cfSql(cfApi(ctx.cf), id).all<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table'",
    [],
  );
  return rows.map((r) => r.name).filter((n) => !/^(sqlite_|_cf_|d1_migrations$)/i.test(n));
}

/** Whether the bucket holds the marker object. */
async function marked(ctx: Ctx, bucket: string): Promise<boolean> {
  const list = JSON.parse(
    await ctx.cf(["r2", "objects", "list", "--bucket-name", bucket, "--prefix", MARKER_KEY]),
  ) as { key?: string }[] | { objects?: { key?: string }[] };
  const objects = Array.isArray(list) ? list : (list.objects ?? []);
  return objects.some((o) => o.key === MARKER_KEY);
}

/**
 * Puts the marker object in the instance's bucket (safe to repeat). A failure is said and not
 * thrown: once deployed, the Worker's binding shows the bucket is the instance's all the same.
 */
export async function markBucket(ctx: Ctx, d: Deployment): Promise<boolean> {
  try {
    await ctx.cf([
      "r2",
      "objects",
      "put",
      MARKER_KEY,
      "--bucket-name",
      d.r2,
      "--content-type",
      "application/json",
      "--body",
      JSON.stringify({ tempra: "instance", worker: d.name, d1: d.d1.name }),
    ]);
    return true;
  } catch (e) {
    ctx.log(`Could not mark the R2 bucket ${d.r2} as the instance's (${cfReason(e)}).`);
    return false;
  }
}

/** Reads whose the instance's D1 database, Worker and R2 bucket are. Reads only. */
export async function ownership(ctx: Ctx, d: Deployment): Promise<Found> {
  // The database first: the Worker's test needs its id.
  const d1: Found["d1"] = {
    what: `the D1 database ${d.d1.name}`,
    exists: false,
    ours: true,
    why: "",
    id: null,
  };
  try {
    d1.id = await d1Id(d.d1.name, ctx.cf);
  } catch (e) {
    Object.assign(d1, { exists: true, ours: null, why: `it could not be read (${cfReason(e)})` });
  }
  if (d1.id) {
    d1.exists = true;
    try {
      const names = await tables(ctx, d1.id);
      if (names.length && !(names.includes("instance") && names.includes("users"))) {
        d1.ours = false;
        d1.why = `it is not a Tempra database: it has tables Tempra does not make (${names.slice(0, 5).join(", ")}${names.length > 5 ? ", …" : ""})`;
      }
    } catch (e) {
      d1.ours = null;
      d1.why = `its tables could not be read (${cfReason(e)})`;
    }
  }

  const info = await workerInfo(ctx, d.name);
  const worker: Found["worker"] = {
    what: `the Worker ${d.name}`,
    exists: !!info,
    ours: true,
    why: "",
    ...(info?.subdomain?.url && { url: info.subdomain.url }),
    ...(info && { deployedOn: info.deployed_on ?? null }),
  };
  let version: unknown = null;
  if (info) {
    try {
      version = await liveVersion(ctx, d.name);
      if (!has(version, "class_name", "Library")) {
        worker.ours = false;
        worker.why = "it is not a Tempra instance: it binds no Library Durable Object";
      } else if (!d1.id || d1.ours !== true || !strings(version).includes(d1.id)) {
        worker.ours = false;
        worker.why = `it runs Tempra, but not with this instance's database ${d.d1.name}`;
      }
    } catch (e) {
      worker.ours = null;
      worker.why = `its bindings could not be read (${cfReason(e)})`;
    }
  }

  let r2: Found["r2"] = null;
  try {
    const exists = (await buckets(ctx.cf)).includes(d.r2);
    r2 = { what: `the R2 bucket ${d.r2}`, exists, ours: true, why: "", marked: false };
    if (exists) {
      try {
        r2.marked = await marked(ctx, d.r2);
      } catch (e) {
        r2.ours = null;
        r2.why = `its objects could not be listed (${cfReason(e)})`;
      }
      if (r2.ours && !r2.marked) {
        const bound = worker.ours === true && strings(version).includes(d.r2);
        if (!bound) {
          r2.ours = false;
          r2.why = "it does not hold Tempra's marker, and this instance's Worker does not bind it";
        }
      }
    }
  } catch {
    // R2 not readable: check() reports it as its own gap; destroy notes it.
  }
  return { d1, worker, r2 };
}

/** The resources that exist and are not (or not provably) this instance's. */
export function notOurs(found: Found): Ownership[] {
  return [found.worker, found.d1, ...(found.r2 ? [found.r2] : [])].filter(
    (x) => x.exists && x.ours !== true,
  );
}

/**
 * Why the instance's domain is not free for it, or null. A deploy from a script or CI (no
 * terminal) takes over a Custom Domain another Worker holds and replaces DNS records on the
 * hostname without asking, so setup checks first: with an API token, the Workers that hold the
 * hostname as a Custom Domain (cf has no command for it); then, unless the Worker is already this
 * instance's, the hostname's DNS records. What cannot be read is no gap.
 */
export async function domainTaken(
  ctx: Ctx,
  d: Deployment,
  zoneId: string,
  workerIsOurs: boolean,
): Promise<string | null> {
  const host = d.host;
  if (!host) return null;
  const api = await ctx.tokenApi();
  if (api) {
    try {
      const held = ((await api("GET", `/workers/domains?hostname=${encodeURIComponent(host)}`)) ??
        []) as { hostname?: string; service?: string }[];
      const mine = held.filter((x) => x.hostname === host);
      const other = mine.find((x) => x.service && x.service !== d.name);
      if (other) {
        return `${host} is already the Custom Domain of the Worker "${other.service}", and deploying ${d.name} would take it over. Choose another domain (\`bun run setup --domain <another>\`), or first remove ${host} from ${other.service} (Workers & Pages, ${other.service}, Settings, Domains & Routes).`;
      }
      if (mine.some((x) => x.service === d.name)) return null;
    } catch {
      // Unknown: the DNS records may still tell.
    }
  }
  if (workerIsOurs) return null;
  try {
    const records = JSON.parse(
      await ctx.cf(["dns", "records", "list", "-z", zoneId, "--name", host]),
    ) as { type?: string; content?: string; name?: string }[] | { result?: unknown[] };
    const list = (Array.isArray(records) ? records : (records.result ?? [])) as {
      type?: string;
      content?: string;
    }[];
    if (list.length) {
      const shown = list
        .slice(0, 3)
        .map((r) => `${r.type ?? "?"} ${r.content ?? ""}`.trim())
        .join(", ");
      return `${host} already has DNS records (${shown}): another Worker or site serves it, and deploying ${d.name} would replace them. Choose another domain (\`bun run setup --domain <another>\`), or delete those records first if they are no longer used.`;
    }
  } catch (e) {
    ctx.log(`Could not read the DNS records of ${host} (${cfReason(e)}); not checked.`);
  }
  return null;
}
