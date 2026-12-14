/**
 * Runs the project's `cf` (the Cloudflare CLI, a dev dependency) for scripts, and reads binding
 * details from cloudflare.config.ts. cf resource commands take resource IDs, not names or bindings,
 * so D1 commands get the ID from the config.
 */
import { join } from "node:path";
import config, { deploymentFor } from "../cloudflare.config";
import {
  type CfOptions,
  cf,
  cfReason,
  d1Raw,
  ensureQueuesNamed,
  findOrCreateD1,
  setCfDir,
} from "./cf-run";
import { PROBE_RULE_REF, probeRule } from "./edge-rules";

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

/** The deployment: TEMPRA_MODE=staging for staging, otherwise production (cloudflare.config.ts). */
export const MODE = process.env.TEMPRA_MODE || undefined;
const resolved = await config({ isPreview: false, mode: MODE });
const worker = await resolved.worker;
if (!worker) throw new Error("cloudflare.config.ts defines no worker.");

export const WORKER_NAME = worker.name;

/** Every Queue the Worker binds (SWEEP_QUEUE, AGENT_QUEUE, MAIL_QUEUE), by name. */
export function boundQueues(): string[] {
  return Object.values(worker?.env ?? {})
    .map((b) => b as { type?: string; name?: string })
    .filter((b) => b.type === "queue" && !!b.name)
    .map((b) => b.name as string);
}

/**
 * Creates the Queues the Worker binds that do not exist yet, so a deployment's Queues come from
 * cloudflare.config.ts like its other bindings: `bun run deploy` calls it before deploying, since
 * a Worker that binds a missing Queue fails to deploy. Safe to repeat; it never deletes one.
 */
export async function ensureQueues(): Promise<void> {
  await ensureQueuesNamed(boundQueues());
}

/**
 * Sets the account database's read replication to what cloudflare.config.ts says for this
 * deployment (TEMPRA-85), so the setting lives in the config like the bindings: `bun run deploy`
 * calls it after the migrations. Does nothing when the config leaves it unset or it already
 * matches; safe to repeat.
 */
export async function ensureReadReplication(): Promise<void> {
  const want = deploymentFor(MODE).readReplication;
  if (!want) return;
  const db = await resolveAccountsDb();
  const info = JSON.parse(await cf(["d1", "get", db.id])) as {
    read_replication?: { mode?: string };
  };
  const have = info.read_replication?.mode ?? "disabled";
  if (have === want) return;
  console.log(`D1 read replication for ${db.name}: ${have} -> ${want}`);
  await cf(["d1", "edit", db.id, "--read-replication-mode", want]);
}

interface RoutingRule {
  id: string;
  name?: string;
  enabled?: boolean;
  matchers?: { type: string; field?: string; value?: string }[];
  actions?: { type: string; value?: string[] }[];
}

/**
 * Makes the zone's incoming mail match `inboundMail` in cloudflare.config.ts for this deployment:
 * Email Routing enabled, each destination registered (Cloudflare mails it a verification link the
 * first time, and refuses a rule to it until the link is clicked, so the rules come on the first
 * run after that), and one rule per address forwarding to it, created or corrected. `"operator"` resolves to OPERATOR_EMAIL; without it the step is skipped.
 * Never deletes a rule or an address it does not manage. A failure here (a token without Email
 * Routing permission, say) is a warning, not a failed deploy: the rules already in place keep
 * working. Safe to repeat.
 */
export async function ensureEmailRouting(): Promise<void> {
  const inbound = deploymentFor(MODE).inboundMail;
  if (!inbound) return;
  const operator = process.env.OPERATOR_EMAIL?.trim();
  if (!operator) {
    console.log("Email Routing: OPERATOR_EMAIL is not set; skipped.");
    return;
  }
  const z = ["-z", inbound.zone];
  let step = "reading the zone's Email Routing settings";
  try {
    // Only to switch routing on once. Reading the settings takes Zone Settings Read, which the
    // rules and addresses do not; a token without it goes on to the rules, routing being on.
    let settings: { enabled?: boolean } | null = null;
    try {
      settings = JSON.parse(await cf(["email-routing", "settings", "get", ...z])) as {
        enabled?: boolean;
      };
    } catch (e) {
      console.log(
        `Email Routing: could not read the zone's settings (${cfReason(e)}); taking routing as on. Zone Settings Read lets deploy switch it on.`,
      );
    }
    if (settings && !settings.enabled) {
      step = "enabling Email Routing";
      console.log(`Email Routing: enabling on ${inbound.zone}`);
      await cf(["email-routing", "enable", ...z]);
    }
    step = "listing the destination addresses (Email Routing Addresses)";
    const addresses = JSON.parse(await cf(["email-routing", "addresses", "list"])) as {
      email: string;
      verified?: string | null;
    }[];
    const known = new Map(addresses.map((a) => [a.email.toLowerCase(), a]));
    if (!known.has(operator.toLowerCase())) {
      step = "registering the operator's address (Email Routing Addresses Edit)";
      console.log(
        "Email Routing: registered the operator's address; Cloudflare mails it a verification link, and the next deploy forwards to it once it is clicked",
      );
      await cf(["email-routing", "addresses", "create", "--email", operator]);
      return;
    }
    // Cloudflare refuses a rule to an unverified destination, so the rules wait for the link.
    if (!known.get(operator.toLowerCase())?.verified) {
      console.log(
        "Email Routing: the operator's address is not verified yet (the link Cloudflare mailed it); rules are left for the next deploy",
      );
      return;
    }
    step = "listing the zone's rules (Email Routing Rules)";
    const rules = JSON.parse(
      await cf(["email-routing", "rules", "list-account", ...z]),
    ) as RoutingRule[];
    step = "creating or correcting a rule (Email Routing Rules Edit)";
    for (const route of inbound.routes) {
      const to = route.to === "operator" ? operator : route.to;
      const matchers = [{ type: "literal", field: "to", value: route.address }];
      const actions = [{ type: "forward", value: [to] }];
      const rule = rules.find((r) =>
        r.matchers?.some(
          (m) => m.type === "literal" && m.field === "to" && m.value === route.address,
        ),
      );
      const fields = [
        "--name",
        `${route.address} to ${route.to}`,
        "--enabled",
        "true",
        "--matchers",
        JSON.stringify(matchers),
        "--actions",
        JSON.stringify(actions),
      ];
      if (!rule) {
        console.log(`Email Routing: forwarding ${route.address} to the ${route.to}`);
        await cf(["email-routing", "rules", "create", ...z, ...fields]);
      } else if (
        !rule.enabled ||
        rule.actions?.length !== 1 ||
        rule.actions[0]?.type !== "forward" ||
        JSON.stringify(rule.actions[0]?.value ?? []) !== JSON.stringify([to])
      ) {
        console.log(`Email Routing: correcting the rule for ${route.address}`);
        await cf(["email-routing", "rules", "update", rule.id, ...z, ...fields]);
      }
    }
  } catch (e) {
    console.log(
      `::warning::Email Routing not applied: ${step} was refused (${cfReason(e)}). The rules in place keep working.`,
    );
  }
}

