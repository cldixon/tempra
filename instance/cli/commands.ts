/**
 * The `tempra` CLI's commands (TEMPRA-316; tempra-dev `service/instances.md`, Release). They run in
 * an owner's folder, the one holding `tempra.config.json`, `cloudflare.config.ts` and a dependency
 * on `@tempra/instance`; cli/tempra.ts wires them to the terminal, cf and the machine, and tests
 * wire them to stand-ins. Every command is safe to run again.
 *
 * Everything that reaches Cloudflare goes through cf, so it runs with the owner's own login
 * (`bunx cf auth login`, whose default scopes cover Workers, D1, R2, Queues, Zero Trust and Access)
 * or, in CI, with CLOUDFLARE_API_TOKEN. `tempra ci` makes that token for deploy-on-push.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Deployment,
  loadTempraConfig,
  readConfigFile,
  resolveDeployment,
  configPath as settingsPath,
  type TempraFile,
} from "../../worker/config.ts";
import {
  type Api,
  cfApi,
  ensureAccessApp,
  ensureZeroTrust,
  PERMISSIONS,
  permissionError,
  SIGN_IN_PATH,
  teamName,
  ZeroTrustByHand,
  zeroTrustByHand,
  zeroTrustTeam,
} from "../../worker/scripts/access-app.ts";
import { PROPAGATION_DELAYS_MS, workerNotYetVisible } from "../../worker/scripts/cf-retry.ts";
import {
  buckets,
  cfReason,
  d1Id,
  ensureQueuesNamed,
  findOrCreateBucket,
  findOrCreateD1,
  type Run,
} from "../../worker/scripts/cf-run.ts";
import {
  claimInstance,
  emailOk,
  instanceOwner,
  normalizeEmail,
  ownerEmailOf,
  type Sql,
} from "../../worker/src/claim-owner.ts";
import { LOCAL_D1_ID } from "../config.ts";
import { mail } from "./mail.ts";
import { destroy, logs, status, update } from "./manage.ts";
import {
  domainTaken,
  type Found,
  markBucket,
  notOurs,
  type Ownership,
  ownership,
} from "./ownership.ts";
import {
  askSettings,
  CONFIG_FILE,
  domainProblem,
  readSettings,
  workerNameProblem,
  writeSettings,
} from "./settings.ts";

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
  /**
   * A command with this terminal (cf deploy, cf dev); its output is also returned. `quiet` keeps
   * the output from the terminal (setup shows a line of its own instead, and cf's output only when
   * the command fails).
   */
  run(cmd: string[], opts?: { quiet?: boolean }): Promise<{ code: number; output: string }>;
  /** A command run quietly, `input` on its stdin (gh, git): never echoes what it is given. */
  exec(cmd: string[], opts?: { input?: string }): Promise<{ code: number; output: string }>;
  /** Asks one question; `secret` hides the answer. Null when there is no terminal. */
  ask(question: string, opts?: { secret?: boolean }): string | null;
  /**
   * Cloudflare's API for the account with CLOUDFLARE_API_TOKEN, for the calls cf has no command
   * for (the account's workers.dev subdomain); null without a token (a `cf auth login` session).
   */
  tokenApi(): Promise<Api | null>;
  /** Reads a file; null when there is none. */
  readFile(path: string): string | null;
  /** Opens a URL in the browser, where there is one; does nothing otherwise. */
  open(url: string): Promise<void>;
  /** Writes `.dev.vars` (tests keep it in memory). */
  writeFile(path: string, text: string): void;
  exists(path: string): boolean;
}

export const USAGE = `Usage: tempra <command>

Start
  setup                 Check your Cloudflare account, create what the instance needs, make you its
                        owner, set up sign-in and deploy. Asks for at most a Worker name, a domain
                        and your email; --worker, --domain ("" for workers.dev) and --email answer
                        them (TEMPRA_OWNER_EMAIL too). --subdomain <name> registers the account's
                        workers.dev subdomain when it has none (with CLOUDFLARE_API_TOKEN)
  mail setup            Send mail: onboard the instance's domain for Cloudflare Email Sending, add
                        its DNS records, then deploy (--from <address>; --signin email to sign in
                        by emailed link instead of Cloudflare Access; --dry-run only says what)
  mail off              Stop sending mail and deploy

Every day
  status                What exists, the URL, the version deployed and installed, the owner, and
                        whether Access and mail are on. Reads only
  deploy [cf flags]     Apply the database migrations, then deploy (--dry-run builds and checks only)
  update [version]      Move to the latest @tempra/instance (or that version) and deploy
  logs                  The Worker's live logs (wrangler tail)
  dev                   Run the instance locally on http://localhost:8787
  secrets [list]        List the Worker's secrets
  secrets set <NAME>    Set a secret (ANTHROPIC_API_KEY for @tempra; BRUTAL_URL and
                        BRUTAL_INGEST_KEY for agent feedback); the value from $NAME or a prompt
  secrets setup-code    Set a new setup code and print it (only while the instance has no owner)
  access setup          Make or correct the Cloudflare Access application for sign-in (setup does
                        this too); --dry-run only says what it would change
  ci                    Make a Cloudflare API token for deploy-on-push and store it as the GitHub
                        repository's CLOUDFLARE_API_TOKEN secret

The end
  destroy               Delete the instance from Cloudflare: its Worker, database, bucket, queues,
                        KV namespace and Access application. Lists them first and asks you to type
                        the Worker's name; --dry-run only lists. In CI or a script, only with
                        --yes <the Worker's name>. Leaves, and names, anything of the instance's
                        names that is not the instance's own`;

/** An error the CLI reports as one line and exit code 1. */
export class CliError extends Error {}

