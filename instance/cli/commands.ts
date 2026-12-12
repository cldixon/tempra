/**
 * The `tempra` CLI's commands (TEMPRA-316; tempra-dev `service/instances.md`, Release). They run in
 * an owner's folder, the one holding `tempra.config.json`, `cloudflare.config.ts` and a dependency
 * on `@tempra/instance`; cli/tempra.ts wires them to the terminal, cf and Cloudflare's API, and
 * tests wire them to stand-ins. Every command is safe to run again.
 */
import { join } from "node:path";
import {
  type Deployment,
  loadTempraConfig,
  resolveDeployment,
  configPath as settingsPath,
  type TempraFile,
} from "../../worker/config.ts";
import {
  type Api,
  ensureAccessApp,
  instanceHost,
  PERMISSIONS,
  policyEmails,
} from "../../worker/scripts/access-app.ts";
import { PROPAGATION_DELAYS_MS, workerNotYetVisible } from "../../worker/scripts/cf-retry.ts";
import {
  d1Id,
  d1Raw,
  ensureQueuesNamed,
  findOrCreateBucket,
  findOrCreateD1,
  type Run,
} from "../../worker/scripts/cf-run.ts";
import { LOCAL_D1_ID } from "../config.ts";
import { askSettings, readSettings, writeSettings } from "./settings.ts";

/** What the commands reach the world through. */
export interface Ctx {
  /** The owner's folder. */
  dir: string;
  /** The package's own folder, which holds `migrations/`. */
  pkgDir: string;
  env: Record<string, string | undefined>;
  log(line: string): void;
  /** cf for a JSON answer (scripts/cf-run.ts: retried, its output kept from the log). */
  cf: Run;
  /** A command with this terminal (cf deploy, cf dev); its output is also returned. */
  run(cmd: string[]): Promise<{ code: number; output: string }>;
  /** Asks one question; `secret` hides the answer. Null when there is no terminal. */
  ask(question: string, opts?: { secret?: boolean }): string | null;
  /** Cloudflare's API for the account, with the owner's API token (for Access and D1 queries). */
  api(): Promise<Api>;
  /** Writes `.dev.vars` (tests keep it in memory). */
  writeFile(path: string, text: string): void;
  exists(path: string): boolean;
}

export const USAGE = `Usage: tempra <command>

  setup                 Create what the instance needs, deploy it, and print its setup code once
  deploy [cf flags]     Apply the database migrations, then deploy (--dry-run builds and checks only)
  dev                   Run the instance locally on http://localhost:8787
  secrets [list]        List the Worker's secrets
  secrets set <NAME>    Set a secret (ANTHROPIC_API_KEY for @tempra); the value from $NAME or a prompt
  secrets setup-code    Set a new setup code and print it (before the instance is claimed)
  access setup          Make the Cloudflare Access application for sign-in and save it in tempra.config.json
  access sync           Allow the owner and invited people through Access (deploy does this too)

  access takes --dry-run to only say what it would change.`;

/** An error the CLI reports as one line and exit code 1. */
export class CliError extends Error {}

/** Runs one command line; resolves to the exit code. */
export async function main(argv: string[], ctx: Ctx): Promise<number> {
  const [command, ...rest] = argv;
  try {
    switch (command) {
      case "setup":
        await setup(ctx, rest);
        return 0;
      case "deploy":
        return await deploy(ctx, rest);
      case "dev":
        return await dev(ctx, rest);
      case "secrets":
        await secrets(ctx, rest);
        return 0;
      case "access":
        await access(ctx, rest);
        return 0;
      case undefined:
      case "help":
      case "--help":
      case "-h":
        ctx.log(USAGE);
        return 0;
      default:
        ctx.log(`Unknown command: ${command}\n\n${USAGE}`);
        return 1;
    }
  } catch (e) {
    if (e instanceof CliError) {
      ctx.log(e.message);
      return 1;
    }
    throw e;
  }
}

// ------------------------------------------------------------------ settings

function settings(ctx: Ctx): TempraFile {
  try {
    return loadTempraConfig(ctx.dir, { env: ctx.env });
  } catch (e) {
    throw new CliError(`${(e as Error).message}\nRun \`bun run setup\` to write one.`);
  }
}

