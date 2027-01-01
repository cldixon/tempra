/**
 * The `tempra` CLI's commands (TEMPRA-316; tempra-dev `service/instances.md`, Release). They run in
 * an owner's folder, the one holding `tempra.config.json`, `cloudflare.config.ts` and a dependency
 * on `@tempra/instance`; cli/tempra.ts wires them to the terminal, cf and the machine, and tests
 * wire them to stand-ins. Every command is safe to run again.
 *
 * Everything that reaches Cloudflare goes through cf, so it runs with the owner's own login
 * (`bunx cf auth login`, whose default scopes cover Workers, D1, R2, Queues and Email Sending)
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
import { type Api, cfApi } from "../../worker/scripts/cf-api.ts";
import { PROPAGATION_DELAYS_MS, workerNotYetVisible } from "../../worker/scripts/cf-retry.ts";
import {
  buckets,
  d1Id,
  ensureQueuesNamed,
  findOrCreateBucket,
  findOrCreateD1,
  type Run,
} from "../../worker/scripts/cf-run.ts";
import {
  claimInstance,
  createOwnerLink,
  emailOk,
  instanceOwner,
  normalizeEmail,
  OWNER_LINK_MINUTES,
  type Sql,
} from "../../worker/src/claim-owner.ts";
import { LOCAL_D1_ID } from "../config.ts";
import { accessNote, applyMail, type MailPlan, mail, planMail, senderFor } from "./mail.ts";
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
  DOMAIN_NEEDED,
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
   * for (which Worker holds a domain); null without a token (a `cf auth login` session).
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
  setup                 Check your Cloudflare account, create what the instance needs, set up the
                        email people sign in with, make you its owner, deploy, and print your
                        first sign-in link. Asks for at most a Worker name, a domain and your
                        email; --worker, --domain and --email answer them (TEMPRA_OWNER_EMAIL
                        too). --from <address> picks the address mail comes from. Needs Workers
                        Paid and a domain in your Cloudflare account
  sign-in-link          Print a one-time sign-in link for the owner, for when email does not arrive
  mail setup            Correct the domain's email sending, or change its address (--from
                        <address>), then deploy; --dry-run only says what it would do

Every day
  status                What exists, the URL, the version deployed and installed, the owner, and
                        where sign-in mail comes from. Reads only
  deploy [cf flags]     Apply the database migrations, then deploy (--dry-run builds and checks only)
  update [version]      Move to the latest @tempra/instance (or that version) and deploy
  logs                  The Worker's live logs (wrangler tail)
  dev                   Run the instance locally on http://localhost:8787
  secrets [list]        List the Worker's secrets
  secrets set <NAME>    Set a secret (ANTHROPIC_API_KEY for @tempra; BRUTAL_URL and
                        BRUTAL_INGEST_KEY for agent feedback); the value from $NAME or a prompt
  secrets setup-code    Set a new setup code and print it (only while the instance has no owner)
  ci                    Make a Cloudflare API token for deploy-on-push and store it as the GitHub
                        repository's CLOUDFLARE_API_TOKEN secret

The end
  destroy               Delete the instance from Cloudflare: its Worker, database, bucket, queues,
                        and KV namespace. Lists them first and asks you to type the Worker's name;
                        --dry-run only lists. In CI or a script, only with --yes <the Worker's
                        name>. Leaves, and names, anything of the instance's names that is not
                        the instance's own`;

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
      case "sign-in-link":
        await signInLink(ctx);
        return 0;
      case "access":
        throw new CliError(
          "Sign-in no longer uses Cloudflare Access: everyone signs in by email, which `bun run setup` sets up.",
        );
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
  const claimAt = url ? `${url}/claim` : "/claim on your instance";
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

/** The instance's URL: its domain's; null for an older instance with none. */
export const instanceUrl = (d: Deployment) => (d.host ? `https://${d.host}` : null);