/** Runs one command line; resolves to the exit code. */
export async function main(argv: string[], ctx: Ctx): Promise<number> {
  const [command, ...rest] = argv;
  useAccount(ctx);
  try {
    switch (command) {
      case "setup":
        await setup(ctx, rest);
        return 0;
      case "deploy":
        return await deploy(ctx, rest);
      case "dev":
        return await dev(ctx, rest);
      case "ci":
        await ci(ctx, rest);
        return 0;
      case "secrets":
        await secrets(ctx, rest);
        return 0;
      case "access":
        await access(ctx, rest);
        return 0;
      case "mail":
        return await mail(ctx, rest);
      case "status":
        await status(ctx, rest);
        return 0;
      case "logs":
        return await logs(ctx, rest);
      case "update":
        return await update(ctx, rest);
      case "destroy":
        await destroy(ctx, rest);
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

// ------------------------------------------------------------------ settings and flags

export function settings(ctx: Ctx): TempraFile {
  try {
    return loadTempraConfig(ctx.dir, { env: ctx.env });
  } catch (e) {
    throw new CliError(`${(e as Error).message}\nRun \`bun run setup\` to write one.`);
  }
}

/**
 * Gives cf the account in the settings file, unless CLOUDFLARE_ACCOUNT_ID names one: cf then never
 * looks the account up, which a deploy-only token cannot do and a login to several cannot settle.
 */
function useAccount(ctx: Ctx): void {
  if (ctx.env.CLOUDFLARE_ACCOUNT_ID) return;
  let account: unknown;
  try {
    account = readConfigFile(ctx.dir, ctx.env)?.account;
  } catch {
    return; // The command that reads the settings says what is wrong with them.
  }
  if (typeof account === "string" && account.trim()) {
    ctx.env.CLOUDFLARE_ACCOUNT_ID = account.trim();
  }
}

/** Saves the instance's account in the settings file; false when there is no file to save it in. */
function saveAccount(ctx: Ctx, account: string): boolean {
  const path = settingsPath(ctx.dir, ctx.env);
  const file = readSettings(path);
  if (!file) return false;
  if (file.account !== account) {
    writeSettings(path, { ...file, account });
    ctx.log(`Saved the Cloudflare account's id in ${path}.`);
  }
  return true;
}

export function deployment(ctx: Ctx): Deployment {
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

/**
 * Takes `--name value` (or `--name=value`) for each of `names` out of `argv`; the rest is left in
 * order. A flag given with no value is "" (so `--domain ""` and a bare `--domain` both mean none).
 */
export function takeFlags(
  argv: string[],
  names: string[],
): { flags: Record<string, string>; rest: string[] } {
  const flags: Record<string, string> = {};
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    const name = names.find((n) => arg === `--${n}` || arg.startsWith(`--${n}=`));
    if (!name) {
      rest.push(arg);
      continue;
    }
    if (arg.includes("=")) {
      flags[name] = arg.slice(arg.indexOf("=") + 1);
    } else {
      const next = argv[i + 1];
      flags[name] = next !== undefined && !next.startsWith("--") ? next : "";
      if (next !== undefined && !next.startsWith("--")) i++;
    }
  }
  return { flags, rest };
}

// ------------------------------------------------------------------ the setup code (the fallback)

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
export async function secretNames(ctx: Ctx, worker: string): Promise<string[] | null> {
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

/**
 * Sets a secret on the Worker; a failure never repeats the value. The value goes to cf in a file
 * only this user can read (`--text @<file>`, which cf reads for any text flag), not on cf's
 * command line, where other processes on the machine could read it; the file is gone after.
 */
async function setSecret(ctx: Ctx, worker: string, name: string, value: string): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "tempra-secret-"));
  const file = join(dir, "value");
  try {
    writeFileSync(file, value, { mode: 0o600 });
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
      `@${file}`,
    ]);
  } catch (e) {
    const why = String((e as Error)?.message ?? e)
      .split(value)
      .join("…");
    throw new CliError(`Could not set ${name} on ${worker}:\n${why}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Sets a new setup code and prints it, with where to claim. Never in CI: the code claims the
 * instance and CI logs may be public, so there it says how to get one instead.
 */
async function issueSetupCode(ctx: Ctx, d: Deployment, url: string | null): Promise<void> {
  if (inCi(ctx.env)) {
    ctx.log(
      "No setup code was set here: CI logs may be public, and the code claims the instance.\nRun `bun run setup --email you@example.com` (or `bun run secrets setup-code`) on your own machine.",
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

// ------------------------------------------------------------------ the database, through cf

/** The D1 database as the claim code runs SQL (worker/src/claim-owner.ts), through cf. */
export function cfSql(api: Api, databaseId: string): Sql {
  const query = async (sql: string, params: unknown[]) => {
    const out = await api("POST", `/d1/database/${databaseId}/query`, { sql, params });
    const list = (Array.isArray(out) ? out : [out]) as {
      results?: Record<string, unknown>[];
      meta?: { changes?: number };
    }[];
    return list.at(-1) ?? {};
  };
  return {
    async all<T>(sql: string, params: unknown[]) {
      return ((await query(sql, params)).results ?? []) as T[];
    },
    async run(sql: string, params: unknown[]) {
      return (await query(sql, params)).meta?.changes ?? 0;
    },
  };
}

/** Whether the instance has an owner, from its database; null when that cannot be read. */
async function claimed(ctx: Ctx, d: Deployment): Promise<boolean | null> {
  try {
    const id = await d1Id(d.d1.name, ctx.cf);
    if (!id) return false;
    return (await instanceOwner(cfSql(cfApi(ctx.cf), id))) !== null;
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------ deploying

/** The instance's URL from cf deploy's output (a workers.dev URL), else its domain's, else null. */
export function instanceUrl(d: Deployment, deployOutput: string): string | null {
  if (d.host) return `https://${d.host}`;
  const found = deployOutput.match(/https:\/\/[a-z0-9.-]+\.workers\.dev/i);
  return found ? found[0] : null;
}

/** What `cf d1 migrations apply` printed, in one line. */
export function migrationsSummary(out: string): string {
  try {
    const list = JSON.parse(out) as unknown;
    if (Array.isArray(list)) {
      return list.length === 0
        ? "up to date"
        : `applied ${list.length} migration${list.length === 1 ? "" : "s"}`;
    }
  } catch {
    // Not JSON: cf's own words, its last line.
  }
  return out.trim().split("\n").at(-1)?.trim() || "up to date";
}

/** The D1 database (found or made), with the package's migrations applied; resolves to its id. */
async function migrate(ctx: Ctx, d: Deployment): Promise<string> {
  const id = await findOrCreateD1(d.d1.name, ctx.cf);
  const out = await ctx.cf(["d1", "migrations", "apply", id, "--dir", migrationsDir(ctx)], {
    timeoutMs: 300_000,
  });
  ctx.log(`D1 ${d.d1.name}: ${migrationsSummary(out)}`);
  return id;
}

function migrationsDir(ctx: Ctx): string {
  return join(ctx.pkgDir, "migrations");
}

/** The Queues the Worker binds: the sweep's and @tempra's, and mail's when it sends mail. */
export const queueNames = (d: Deployment) => [
  d.queue,
  d.agentQueue,
  ...(d.mailFrom ? [d.mailQueue] : []),
];

/** A package's package.json, or null. */
export function packageJson(
  ctx: Ctx,
  dir: string,
): {
  name?: string;
  version?: string;
  peerDependencies?: Record<string, string>;
  dependencies?: Record<string, string>;
} | null {
  const text = ctx.readFile(join(dir, "package.json"));
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** The installed @tempra/instance's version, or null (run from the repository, or unreadable). */
export function installedVersion(ctx: Ctx): string | null {
  const pkg = packageJson(ctx, ctx.pkgDir);
  return pkg?.name === "@tempra/instance" && pkg.version ? pkg.version : null;
}

/** cf deploy's tag for a version: what `tempra status` reads back as the version deployed. */
export const versionTag = (version: string) => `v${version}`;

/**
 * Runs cf deploy with these extra arguments, tagged with the installed version unless a tag is
 * given. The first deploy of a new Worker can upload it and then fail to attach its domain
 * because the Worker is not visible yet (10007); deploying again is safe, so that is retried for
 * about a minute. `quiet` keeps cf's output off the terminal unless the deploy fails.
 */
async function cfDeploy(
  ctx: Ctx,
  args: string[],
  { quiet = false }: { quiet?: boolean } = {},
): Promise<{ code: number; output: string }> {
  const version = installedVersion(ctx);
  const tag = version && !args.some((a) => a === "--tag" || a.startsWith("--tag="));
  const cmd = ["bunx", "cf", "deploy", ...args, ...(tag ? ["--tag", versionTag(version)] : [])];
  for (let attempt = 0; ; attempt++) {
    const result = await ctx.run(cmd, { quiet });
    const wait = PROPAGATION_DELAYS_MS[attempt];
    if (result.code === 0 || wait === undefined || !workerNotYetVisible(result.output)) {
      if (result.code !== 0 && quiet) {
        ctx.log(result.output.trim().split("\n").slice(-40).join("\n"));
      }
      if (result.code !== 0 && noSubdomain(result.output)) ctx.log(`\n${NO_SUBDOMAIN}`);
      return result;
    }
    ctx.log(`The new Worker is not visible yet; deploying again in ${wait / 1000} s`);
    await Bun.sleep(wait);
  }
}

/** Whether cf deploy failed for want of a workers.dev subdomain on the account. */
export const noSubdomain = (output: string) =>
  /register (a )?workers\.dev subdomain|no workers\.dev subdomain|workers\.dev subdomain (is )?(not|required)/i.test(
    output,
  );

const SUBDOMAIN_PAGE = "https://dash.cloudflare.com/?to=/:account/workers-and-pages";

const NO_SUBDOMAIN = `This account has no workers.dev subdomain yet. Choose one in the dashboard (${SUBDOMAIN_PAGE}: Workers & Pages, then the subdomain on the right, Change), or run setup with CLOUDFLARE_API_TOKEN set and \`--subdomain <name>\`, or give the instance a domain: \`bun run setup --domain docs.example.com\`.`;

/**
 * The database's migrations and the Queues, then cf deploy. Never prints the setup code and never
 * calls Access: who may sign in is the Worker's own rule, so an invitation needs no deploy.
 */
export async function deploy(ctx: Ctx, args: string[]): Promise<number> {
  const d = deployment(ctx);
  const dryRun = args.includes("--dry-run");
  if (!dryRun) {
    await migrate(ctx, d);
    // A Worker that binds a missing Queue fails to deploy.
    await ensureQueuesNamed(queueNames(d), ctx.cf);
  }
  const { code } = await cfDeploy(ctx, args);
  if (code !== 0 || dryRun) return code;
  if (d.signin === "access" && !d.access) {
    ctx.log("Sign-in through Cloudflare Access is not set up yet: run `bun run setup`.");
  }
  return 0;
}

// ------------------------------------------------------------------ the workers.dev subdomain

/** The account's subdomain from a Worker's workers.dev URL (`https://<worker>.<sub>.workers.dev`). */
export function subdomainFromUrl(url: string | undefined): string | null {
  const m = url?.match(/^https:\/\/[a-z0-9-]+\.([a-z0-9-]+)\.workers\.dev\/?$/i);
  return m?.[1]?.toLowerCase() ?? null;
}

/**
 * The account's workers.dev subdomain: a string, null when the account has none, undefined when
 * it cannot be told. cf has no command for it; an API token reads it (GET /workers/subdomain),
 * and with only a login, `cf workers list` gives every Worker's workers.dev URL, which holds it.
 * An account with no Worker yet cannot be told that way.
 */
export async function workersSubdomain(ctx: Ctx): Promise<string | null | undefined> {
  const api = await ctx.tokenApi();
  if (api) {
    try {
      const r = (await api("GET", "/workers/subdomain")) as { subdomain?: string } | null;
      return r?.subdomain || null;
    } catch (e) {
      if (/\b10007\b|\b404\b|not found|does not exist/i.test(String((e as Error)?.message ?? e)))
        return null;
      // Unknown: the Workers' URLs may still tell.
    }
  }
  try {
    const out = JSON.parse(await ctx.cf(["workers", "list"])) as
      | { subdomain?: { url?: string } }[]
      | { result?: { subdomain?: { url?: string } }[] };
    const list = Array.isArray(out) ? out : (out.result ?? []);
    for (const w of list) {
      const sub = subdomainFromUrl(w.subdomain?.url);
      if (sub) return sub;
    }
  } catch {
    // Not readable: unknown.
  }
  return undefined;
}

// ------------------------------------------------------------------ zones

/** The account's zone that `host` is on (most specific first), or null; its status too. */
export async function findZone(
  ctx: Ctx,
  host: string,
  accountId?: string,
): Promise<{ id: string; name: string; status?: string } | null> {
  for (const name of zoneCandidates(host)) {
    try {
      const zones = JSON.parse(
        await ctx.cf([
          "zones",
          "list",
          "--name",
          name,
          ...(accountId ? ["--account-id", accountId] : []),
        ]),
      ) as { id: string; name: string; status?: string }[];
      const zone = (Array.isArray(zones) ? zones : []).find((z) => z.name === name);
      if (zone) return zone;
    } catch {
      // Not readable as a zone of this name: try the next.
    }
  }
  return null;
}

// ------------------------------------------------------------------ setup: check first

/** What `cf auth whoami` says. */
export interface Whoami {
  authenticated?: boolean;
  email?: string;
  accounts?: { id: string; name?: string }[];
}

export async function whoami(ctx: Ctx): Promise<Whoami> {
  try {
    return JSON.parse(await ctx.cf(["auth", "whoami"])) as Whoami;
  } catch {
    // Output that does not parse means cf could not report a session.
    return {};
  }
}

/** What setup found before changing anything. */
export interface Checked {
  /** What is missing, each with the link or command that fixes it. Empty: setup can go on. */
  gaps: string[];
  /** What setup is about to create or change, for the owner to read first. */
  plan: string[];
  /** The Cloudflare login's email, when cf reports one (the owner's email's default). */
  loginEmail: string | null;
  /** The id of the account the instance is in, which setup saves in the settings file. */
  account: string | null;
  /** Whether the instance already has an owner; null when that cannot be read yet. */
  owned: boolean | null;
  /** The instance's host when it is known before deploying (a domain, or a known workers.dev). */
  host: string | null;
  /** The Zero Trust team domain, or null when setup will create the organization. */
  team: string | null;
  /** A workers.dev subdomain setup will register for the account (`--subdomain`), or null. */
  newSubdomain: string | null;
  /** Whose the resources of the instance's names are (ownership.ts); null before it is read. */
  found: Found | null;
}

/** The zones a domain could be on, most specific first: docs.acme.dev, acme.dev. */
export function zoneCandidates(domain: string): string[] {
  const parts = domain.split(".");
  const out: string[] = [];
  for (let i = 0; i <= parts.length - 2; i++) out.push(parts.slice(i).join("."));
  return out;
}

/**
 * Checks the account before anything is made, and reports every gap at once: signed in; which
 * account; the domain's zone (with a domain); R2; the Zero Trust organization (with Access
 * sign-in); the workers.dev subdomain (without a domain, when it can be read). Reads only.
 */
export async function check(
  ctx: Ctx,
  d: Deployment,
  opts: { subdomain?: string } = {},
): Promise<Checked> {
  const gaps: string[] = [];
  const plan: string[] = [];
  const result: Checked = {
    gaps,
    plan,
    loginEmail: null,
    account: null,
    owned: null,
    host: d.host ?? null,
    team: null,
    newSubdomain: null,
    found: null,
  };

  const who = await whoami(ctx);
  if (!who.authenticated) {
    gaps.push(
      "Not signed in to Cloudflare. Run `bunx cf auth login` (a browser window opens), then setup again.",
    );
    return result;
  }
  result.loginEmail = who.email ? normalizeEmail(who.email) : null;
  const accounts = who.accounts ?? [];
  const chosen = ctx.env.CLOUDFLARE_ACCOUNT_ID;
  const list = accounts.map((a) => `    export CLOUDFLARE_ACCOUNT_ID=${a.id}   # ${a.name ?? ""}`);
  if (chosen && accounts.length && !accounts.some((a) => a.id === chosen)) {
    gaps.push(
      `The instance's account, ${chosen} ("account" in ${CONFIG_FILE}, or CLOUDFLARE_ACCOUNT_ID), is not one this login reaches. It reaches:\n${list.join("\n")}`,
    );
    return result;
  }
  if (!chosen && accounts.length > 1) {
    gaps.push(
      `Your Cloudflare login reaches ${accounts.length} accounts. Pick the instance's, then run setup again:\n${list.join("\n")}`,
    );
    return result;
  }
  if (!chosen && accounts.length === 0) {
    gaps.push(
      "Your Cloudflare login reaches no account. Sign in as a member of one: `bunx cf auth login --force`.",
    );
    return result;
  }
  const account = accounts.find((a) => a.id === chosen) ?? accounts[0];
  result.account = chosen ?? account?.id ?? null;
  ctx.log(
    `Cloudflare: ${result.loginEmail ?? "signed in"}${account?.name ? `, account "${account.name}"` : ""}`,
  );

  // The domain's zone.
  let zone: Awaited<ReturnType<typeof findZone>> = null;
  if (d.host) {
    zone = await findZone(ctx, d.host, account?.id);
    if (!zone) {
      gaps.push(
        `${d.host} is not on a zone in this account. Add its domain at https://dash.cloudflare.com/?to=/:account/add-site, or set it up on workers.dev instead: \`bun run setup --domain ""\`.`,
      );
    } else if (zone.status && zone.status !== "active") {
      gaps.push(
        `The zone ${zone.name} is ${zone.status}: finish moving its nameservers to Cloudflare (https://dash.cloudflare.com/?to=/:account/${zone.name}), then run setup again.`,
      );
    }
  }

  // R2.
  try {
    await buckets(ctx.cf);
  } catch (e) {
    const why = String((e as Error)?.message ?? e);
    gaps.push(
      /10042|enable R2/i.test(why)
        ? "R2 is not enabled on this account. Enable it at https://dash.cloudflare.com/?to=/:account/r2/overview (the free allowance needs no charge), then run setup again."
        : `R2 could not be read: ${why.split("\n").find((l) => /\[\d+\]|error/i.test(l)) ?? why.split("\n")[0]}`,
    );
  }

  // Zero Trust, for Access sign-in.
  if (d.signin === "access") {
    try {
      result.team = await zeroTrustTeam(cfApi(ctx.cf));
    } catch (e) {
      gaps.push(
        permissionError(e)
          ? `Cloudflare refused to show the Zero Trust organization (${cfReason(e)}). Sign in again with \`bunx cf auth login --force\`, or give CLOUDFLARE_API_TOKEN ${PERMISSIONS}.`
          : `The Zero Trust organization could not be read (${cfReason(e)}). If the account has none yet, ${zeroTrustByHand(teamName(d.name)).replace(/^Make/, "make")}`,
      );
    }
  }

  // The workers.dev subdomain, when no domain is set.
  if (!d.host) {
    const sub = await workersSubdomain(ctx);
    if (sub === null && opts.subdomain && (await ctx.tokenApi())) {
      result.newSubdomain = opts.subdomain;
      result.host = `${d.name}.${opts.subdomain}.workers.dev`;
    } else if (sub === null) {
      gaps.push(NO_SUBDOMAIN);
    } else if (sub) {
      result.host = `${d.name}.${sub}.workers.dev`;
    }
  }

  // The instance's names: what exists of them must be this instance's, and its domain free.
  const found = await ownership(ctx, d);
  result.found = found;
  for (const x of notOurs(found)) gaps.push(takenGap(x));
  if (zone && d.host) {
    const ours = found.worker.exists && found.worker.ours === true;
    const taken = await domainTaken(ctx, d, zone.id, ours);
    if (taken) gaps.push(taken);
  }
  if (gaps.length) return result;

  // What exists, for the plan.
  const dbId = found.d1.id;
  const bucketExists = found.r2?.exists ?? false;
  result.owned = dbId ? await claimed(ctx, d) : false;
  if (result.newSubdomain) {
    plan.push(
      `register ${result.newSubdomain}.workers.dev as the account's workers.dev subdomain (every Worker on workers.dev in the account lives under it)`,
    );
  }
  plan.push(dbId ? `apply new migrations to D1 ${d.d1.name}` : `create D1 ${d.d1.name}`);
  if (!bucketExists) plan.push(`create R2 bucket ${d.r2}`);
  let queues: string[] = [];
  try {
    queues = (JSON.parse(await ctx.cf(["queues", "list"])) as { queue_name: string }[]).map(
      (q) => q.queue_name,
    );
  } catch {
    // Listed again when they are made.
  }
  const newQueues = queueNames(d).filter((q) => !queues.includes(q));
  if (newQueues.length) plan.push(`create Queues ${newQueues.join(", ")}`);
  if (d.signin === "access") {
    if (!result.team) {
      plan.push(
        `create a Zero Trust organization (free), team ${teamName(d.name)}.cloudflareaccess.com`,
      );
    }
    plan.push(
      `make or correct the Access application for ${result.host ?? `${d.name}.<workers.dev>`}${SIGN_IN_PATH} (one-time PIN; anyone may prove an email, Tempra admits only the people you invite)`,
    );
  }
  plan.push(`deploy the Worker ${d.name}${d.host ? ` on ${d.host}` : " on workers.dev"}`);
  return result;
}

/** A resource of the instance's names that is not its own, as a gap. */
function takenGap(x: Ownership): string {
  const rename =
    "choose another Worker name, which names every resource of the instance: `bun run setup --worker <another>`.";
  return x.ours === null
    ? `${capital(x.what)} exists, and whether it is this instance's could not be checked: ${x.why}. Run setup again; if it keeps failing, ${rename}`
    : `${capital(x.what)} already exists and is not this instance's: ${x.why}. Setup would ${x.what.startsWith("the Worker") ? "overwrite" : "take over"} it: ${rename}`;
}

const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

// ------------------------------------------------------------------ setup: the owner

/**
 * The owner's email: --email, else TEMPRA_OWNER_EMAIL, else asked (the Cloudflare login's email as
 * the default). Null with no terminal and none given: setup then falls back to a setup code.
 */
function ownerEmail(ctx: Ctx, given: string | undefined, loginEmail: string | null): string | null {
  const preset = given ?? ctx.env.TEMPRA_OWNER_EMAIL;
  if (preset?.trim()) {
    const email = normalizeEmail(preset);
    if (!emailOk(email)) throw new CliError(`Not an email address: ${preset}`);
    return email;
  }
  if (inCi(ctx.env)) return null;
  for (let tries = 0; tries < 4; tries++) {
    const answer = ctx.ask(
      `Your email, to own the instance and sign in with${loginEmail ? ` [${loginEmail}]` : ""}:`,
    );
    if (answer === null) return null;
    const email = normalizeEmail(answer) || loginEmail || "";
    if (emailOk(email)) return email;
    ctx.log("That does not look like an email address.");
  }
  return null;
}

// ------------------------------------------------------------------ setup: Access

/** Where an instance's Access application already is, from the audience tag in its settings. */
export async function knownHost(api: Api, d: Deployment): Promise<string | null> {
  if (!d.access?.aud) return null;
  try {
    const apps = (await api("GET", "/access/apps")) as { aud?: string; domain?: string }[];
    const app = apps.find((a) => a.aud === d.access?.aud);
    return app?.domain?.endsWith(SIGN_IN_PATH) ? app.domain.slice(0, -SIGN_IN_PATH.length) : null;
  } catch {
    return null;
  }
}

/**
 * The owner's email from the instance's database, for the Access policy; null before anyone owns
 * the instance, or when the database cannot be read yet (then the policy allows nobody, and the
 * message says to run `access setup` once there is an owner).
 */
async function ownerFromDatabase(ctx: Ctx, d: Deployment): Promise<string | null> {
  try {
    const id = await d1Id(d.d1.name, ctx.cf);
    if (!id) return null;
    return await ownerEmailOf(cfSql(cfApi(ctx.cf), id));
  } catch {
    return null;
  }
}

/**
 * Makes or corrects the Access application for `host` and saves it in tempra.config.json. Its
 * policy lets only the owner through (TEMPRA-327): `owner` when the caller knows it, else read
 * from the database.
 */
async function accessFor(
  ctx: Ctx,
  d: Deployment,
  host: string,
  dryRun = false,
  owner?: string | null,
) {
  const api = cfApi(ctx.cf);
  const { team: zeroTrust, created } = await ensureZeroTrust(
    api,
    { team: teamName(d.name), name: d.title ?? "Tempra" },
    dryRun,
  );
  if (created)
    ctx.log(`${dryRun ? "Would create" : "Created"} the Zero Trust organization ${zeroTrust}`);
  const ownerEmail = owner ?? (await ownerFromDatabase(ctx, d));
  const result = await ensureAccessApp(
    api,
    { worker: d.name, host, owner: ownerEmail, ...(d.title && { title: d.title }) },
    dryRun,
  );
  if (!ownerEmail) {
    ctx.log(
      "The instance has no owner yet, so Access lets nobody through. Once it is claimed, run `bun run access setup` so the owner can sign in with Cloudflare Access.",
    );
  }
  const verb = dryRun ? "Would" : "Did";
  ctx.log(
    result.changes.length
      ? `${verb}: ${result.changes.join("; ")}.`
      : `Access is as it should be for ${host}${SIGN_IN_PATH}.`,
  );
  if (dryRun) return result;
  saveAccess(ctx, d, result.team, result.aud);
  return result;
}

/** Saves the application's team and audience tag in tempra.config.json, when they changed. */
function saveAccess(ctx: Ctx, d: Deployment, team: string, aud: string): void {
  if (d.signin === "access" && d.access?.team === team && d.access?.aud === aud) return;
  const path = settingsPath(ctx.dir, ctx.env);
  const file = readSettings(path);
  if (!file) {
    ctx.log(
      `No ${path} to save it in. Set TEMPRA_SIGNIN=access, TEMPRA_ACCESS_TEAM=${team} and TEMPRA_ACCESS_AUD=${aud}, then deploy.`,
    );
    return;
  }
  writeSettings(path, { ...file, signin: "access", access: { team, aud } });
  ctx.log(`Saved the Access application in ${path}.`);
}

// ------------------------------------------------------------------ setup

/**
 * A new instance in one command: the settings (asked for, or from flags), a check of the account
 * that reports every gap before anything is made, then the database with its migrations, the
 * bucket and Queues, the owner written into the database (no setup code), the Access application,
 * and one deploy. Run again, it finds what exists, changes no owner and deploys. With no terminal
 * and no email given, it falls back to the setup code and /claim.
 */
export async function setup(ctx: Ctx, argv: string[]): Promise<void> {
  const { flags, rest } = takeFlags(argv, ["worker", "domain", "email", "subdomain"]);
  const subdomain = flags.subdomain?.trim().toLowerCase();
  if (subdomain !== undefined && workerNameProblem(subdomain)) {
    throw new CliError(
      `--subdomain ${subdomain}: a workers.dev subdomain is lowercase letters, digits and dashes.`,
    );
  }
  writeSettingsFromFlags(ctx, flags);
  const d = deployment(ctx);

  ctx.log(`Checking your Cloudflare account for ${d.name}`);
  const checked = await check(ctx, d, { ...(subdomain && { subdomain }) });
  if (checked.gaps.length) {
    throw new CliError(
      `Nothing was changed. Fix ${checked.gaps.length === 1 ? "this" : "these"} first:\n\n${checked.gaps.map((g) => `  - ${g}`).join("\n")}`,
    );
  }
  if (checked.account) saveAccount(ctx, checked.account);

  let email: string | null = null;
  if (checked.owned) {
    if (flags.email) ctx.log(`${d.name} already has an owner; --email changes nothing.`);
  } else {
    email = ownerEmail(ctx, flags.email, checked.loginEmail);
  }
  if (email) checked.plan.splice(checked.plan.length - 1, 0, `make ${email} the owner`);
  ctx.log(`\nAbout to:\n${checked.plan.map((p) => `  - ${p}`).join("\n")}\n`);

  // The account's workers.dev subdomain, when it has none and one was named.
  if (checked.newSubdomain) {
    const api = await ctx.tokenApi();
    try {
      await api?.("PUT", "/workers/subdomain", { subdomain: checked.newSubdomain });
    } catch (e) {
      throw new CliError(
        `Cloudflare did not register ${checked.newSubdomain}.workers.dev (${firstLine(e)}). Pick another name, or choose one in the dashboard: ${SUBDOMAIN_PAGE}.`,
      );
    }
    ctx.log(`Registered ${checked.newSubdomain}.workers.dev for the account.`);
  }

  // The resources, the migrations and the owner, before any Worker answers.
  const dbId = await migrate(ctx, d);
  await findOrCreateBucket(d.r2, ctx.cf);
  // Says the bucket is this instance's, for the next setup and for destroy (ownership.ts).
  if (!checked.found?.r2?.marked) await markBucket(ctx, d);
  await ensureQueuesNamed(queueNames(d), ctx.cf);
  let owned = checked.owned === true;
  if (email) {
    const owner = await claimInstance(cfSql(cfApi(ctx.cf), dbId), email);
    if (owner) ctx.log(`${email} owns ${d.name} (handle ${owner.handle}).`);
    else ctx.log(`${d.name} already has an owner; it is unchanged.`);
    owned = true;
  }

  // Access before the deploy, so one deploy carries the application.
  let accessReady = d.signin !== "access";
  if (d.signin === "access") {
    const host = checked.host ?? (await knownHost(cfApi(ctx.cf), d));
    if (host) {
      try {
        await accessFor(ctx, d, host, false, email);
        accessReady = true;
      } catch (e) {
        if (permissionError(e)) throw new CliError(accessRefused(e));
        if (e instanceof ZeroTrustByHand) throw new CliError(e.message);
        ctx.log(
          `The Access application could not be made before the Worker exists (${firstLine(e)}); deploying first.`,
        );
      }
    }
  }

  const before = owned ? null : await secretNames(ctx, d.name);
  ctx.log(`Deploying ${d.name} (cf's output is shown only if it fails)`);
  let deployed = await cfDeploy(ctx, rest, { quiet: true });
  if (deployed.code !== 0) throw new CliError(`cf deploy failed (exit ${deployed.code}).`);
  let url = instanceUrl(d, deployed.output) ?? (checked.host ? `https://${checked.host}` : null);

  if (!accessReady) {
    // A workers.dev host is known once the Worker is deployed: make the application, deploy again.
    const host = url ? new URL(url).host : null;
    if (!host) {
      throw new CliError(
        "The deploy printed no workers.dev address, so Access could not be set up. Choose a workers.dev subdomain in the dashboard (Workers & Pages), then run setup again.",
      );
    }
    try {
      await accessFor(ctx, d, host, false, email);
    } catch (e) {
      if (e instanceof ZeroTrustByHand) throw new CliError(e.message);
      throw new CliError(permissionError(e) ? accessRefused(e) : `Access: ${firstLine(e)}`);
    }
    ctx.log("Deploying again with the Access application");
    deployed = await cfDeploy(ctx, rest, { quiet: true });
    if (deployed.code !== 0) throw new CliError(`cf deploy failed (exit ${deployed.code}).`);
    url = instanceUrl(d, deployed.output) ?? url;
  }

  if (owned) {
    const at = url ?? `https://${d.name}.<your workers.dev subdomain>`;
    ctx.log(
      `\n${d.name} is ready. Invite people from Instance, in your account's menu; \`bun run status\` shows what was made.`,
    );
    ctx.log(
      `\nOpen ${at} and sign in${email ? ` as ${email}` : ""}${d.signin === "access" ? " (Cloudflare mails you a one-time PIN)" : ""}.`,
    );
    return;
  }
  // The fallback: no owner was given, so whoever enters the setup code on /claim becomes it.
  if (before?.includes("SETUP_CODE")) {
    ctx.log(
      `\n${d.name} is deployed. Its setup code was set by an earlier setup and is not shown again: run \`bun run setup --email you@example.com\` to become the owner, or \`bun run secrets setup-code\` for a new code.`,
    );
    return;
  }
  await issueSetupCode(ctx, d, url);
}

/** Applies --worker and --domain to the settings, writing the file when there is none. */
function writeSettingsFromFlags(ctx: Ctx, flags: Record<string, string>): void {
  const path = settingsPath(ctx.dir, ctx.env);
  const current = readSettings(path);
  const given = {
    ...(flags.worker !== undefined && { worker: flags.worker.trim().toLowerCase() }),
    ...(flags.domain !== undefined && { domain: flags.domain.trim().toLowerCase() }),
  };
  if (given.worker !== undefined) {
    const why = workerNameProblem(given.worker);
    if (why) throw new CliError(`--worker ${given.worker}: ${why}`);
  }
  if (given.domain) {
    const why = domainProblem(given.domain);
    if (why) throw new CliError(`--domain ${given.domain}: ${why}`);
  }
  if (!current && !ctx.env.TEMPRA_WORKER) {
    if (inCi(ctx.env) && given.worker === undefined) {
      throw new CliError(`No ${path}; run \`bun run setup\` on your machine, or pass --worker.`);
    }
    writeSettings(
      path,
      askSettings((q) => ctx.ask(q), {}, given),
    );
    ctx.log(`Wrote ${path}`);
    return;
  }
  if (!current) return;
  const next = {
    ...current,
    ...(given.worker !== undefined && { worker: given.worker }),
    ...(given.domain !== undefined && { domain: given.domain || null }),
  };
  if (next.worker !== current.worker || (next.domain ?? null) !== (current.domain ?? null)) {
    writeSettings(path, next);
    ctx.log(`Updated ${path}`);
  }
}

export const firstLine = (e: unknown) => String((e as Error)?.message ?? e).split("\n")[0];

function accessRefused(e: unknown): string {
  return `Cloudflare refused the Access setup (${firstLine(e)}). Sign in again with \`bunx cf auth login --force\` (its default scopes include Access), or give CLOUDFLARE_API_TOKEN ${PERMISSIONS}.`;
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

// ------------------------------------------------------------------ ci

/**
 * What `tempra deploy` needs of an API token, as the dashboard's token template names them
 * (developers.cloudflare.com/fundamentals/api/how-to/account-owned-token-template/): the Worker,
 * its KV namespace (OAuth), R2 bucket, D1 database (migrations) and Queues; Workers Routes on the
 * instance's zone with a domain (its Custom Domain). Nothing for Access (setup makes the
 * application on the owner's machine; a deploy never calls it), and nothing to read the user or
 * list accounts: the CLI gives cf the settings file's account, so cf never looks it up.
 */
export function deployPermissions(
  withDomain: boolean,
): { key: string; type: string; label: string }[] {
  return [
    { key: "workers_scripts", type: "edit", label: "Account: Workers Scripts Edit" },
    { key: "workers_kv_storage", type: "edit", label: "Account: Workers KV Storage Edit" },
    { key: "workers_r2", type: "edit", label: "Account: Workers R2 Storage Edit" },
    { key: "d1", type: "edit", label: "Account: D1 Edit" },
    { key: "queues", type: "edit", label: "Account: Queues Edit" },
    ...(withDomain
      ? [
          {
            key: "workers_routes",
            type: "edit",
            label: "Zone: Workers Routes Edit (the instance's zone only)",
          },
        ]
      : []),
  ];
}

/**
 * The dashboard's "create token" page with the permissions filled in, for one account and, with a
 * domain, one zone (a zone of null: the instance has a domain but its zone was not found, so the
 * owner picks it).
 */
export function tokenUrl(name: string, accountId: string, zone?: { id: string } | null): string {
  const keys = deployPermissions(zone !== undefined).map(({ key, type }) => ({ key, type }));
  const params = new URLSearchParams({
    permissionGroupKeys: JSON.stringify(keys),
    accountId,
    ...(zone && { zoneId: zone.id }),
    name,
  });
  return `https://dash.cloudflare.com/profile/api-tokens?${params}`;
}

/**
 * Deploy on push: opens the token page with what `tempra deploy` needs, for this account (and
 * zone) only, reads the token from a hidden prompt (never shown or logged), then stores it as
 * the GitHub repository's one secret with gh when it can; else says how. The account's id is not a
 * credential: it goes in the settings file, which is committed.
 */
export async function ci(ctx: Ctx, _args: string[]): Promise<void> {
  const d = deployment(ctx);
  const who = await whoami(ctx);
  const accounts = who.accounts ?? [];
  const accountId =
    ctx.env.CLOUDFLARE_ACCOUNT_ID ?? (accounts.length === 1 ? accounts[0]?.id : undefined);
  if (!accountId) {
    const list = accounts.map(
      (a) => `    export CLOUDFLARE_ACCOUNT_ID=${a.id}   # ${a.name ?? ""}`,
    );
    throw new CliError(
      accounts.length > 1
        ? `The token is made for one account, and your Cloudflare login reaches ${accounts.length}. Pick the instance's, then run ci again:\n${list.join("\n")}`
        : "The token is made for one account: sign in with `bunx cf auth login`, or set CLOUDFLARE_ACCOUNT_ID, then run ci again.",
    );
  }
  const accountNote = saveAccount(ctx, accountId)
    ? `Commit and push ${CONFIG_FILE} if its "account" is new: the deploy reads it.`
    : `There is no ${CONFIG_FILE} to hold the account, so also set CLOUDFLARE_ACCOUNT_ID=${accountId} in the workflow's environment.`;
  const zone = d.host ? await findZone(ctx, d.host, accountId) : undefined;
  const url = tokenUrl(`Tempra deploy (${d.name})`, accountId, zone);
  const pick =
    zone === null ? ` Pick the zone of ${d.host} under Zone Resources (it was not found).` : "";
  ctx.log(
    `Deploy on push needs a Cloudflare API token for the repository. Create one here (the permissions, the account${zone ? " and the zone" : ""} are filled in).${pick}\n\n  ${url}\n\nIt needs:\n${deployPermissions(
      !!d.host,
    )
      .map((p) => `  - ${p.label}`)
      .join("\n")}\n`,
  );
  await ctx.open(url);
  const token = ctx.ask("Paste the token (hidden):", { secret: true })?.trim() ?? "";
  if (!token) {
    throw new CliError(
      "No token given. Add it yourself as the repository secret CLOUDFLARE_API_TOKEN (GitHub: Settings, Secrets and variables, Actions).",
    );
  }
  const github = await githubRepo(ctx);
  const ghReady = github && (await ctx.exec(["gh", "auth", "status"])).code === 0;
  if (!ghReady) {
    ctx.log(
      `${github ? "gh is not signed in" : "This folder has no GitHub remote, or gh is not installed"}, so the token was not stored. In the repository's settings (Secrets and variables, Actions) add:\n  - CLOUDFLARE_API_TOKEN: the token you just made\nThen every push to main deploys. ${accountNote}`,
    );
    return;
  }
  const set = await ctx.exec(["gh", "secret", "set", "CLOUDFLARE_API_TOKEN"], { input: token });
  if (set.code !== 0) {
    throw new CliError(
      `gh could not set CLOUDFLARE_API_TOKEN:\n${set.output.split(token).join("…")}`,
    );
  }
  ctx.log(
    `Stored CLOUDFLARE_API_TOKEN in ${github}. Every push to main now deploys (.github/workflows/deploy.yml). ${accountNote}`,
  );
}

/** The folder's GitHub repository (owner/name) from its git remote, or null. */
async function githubRepo(ctx: Ctx): Promise<string | null> {
  const gh = await ctx.exec(["gh", "--version"]).catch(() => ({ code: 1, output: "" }));
  if (gh.code !== 0) return null;
  const remote = await ctx
    .exec(["git", "remote", "get-url", "origin"])
    .catch(() => ({ code: 1, output: "" }));
  if (remote.code !== 0) return null;
  const m = remote.output.trim().match(/github\.com[:/]([^/\s]+\/[^/\s]+?)(?:\.git)?$/);
  return m?.[1] ?? null;
}

// ------------------------------------------------------------------ secrets

/** Secrets the instance reads (worker/src/env.d.ts); others are refused as likely typos. */
export const KNOWN_SECRETS = ["ANTHROPIC_API_KEY", "BRUTAL_URL", "BRUTAL_INGEST_KEY"];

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
 * `access setup`: makes or corrects the Access application, whose policy lets only the owner
 * through (an older policy is converged), and saves it in tempra.config.json. `setup` does the same.
 * `access sync` is gone: invited people sign in with links and passkeys, not through Access.
 */
export async function access(ctx: Ctx, args: string[]): Promise<void> {
  const { flags, rest } = takeFlags(args, ["host"]);
  const [sub] = rest;
  const dryRun = rest.includes("--dry-run");
  if (sub === "sync") {
    ctx.log(
      "Nothing to sync: Access lets only the owner through, and invited people sign in with a link from the owner's Instance page, then a passkey. An invitation works at once.",
    );
    return;
  }
  if (sub !== "setup") throw new CliError(`Unknown: access ${sub ?? ""}\n\n${USAGE}`);
  const d = deployment(ctx);
  const api = cfApi(ctx.cf);
  let host = flags.host || d.host || (await knownHost(api, d));
  if (!host) {
    const sub = await workersSubdomain(ctx);
    if (sub) host = `${d.name}.${sub}.workers.dev`;
  }
  if (!host) {
    throw new CliError(
      `Which host? Run \`bun run setup\`, which finds it, or pass it: \`bun run access setup --host ${d.name}.<your subdomain>.workers.dev\`.`,
    );
  }
  try {
    await accessFor(ctx, d, host, dryRun);
  } catch (e) {
    if (permissionError(e)) throw new CliError(accessRefused(e));
    if (e instanceof ZeroTrustByHand) throw new CliError(e.message);
    throw new CliError(firstLine(e));
  }
  if (!dryRun) ctx.log("Deploy so the Worker checks this application's tokens: bun run deploy");
}