function deployment(ctx: Ctx): Deployment {
  try {
    return resolveDeployment(settings(ctx));
  } catch (e) {
    if (e instanceof CliError) throw e;
    throw new CliError((e as Error).message);
  }
}

/** Whether this runs in CI, where logs may be public and nothing is asked. */
export function inCi(env: Record<string, string | undefined>): boolean {
  const ci = env.CI?.trim().toLowerCase();
  return !!ci && ci !== "0" && ci !== "false";
}

// ------------------------------------------------------------------ the setup code

/** Crockford's base32, lowercase: no i, l, o or u, so a code reads back as typed. */
const CODE_ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";

/**
 * A new setup code: 16 characters of base32 (80 bits) in four groups, such as `k7qm-x2pd-9fne-4rtw`.
 * The claim page ignores case, spaces and dashes (worker/src/claim.ts `normalizeCode`).
 */
export function newSetupCode(random: (n: number) => Uint8Array = randomBytes): string {
  const bytes = random(16);
  let code = "";
  for (let i = 0; i < 16; i++) {
    code += CODE_ALPHABET[(bytes[i] ?? 0) & 31];
    if (i % 4 === 3 && i < 15) code += "-";
  }
  return code;
}

function randomBytes(n: number): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(n));
}

/** The Worker's secrets' names, or null when the Worker does not exist yet. */
async function secretNames(ctx: Ctx, worker: string): Promise<string[] | null> {
  try {
    const out = JSON.parse(await ctx.cf(["workers", "secrets", "list", "--worker", worker])) as
      | { name: string }[]
      | { result?: { name: string }[] };
    const list = Array.isArray(out) ? out : (out.result ?? []);
    return list.map((s) => s.name);
  } catch {
    return null;
  }
}

/** Sets a secret on the Worker; a failure never repeats the value. */
async function setSecret(ctx: Ctx, worker: string, name: string, value: string): Promise<void> {
  try {
    await ctx.cf([
      "workers",
      "secrets",
      "update",
      name,
      "--worker",
      worker,
      "--type",
      "secret_text",
      "--text",
      value,
    ]);
  } catch (e) {
    const why = String((e as Error)?.message ?? e)
      .split(value)
      .join("…");
    throw new CliError(`Could not set ${name} on ${worker}:\n${why}`);
  }
}

/** Whether the instance has an owner, from its database; null when that cannot be read. */
async function claimed(ctx: Ctx, d: Deployment): Promise<boolean | null> {
  try {
    const id = await d1Id(d.d1.name, ctx.cf);
    if (!id) return false;
    const { rows } = await d1Raw(id, "SELECT owner FROM instance WHERE id = 1", {}, ctx.cf);
    return rows.length > 0 && rows[0]?.[0] != null;
  } catch {
    return null;
  }
}

/**
 * Sets a new setup code and prints it, with where to claim. Never in CI: the code claims the
 * instance and CI logs may be public, so there it says how to get one instead.
 */
async function issueSetupCode(ctx: Ctx, d: Deployment, url: string | null): Promise<void> {
  if (inCi(ctx.env)) {
    ctx.log(
      "No setup code was set here: CI logs may be public, and the code claims the instance.\nRun `bun run secrets setup-code` on your own machine to get one.",
    );
    return;
  }
  const code = newSetupCode();
  await setSecret(ctx, d.name, "SETUP_CODE", code);
  const claimAt = url
    ? `${url}/claim`
    : `/claim on your instance (https://${d.name}.<your workers.dev subdomain>)`;
  ctx.log(
    `\nSetup code: ${code}\n\nOpen ${claimAt} and enter it with your email: you become the instance's owner.\nThe code is shown only now and works once.\n`,
  );
}

// ------------------------------------------------------------------ deploying

/** The instance's URL from cf deploy's output (a workers.dev URL), else its domain's, else null. */
export function instanceUrl(d: Deployment, deployOutput: string): string | null {
  if (d.host) return `https://${d.host}`;
  const found = deployOutput.match(/https:\/\/[a-z0-9.-]+\.workers\.dev/i);
  return found ? found[0] : null;
}