/**
 * Refuses to deploy an instance nobody could sign in to: people sign in with a link mailed from
 * it, which takes a domain and a sending address. One made when sign-in was Cloudflare Access's
 * may have neither, so updating it stops here, with its running version left as it is.
 */
function requireMail(d: Deployment): void {
  if (d.host && d.mailFrom) return;
  const fix = d.host
    ? "Run `bun run setup`, which sets it up and deploys."
    : "Give the instance a domain in your Cloudflare account, which sets up email too: `bun run setup --domain docs.example.com`.";
  throw new CliError(
    `Not deployed: people sign in to Tempra by email, and ${d.name} has no ${d.host ? "address to send it from" : "domain to send it from"}. ${fix} What is running now is unchanged.`,
  );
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
      return result;
    }
    ctx.log(`The new Worker is not visible yet; deploying again in ${wait / 1000} s`);
    await Bun.sleep(wait);
  }
}

/**
 * The database's migrations and the Queues, then cf deploy. Never prints a setup code or a sign-in
 * link: who may sign in is the Worker's own rule, so an invitation needs no deploy.
 */
export async function deploy(ctx: Ctx, args: string[]): Promise<number> {
  const d = deployment(ctx);
  requireMail(d);
  const dryRun = args.includes("--dry-run");
  if (!dryRun) {
    await migrate(ctx, d);
    // A Worker that binds a missing Queue fails to deploy.
    await ensureQueuesNamed(queueNames(d), ctx.cf);
  }
  const { code } = await cfDeploy(ctx, args);
  // `setup` and `mail setup` drop the old key; a plain deploy or update leaves the file alone.
  const file = dryRun ? null : readSettings(settingsPath(ctx.dir, ctx.env));
  if (code === 0 && file && "access" in file) {
    ctx.log(`${accessNote(d)} Then remove "signin" and "access" from ${CONFIG_FILE}.`);
  }
  return code;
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
  /** What the sending domain has and needs (mail.ts); null before it is read. */
  mail: MailPlan | null;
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
 * account; the domain's zone, and the sending domain's; R2; whose the instance's names are. `d` has
 * the address mail will come from (`mailFrom`). Reads only.
 */
export async function check(ctx: Ctx, d: Deployment): Promise<Checked> {
  const gaps: string[] = [];
  const plan: string[] = [];
  const result: Checked = {
    gaps,
    plan,
    loginEmail: null,
    account: null,
    owned: null,
    mail: null,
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
  if (!d.host) {
    gaps.push(
      `${d.name} has no domain. People sign in by email, which Cloudflare sends only from a domain in your account: \`bun run setup --domain docs.example.com\`.`,
    );
  } else {
    zone = await findZone(ctx, d.host, account?.id);
    if (!zone) {
      gaps.push(
        `${d.host} is not on a zone in this account. Add its domain at https://dash.cloudflare.com/?to=/:account/add-site.`,
      );
    } else if (zone.status && zone.status !== "active") {
      gaps.push(
        `The zone ${zone.name} is ${zone.status}: finish moving its nameservers to Cloudflare (https://dash.cloudflare.com/?to=/:account/${zone.name}), then run setup again.`,
      );
    } else if (d.mailFrom) {
      // The sending domain, usually on the same zone.
      const mail = await planMail(ctx, d.mailFrom);
      if (typeof mail === "string") gaps.push(mail);
      else result.mail = mail;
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
  plan.push(...(result.mail?.todo ?? []));
  plan.push(`deploy the Worker ${d.name} on ${d.host}`);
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

// ------------------------------------------------------------------ setup: the plan

const PLANS_PAGE = "https://dash.cloudflare.com/?to=/:account/workers/plans";

/** Whether the account is on Workers Paid, from its subscriptions; null when that cannot be told. */
async function onWorkersPaid(ctx: Ctx): Promise<true | null> {
  try {
    const list = JSON.parse(await ctx.cf(["accounts", "subscriptions", "get"])) as {
      rate_plan?: { id?: string };
    }[];
    // Another plan may include Workers under a name not known here, so its absence proves nothing.
    return list.some((s) => s.rate_plan?.id === "workers_paid") ? true : null;
  } catch {
    return null; // A login may not read billing.
  }
}

/**
 * Before a new instance is made: it needs Workers Paid, since on Workers Free Cloudflare mails only
 * addresses verified in the account, so invited people could not sign in. Asked only when the
 * account's subscriptions do not say so; with no terminal it is said, not asked.
 */
async function confirmPaid(ctx: Ctx): Promise<void> {
  if (await onWorkersPaid(ctx)) return;
  const why =
    "Tempra needs Workers Paid (from $5 a month): on Workers Free, Cloudflare does not deliver sign-in email to the people you invite.";
  const answer = inCi(ctx.env)
    ? null
    : ctx.ask(`${why} Is this Cloudflare account on Workers Paid? [y/N]:`);
  if (answer === null) {
    ctx.log(`${why} Check yours at ${PLANS_PAGE}.`);
    return;
  }
  if (/^y(es)?$/i.test(answer.trim())) return;
  throw new CliError(
    `Nothing was changed. Choose Workers Paid at ${PLANS_PAGE}, then run setup again.`,
  );
}

// ------------------------------------------------------------------ the owner's sign-in link

/** A new one-time sign-in link for the owner, from the instance's database; null with no owner. */
async function ownerLink(
  ctx: Ctx,
  dbId: string,
  url: string,
): Promise<{ email: string; link: string } | null> {
  const made = await createOwnerLink(cfSql(cfApi(ctx.cf), dbId));
  return made && { email: made.email, link: `${url}/sign-in/link?t=${made.secret}` };
}

/**
 * `sign-in-link`: a way in for the owner when sign-in mail does not arrive. Whoever can run it can
 * already change the instance's database, so it gives no one anything new; never in CI, where
 * logs may be public.
 */
async function signInLink(ctx: Ctx): Promise<void> {
  if (inCi(ctx.env)) {
    throw new CliError("Not in CI: the link signs in as the owner, and CI logs may be public.");
  }
  const d = deployment(ctx);
  const url = instanceUrl(d);
  if (!url) throw new CliError(`${d.name} has no domain yet: \`bun run setup --domain <yours>\`.`);
  const id = await d1Id(d.d1.name, ctx.cf);
  const made = id ? await ownerLink(ctx, id, url) : null;
  if (!made) throw new CliError(`${d.name} has no owner yet: run \`bun run setup\`.`);
  ctx.log(
    `This link signs you in as ${made.email}, the owner. It works once, within ${OWNER_LINK_MINUTES} minutes:\n\n  ${made.link}\n`,
  );
}

// ------------------------------------------------------------------ setup

/**
 * A new instance in one command: the settings (asked for, or from flags), a check of the account
 * that reports every gap before anything is made, then the database with its migrations, the
 * bucket and Queues, the owner written into the database (no setup code), the sending domain, one
 * deploy, and the owner's first sign-in link, so getting in does not wait on mail. Run again, it
 * finds what exists, changes no owner and deploys. With no terminal and no email given, it falls
 * back to the setup code and /claim.
 */
export async function setup(ctx: Ctx, argv: string[]): Promise<void> {
  const { flags, rest } = takeFlags(argv, ["worker", "domain", "email", "from"]);
  writeSettingsFromFlags(ctx, flags);
  const set = deployment(ctx);
  const from = senderFor(set, flags.from);
  const d: Deployment = { ...set, ...(from && { mailFrom: from }) };

  ctx.log(`Checking your Cloudflare account for ${d.name}`);
  const checked = await check(ctx, d);
  if (checked.gaps.length) {
    throw new CliError(
      `Nothing was changed. Fix ${checked.gaps.length === 1 ? "this" : "these"} first:\n\n${checked.gaps.map((g) => `  - ${g}`).join("\n")}`,
    );
  }
  if (!checked.owned) await confirmPaid(ctx);
  if (checked.account) saveAccount(ctx, checked.account);

  let email: string | null = null;
  if (checked.owned) {
    if (flags.email) ctx.log(`${d.name} already has an owner; --email changes nothing.`);
  } else {
    email = ownerEmail(ctx, flags.email, checked.loginEmail);
  }
  if (email) checked.plan.splice(checked.plan.length - 1, 0, `make ${email} the owner`);
  ctx.log(`\nAbout to:\n${checked.plan.map((p) => `  - ${p}`).join("\n")}\n`);

  // The resources, the migrations and the owner, before any Worker answers.
  const dbId = await migrate(ctx, d);
  await findOrCreateBucket(d.r2, ctx.cf);
  // Says the bucket is this instance's, for the next setup and for destroy (ownership.ts).
  if (!checked.found?.r2?.marked) await markBucket(ctx, d);
  await ensureQueuesNamed(queueNames(d), ctx.cf);
  let owned = checked.owned === true;
  // Nobody has signed in yet: the owner is new, or an earlier setup stopped before deploying.
  const first = !owned || checked.found?.worker.exists === false;
  if (email) {
    const owner = await claimInstance(cfSql(cfApi(ctx.cf), dbId), email);
    if (owner) ctx.log(`${email} owns ${d.name} (handle ${owner.handle}).`);
    else ctx.log(`${d.name} already has an owner; it is unchanged.`);
    owned = true;
  }

  // Mail before the deploy, so the one deploy carries it.
  if (checked.mail) await applyMail(ctx, d, checked.mail);

  const before = owned ? null : await secretNames(ctx, d.name);
  ctx.log(`Deploying ${d.name} (cf's output is shown only if it fails)`);
  const deployed = await cfDeploy(ctx, rest, { quiet: true });
  if (deployed.code !== 0) throw new CliError(`cf deploy failed (exit ${deployed.code}).`);
  const url = instanceUrl(d) ?? "";

  if (owned) {
    ctx.log(
      `\n${d.name} is ready. Invite people from Instance, in your account's menu; \`bun run status\` shows what was made.`,
    );
    const made = first && !inCi(ctx.env) ? await ownerLink(ctx, dbId, url) : null;
    ctx.log(
      made
        ? `\nSign in as ${made.email} with this link. It works once, within ${OWNER_LINK_MINUTES} minutes (a new domain can take a few to answer):\n\n  ${made.link}\n\nAfter that, open ${url} and sign in with your email. If mail ever fails, \`bunx tempra sign-in-link\` prints a new link.`
        : `\nOpen ${url} and sign in${email ? ` as ${email}` : ""} with your email. If mail does not arrive, \`bunx tempra sign-in-link\` prints a link.`,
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
  if (flags.domain !== undefined && !flags.domain.trim()) {
    throw new CliError(`--domain: ${DOMAIN_NEEDED}`);
  }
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
    try {
      writeSettings(
        path,
        askSettings((q) => ctx.ask(q), {}, given),
      );
    } catch (e) {
      throw new CliError(firstLine(e));
    }
    ctx.log(`Wrote ${path}`);
    return;
  }
  if (!current) return;
  const next = {
    ...current,
    ...(given.worker !== undefined && { worker: given.worker }),
    ...(given.domain !== undefined && { domain: given.domain }),
  };
  if (next.worker !== current.worker || (next.domain ?? null) !== (current.domain ?? null)) {
    writeSettings(path, next);
    ctx.log(`Updated ${path}`);
  }
}

export const firstLine = (e: unknown) => String((e as Error)?.message ?? e).split("\n")[0] ?? "";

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
 * instance's zone with a domain (its Custom Domain). Nothing for email (setup onboards the sending
 * domain on the owner's machine; a deploy never does), and nothing to read the user or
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