interface ZoneRule {
  id: string;
  ref?: string;
  expression?: string;
  action?: string;
  enabled?: boolean;
  description?: string;
}

/**
 * Makes the zone's custom WAF rule against scanners' probes match `probeRule()` (TEMPRA-290,
 * scripts/edge-rules.ts), when `edgeRules` is set for this deployment: the zone's entry point
 * ruleset for `http_request_firewall_custom` is made with only our rule when it has none, else
 * our rule (found by its `ref`) is added or corrected; other rules are never touched or reordered.
 * A failure (a token without Zone WAF Edit, say) is a warning, not a failed deploy: the Worker
 * answers probes with 404s anyway. Safe to repeat.
 */
export async function ensureEdgeRules(): Promise<void> {
  const edge = deploymentFor(MODE).edgeRules;
  if (!edge) return;
  const z = ["-z", edge.zone];
  const phase = "http_request_firewall_custom";
  const want = probeRule();
  try {
    let ruleset: { id: string; rules?: ZoneRule[] } | null = null;
    try {
      ruleset = JSON.parse(
        await cf(["rulesets", "account-rulesets", "phases", "get", phase, ...z]),
      ) as { id: string; rules?: ZoneRule[] };
    } catch (e) {
      // No entry point yet (10003): it is made below, holding our rule alone.
      if (!/\[10003\]/.test(String((e as Error)?.message ?? e))) throw e;
    }
    if (!ruleset) {
      console.log(`Edge rules: blocking scanners' probes on ${edge.zone}`);
      await cf([
        "rulesets",
        "account-rulesets",
        "phases",
        "update",
        phase,
        ...z,
        "--rules",
        JSON.stringify([want]),
      ]);
      return;
    }
    const have = ruleset.rules?.find((r) => r.ref === PROBE_RULE_REF);
    if (!have) {
      console.log(`Edge rules: adding the rule against scanners' probes on ${edge.zone}`);
      await cf([
        "rulesets",
        "account-rulesets",
        "rules",
        "create",
        ruleset.id,
        ...z,
        "--body",
        JSON.stringify(want),
      ]);
    } else if (
      have.expression !== want.expression ||
      have.action !== want.action ||
      have.enabled !== want.enabled ||
      have.description !== want.description
    ) {
      console.log(`Edge rules: correcting the rule against scanners' probes on ${edge.zone}`);
      await cf([
        "rulesets",
        "account-rulesets",
        "rules",
        "update",
        have.id,
        "--ruleset-id",
        ruleset.id,
        ...z,
        "--body",
        JSON.stringify(want),
      ]);
    }
  } catch (e) {
    console.log(
      `::warning::Edge rules not applied (${cfReason(e)}). The token needs Zone WAF Edit; the Worker still answers probes itself.`,
    );
  }
}

/** The account database (binding DB). */
export function accountsDb(): { name: string; id: string } {
  const db = worker?.env?.DB as { type?: string; name?: string; id?: string } | undefined;
  if (db?.type !== "d1" || !db.id || !db.name) {
    throw new Error("cloudflare.config.ts must bind DB to a D1 database with a name and an id.");
  }
  return { name: db.name, id: db.id };
}

/**
 * The account database with its id: the config's, or for a database bound by name alone (an
 * instance), the id of the one of that name, created if missing. `bun run deploy` migrates it.
 */
export async function resolveAccountsDb(): Promise<{ name: string; id: string }> {
  const db = worker?.env?.DB as { type?: string; name?: string; id?: string } | undefined;
  if (db?.type !== "d1" || !db.name) {
    throw new Error("cloudflare.config.ts must bind DB to a D1 database with a name.");
  }
  return { name: db.name, id: db.id || (await findOrCreateD1(db.name)) };
}

/**
 * Applies D1 migrations (./migrations) to the account database, locally or remotely; to the
 * database `id` when given (`resolveAccountsDb`'s, for one bound by name).
 */
export function applyMigrations(opts: CfOptions = {}, id = accountsDb().id): Promise<string> {
  return cf(["d1", "migrations", "apply", id, "--dir", "migrations"], opts);
}

/** Runs SQL against the account database; returns the rows of the last statement. */
export async function d1Sql(sql: string, opts: CfOptions = {}): Promise<unknown[][]> {
  return (await d1Raw(accountsDb().id, sql, opts)).rows;
}