/** The D1 database (found or made), with the package's migrations applied. */
async function migrate(ctx: Ctx, d: Deployment): Promise<void> {
  const id = await findOrCreateD1(d.d1.name, ctx.cf);
  ctx.log(`D1 migrations for ${d.d1.name}:`);
  const out = await ctx.cf(["d1", "migrations", "apply", id, "--dir", migrationsDir(ctx)], {
    timeoutMs: 300_000,
  });
  ctx.log(out.trim() || "(up to date)");
}

function migrationsDir(ctx: Ctx): string {
  return join(ctx.pkgDir, "migrations");
}

/**
 * Runs cf deploy with these extra arguments. The first deploy of a new Worker can upload it and
 * then fail to attach its domain because the Worker is not visible yet (10007); deploying again is
 * safe, so that is retried for about a minute.
 */
async function cfDeploy(ctx: Ctx, args: string[]): Promise<{ code: number; output: string }> {
  for (let attempt = 0; ; attempt++) {
    const result = await ctx.run(["bunx", "cf", "deploy", ...args]);
    const wait = PROPAGATION_DELAYS_MS[attempt];
    if (result.code === 0 || wait === undefined || !workerNotYetVisible(result.output)) {
      return result;
    }
    ctx.log(`The new Worker is not visible yet; deploying again in ${wait / 1000} s`);
    await Bun.sleep(wait);
  }
}

/** The database's migrations and the Queues, then cf deploy. Never prints the setup code. */
export async function deploy(ctx: Ctx, args: string[]): Promise<number> {
  const d = deployment(ctx);
  const dryRun = args.includes("--dry-run");
  if (!dryRun) {
    await migrate(ctx, d);
    // A Worker that binds a missing Queue fails to deploy.
    await ensureQueuesNamed([d.queue, d.agentQueue, ...(d.mailFrom ? [d.mailQueue] : [])], ctx.cf);
  }
  const { code } = await cfDeploy(ctx, args);
  if (code !== 0 || dryRun) return code;
  if (d.signin === "access") {
    try {
      await accessSync(ctx, d, { fromDeploy: true });
    } catch (e) {
      ctx.log(
        `${inCi(ctx.env) ? "::warning::" : ""}The Access policy was not synced: ${(e as Error).message}\nPeople invited since the last sync cannot sign in until \`bun run access sync\` succeeds.`,
      );
    }
  }
  return 0;
}

/**
 * Everything a new instance needs, in order: the settings (asked for when there is no file), the
 * database with its migrations, the bucket and the Queues, the first deploy, then the setup code,
 * printed once. Run again, it finds what exists, deploys, and makes no new code.
 */
export async function setup(ctx: Ctx, args: string[]): Promise<void> {
  const path = settingsPath(ctx.dir, ctx.env);
  const current = readSettings(path);
  if (!current && !ctx.env.TEMPRA_WORKER) {
    if (inCi(ctx.env)) throw new CliError(`No ${path}; run \`bun run setup\` on your machine.`);
    writeSettings(
      path,
      askSettings((q) => ctx.ask(q)),
    );
    ctx.log(`Wrote ${path}`);
  }
  const d = deployment(ctx);
  await requireAuth(ctx);

  ctx.log(`Setting up ${d.name}`);
  await migrate(ctx, d);
  await findOrCreateBucket(d.r2, ctx.cf);
  await ensureQueuesNamed([d.queue, d.agentQueue, ...(d.mailFrom ? [d.mailQueue] : [])], ctx.cf);

  const before = await secretNames(ctx, d.name);
  const { code, output } = await cfDeploy(ctx, args);
  if (code !== 0) throw new CliError(`cf deploy failed (exit ${code}).`);
  const url = instanceUrl(d, output);

  const owned = await claimed(ctx, d);
  if (owned) {
    ctx.log(`${d.name} is deployed and already has an owner.`);
  } else if (before?.includes("SETUP_CODE")) {
    ctx.log(
      `${d.name} is deployed. Its setup code was set by an earlier setup and is not shown again; \`bun run secrets setup-code\` sets a new one.`,
    );
  } else {
    await issueSetupCode(ctx, d, url);
  }
  if (d.signin === "access" && !d.access) {
    ctx.log(
      "Sign-in is through Cloudflare Access. Once you have claimed the instance, run `bun run access setup`, then deploy again.",
    );
  }
}

async function requireAuth(ctx: Ctx): Promise<void> {
  let ok = false;
  try {
    ok = !!(JSON.parse(await ctx.cf(["auth", "whoami"])) as { authenticated?: boolean })
      .authenticated;
  } catch {
    // Output that does not parse means cf could not report a session.
  }
  if (!ok) {
    throw new CliError(
      "Not signed in to Cloudflare. Run `bunx cf auth login`, or set CLOUDFLARE_API_TOKEN.",
    );
  }
}

// ------------------------------------------------------------------ dev

/**
 * The instance locally: `.dev.vars` made the first time (sign-in links on the page, a local setup
 * code), the migrations applied to the local database, then cf dev with no domain and no account.
 * Needs no settings file.
 */
export async function dev(ctx: Ctx, args: string[]): Promise<number> {
  const vars = join(ctx.dir, ".dev.vars");
  if (!ctx.exists(vars)) {
    const code = newSetupCode();
    ctx.writeFile(vars, `DEV_SIGNIN=1\nSETUP_CODE=${code}\n`);
    ctx.log(
      `Wrote .dev.vars. The local setup code is ${code}: claim at http://localhost:8787/claim`,
    );
  }
  // The local database (config.ts binds it by LOCAL_D1_ID under --mode local).
  await ctx.cf(["d1", "migrations", "apply", LOCAL_D1_ID, "--dir", migrationsDir(ctx)], {
    local: true,
  });
  return (await ctx.run(["bunx", "cf", "dev", "--mode", "local", ...args])).code;
}

// ------------------------------------------------------------------ secrets

/** Secrets the instance reads (worker/src/env.d.ts); others are refused as likely typos. */
export const KNOWN_SECRETS = ["ANTHROPIC_API_KEY"];

export async function secrets(ctx: Ctx, args: string[]): Promise<void> {
  const [sub = "list", name] = args;
  const d = deployment(ctx);
  if (sub === "list") {
    const names = await secretNames(ctx, d.name);
    if (names === null) throw new CliError(`${d.name} is not deployed yet: run \`bun run setup\`.`);
    ctx.log(names.length ? names.join("\n") : "(none)");
    return;
  }
  if (sub === "setup-code") {
    if (inCi(ctx.env)) {
      throw new CliError(
        "Not in CI: the setup code claims the instance, and CI logs may be public.",
      );
    }
    const owned = await claimed(ctx, d);
    if (owned) throw new CliError(`${d.name} already has an owner; a setup code would do nothing.`);
    await issueSetupCode(ctx, d, d.host ? `https://${d.host}` : null);
    return;
  }
  if (sub === "set") {
    if (!name) throw new CliError("Which secret? `tempra secrets set ANTHROPIC_API_KEY`");
    if (name === "SETUP_CODE") throw new CliError("Use `tempra secrets setup-code` for that.");
    if (!KNOWN_SECRETS.includes(name)) {
      throw new CliError(
        `Tempra reads no secret called ${name}; it knows ${KNOWN_SECRETS.join(", ")}.`,
      );
    }
    const value = (ctx.env[name] ?? ctx.ask(`${name}:`, { secret: true }) ?? "").trim();
    if (!value) throw new CliError(`No value for ${name}: set $${name} or type it when asked.`);
    await setSecret(ctx, d.name, name, value);
    ctx.log(`Set ${name} on ${d.name}.`);
    return;
  }
  throw new CliError(`Unknown: secrets ${sub}\n\n${USAGE}`);
}

// ------------------------------------------------------------------ Cloudflare Access

/**
 * Who Access lets through: every account's email and every invited one, as the Worker's own rule
 * (`mayJoin`, worker/src/accounts.ts) does; suspended accounts are left out.
 */
export const ACCESS_EMAILS_SQL =
  "SELECT email FROM users WHERE email IS NOT NULL AND suspended IS NULL UNION SELECT email FROM invites";

/** The emails Access should allow, read from the instance's D1 through Cloudflare's API. */
export async function accessEmails(api: Api, database: string): Promise<string[]> {
  const list = (await api("GET", `/d1/database?name=${encodeURIComponent(database)}`)) as {
    uuid: string;
    name: string;
  }[];
  const db = list.find((x) => x.name === database);
  if (!db) throw new CliError(`No D1 database ${database}: deploy the instance first.`);
  const results = (await api("POST", `/d1/database/${db.uuid}/query`, {
    sql: ACCESS_EMAILS_SQL,
  })) as { results?: { email?: string | null }[] }[];
  const emails = (results ?? []).flatMap((r) => r.results ?? []).map((r) => r.email ?? "");
  return policyEmails(emails.filter(Boolean));
}

/** Makes sure of the application and its email list; resolves to its team and audience tag. */
async function ensureAccess(ctx: Ctx, d: Deployment, dryRun: boolean) {
  const api = await ctx.api();
  const emails = await accessEmails(api, d.d1.name);
  if (emails.length === 0) {
    throw new CliError(
      "Nobody to let in yet: claim the instance with its setup code first (its /claim page is not behind Access).",
    );
  }
  const host = await instanceHost(api, d.name, d.host);
  const result = await ensureAccessApp(
    api,
    { worker: d.name, host, policy: { emails }, ...(d.title && { title: d.title }) },
    dryRun,
  );
  const verb = dryRun ? "Would" : "Did";
  ctx.log(
    result.changes.length
      ? `${verb}: ${result.changes.join("; ")}.`
      : `Access is as it should be for ${host}: ${emails.length} email(s) allowed.`,
  );
  return { ...result, emails };
}

async function accessSync(
  ctx: Ctx,
  d: Deployment,
  { fromDeploy = false, dryRun = false } = {},
): Promise<void> {
  if (!d.access) {
    if (fromDeploy) {
      ctx.log("Access is not set up yet: after claiming, run `bun run access setup`.");
      return;
    }
    throw new CliError("Access is not set up yet: run `bun run access setup` first.");
  }
  const { aud } = await ensureAccess(ctx, d, dryRun);
  if (aud && aud !== d.access.aud) {
    ctx.log(
      `The Access application's audience tag is ${aud}, not the one in tempra.config.json; run \`bun run access setup\` and deploy again.`,
    );
  }
}

export async function access(ctx: Ctx, args: string[]): Promise<void> {
  const [sub] = args;
  const dryRun = args.includes("--dry-run");
  const d = deployment(ctx);
  if (sub === "sync") return accessSync(ctx, d, { dryRun });
  if (sub !== "setup") throw new CliError(`Unknown: access ${sub ?? ""}\n\n${USAGE}`);

  const { team, aud } = await ensureAccess(ctx, d, dryRun);
  if (dryRun) return;
  const path = settingsPath(ctx.dir, ctx.env);
  const file = readSettings(path);
  const same = d.signin === "access" && d.access?.team === team && d.access?.aud === aud;
  if (same) {
    ctx.log("tempra.config.json already names this application.");
    return;
  }
  if (!file) {
    ctx.log(
      `No ${path} to save it in. Set TEMPRA_SIGNIN=access, TEMPRA_ACCESS_TEAM=${team} and TEMPRA_ACCESS_AUD=${aud}, then deploy.`,
    );
    return;
  }
  writeSettings(path, { ...file, signin: "access", access: { team, aud } });
  ctx.log(
    `Saved the application in ${path}. Deploy again so the Worker checks its tokens: bun run deploy`,
  );
}

/** The message for an access command run without an API token. */
export const NEEDS_TOKEN = `The access commands call Cloudflare's API with an API token: set CLOUDFLARE_API_TOKEN to one with ${PERMISSIONS} and "D1 Read" on your account (and CLOUDFLARE_ACCOUNT_ID if the token reaches more than one).`;
