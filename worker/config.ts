import { bindings, defineConfig, triggers, exports as workerExports } from "cf/config";

/**
 * Tempra's Worker as cf config, built from settings (TEMPRA-243). Every deployment is an instance:
 * one Worker on one Cloudflare account, its resources named after the Worker unless the settings
 * name them. Two callers:
 *
 * - An instance repo (a `tempra.config.json` and a dependency on the published package) calls
 *   `defineTempraInstance({ dir })` from its own `cloudflare.config.ts`: the settings come from that
 *   file, then `TEMPRA_*` environment variables (for CI). It has no modes: `cf deploy` deploys the
 *   instance, and `--mode local` is local dev (no domain, no service bindings).
 * - This repository's `cloudflare.config.ts` calls `defineTempra` with a function of `--mode` that
 *   picks one of the operator's three deployments (production, staging, a PR's preview), each a
 *   full set of settings with its resources' names and ids spelled out, so their config stays
 *   exactly what it was before instances. No mode there is local dev, as before.
 *
 * Free of Worker code imports: cf evaluates it, and scripts and tests import it under bun.
 */

export type Signin = "access" | "email";

/**
 * The Cloudflare Access application that proves who signs in when `signin` is "access"
 * (TEMPRA-246): its team domain (`<team>.cloudflareaccess.com`, the tokens' issuer; the bare team
 * name is accepted) and its audience tag. scripts/access-app.ts makes the application and returns
 * both. Neither is a secret: every token Access sends carries them.
 */
export interface AccessSettings {
  team: string;
  aud: string;
}

/** Where an instance's mail comes from. */
export interface MailSettings {
  /** The sending address, such as `noreply@mail.docs.example.com`. */
  from: string;
}

/** An instance's `tempra.config.json`. */
export interface TempraFile {
  /** The Worker's name; also names every resource the instance makes. */
  worker: string;
  /**
   * The id of the Cloudflare account the instance is in (`tempra setup` and `tempra ci` write it).
   * Not a credential. The CLI passes it to cf as CLOUDFLARE_ACCOUNT_ID, which wins when it is set,
   * so a deploy-only token, which cannot look the account up, is all CI needs.
   */
  account?: string;
  /** A custom domain on a zone in the same account. Without one, workers.dev serves the instance. */
  domain?: string | null;
  /** The instance's name for people. Read and typed; the Worker binds no title yet. */
  title?: string;
  /**
   * How people sign in (TEMPRA-246): "email" (links mailed from the instance, the default) or
   * "access" (Cloudflare Access at one path, `/sign-in/access`; `access` names the application).
   */
  signin?: Signin;
  /** The Access application, when `signin` is "access". */
  access?: AccessSettings;
  /**
   * Mail (TEMPRA-245): the address the instance sends from, on a domain onboarded for Cloudflare
   * Email Sending (`tempra mail setup` does it). With it the Worker binds EMAIL, MAIL_QUEUE and the
   * 5-minute cron; without it no mail is sent. `mailFrom`, the operator's own setting, wins.
   */
  mail?: MailSettings;
  /**
   * Whether the instance runs the diagram render Worker (TEMPRA-245): true binds RENDER to
   * `renderWorker` outside local dev; without it there is no RENDER, and the app still draws
   * diagrams in the browser. Deploying the render Worker itself is TEMPRA-324.
   */
  render?: boolean;
}

/** Everything `defineTempra` takes: the file's settings, plus what the operator's deployments set. */
export interface TempraSettings extends TempraFile {
  /** Local dev (`cf dev`, types, dry runs): no domain, no RENDER, origin localhost. */
  local?: boolean;
  /** The Worker's entrypoint, relative to the config's directory; src/index.ts unless set. */
  entrypoint?: string;
  /** The render Worker's name (render/); `<worker>-render` unless set. */
  renderWorker?: string;
  /** Former hosts kept attached (TEMPRA-276, src/hosts.ts). */
  aliases?: string[];
  /** Hosts that only redirect to the domain with a 301 (www). */
  redirects?: string[];
  /**
   * The account database. `<worker>-accounts` unless set. Without an id, cf finds the database by
   * name, or creates it, when it deploys (see `resolveDeployment`).
   */
  d1?: { name?: string; id?: string };
  readReplication?: "auto" | "disabled";
  /** The blobs bucket; `<worker>-blobs` unless set. cf finds or creates it by name. */
  r2?: string;
  /**
   * The OAuth KV namespace's id. A KV binding has no name in cf, only an id: without one, cf
   * creates a namespace titled `<worker>-oauth-kv` on the first deploy and keeps it on later ones
   * (scripts/cf.ts `findOrCreateKv` finds or makes the same one by title).
   */
  kv?: string;
  /** The three Queues; `<worker>-sweep`, `-agent`, `-mail` unless set. cf finds or creates them. */
  queues?: { sweep?: string; agent?: string; mail?: string };
  /**
   * The address mail comes from (Cloudflare Email Service). None: no EMAIL, no MAIL_QUEUE and no
   * 5-minute cron (TEMPRA-245); invitations and notifications stay in the app.
   */
  mailFrom?: string;
  inboundMail?: { zone: string; routes: { address: string; to: "operator" }[] };
  edgeRules?: { zone: string };
  /** Rate-limit namespace ids; derived from the Worker's name unless set (`limiterNamespaces`). */
  limiters?: { write: string; request: string; session: string };
  /** False: no daily sweep and digest. */
  cron?: false;
  /** The @tempra/instance version (instance/config.ts), bound as TEMPRA_VERSION for agent feedback. */
  version?: string;
}

/**
 * A deployment with every name resolved: what scripts read (scripts/cf.ts, admin.ts),
 * render/ reads, and what `workerConfig` builds the Worker from.
 */
export interface Deployment {
  name: string;
  title?: string;
  signin?: Signin;
  /** The Access application, its team as a full domain. */
  access?: AccessSettings;
  /** Whether RENDER is bound (TempraFile.render), outside local dev. */
  renders?: boolean;
  /** The diagram render Worker this deployment binds to as RENDER (TEMPRA-165, render/). */
  render: string;
  /** The custom domain that serves everything. Unset: workers.dev. */
  host?: string;
  aliases?: string[];
  redirects?: string[];
  /** No id: bound by name, found or created by cf. */
  d1: { name: string; id?: string };
  readReplication?: "auto" | "disabled";
  r2: string;
  /** No id: cf creates or inherits the namespace. */
  kv?: string;
  queue: string;
  agentQueue: string;
  mailQueue: string;
  mailFrom?: string;
  inboundMail?: { zone: string; routes: { address: string; to: "operator" }[] };
  edgeRules?: { zone: string };
  limiters: { write: string; request: string; session: string };
  cron?: false;
  version?: string;
}

/**
 * SESSION_LIMITER's limit; scripts/gate.ts measures the app against it. Kept here, not in Worker
 * code, because the config must not import the Worker.
 */
export const SESSION_REQUESTS_PER_MINUTE = 2400;

/** Compatibility settings the app's Workers share (render/ too). */
export const COMPATIBILITY = {
  compatibilityDate: "2026-09-01",
  // global_fetch_strictly_public: outbound fetch cannot reach private addresses; required for
  // OAuth Client ID Metadata Documents (the Worker fetches a URL an MCP client names).
  compatibilityFlags: ["nodejs_compat", "global_fetch_strictly_public"],
  observability: { enabled: true },
};

/** 32-bit FNV-1a of a string's UTF-16 code units. */
function fnv1a(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

/** Slots in the derived range: each Worker name gets one block of four ids. */
const LIMITER_SLOTS = 100_000_000;
const LIMITER_BASE = 10_000_000;

/**
 * An instance's three rate-limit namespace ids, from its Worker's name. Namespaces are account-wide
 * positive integers, so two instances on one account must not share one (they would share
 * counters, TEMPRA-76). The name's hash picks one of 100,000,000 blocks of four ids from 10,000,000
 * up (the fourth is spare), so blocks never overlap, names collide only when their hashes fall in
 * one block, and every id stays clear of the operator's hand-picked 1001 to 3003 and under 2^31.
 */
export function limiterNamespaces(worker: string): {
  write: string;
  request: string;
  session: string;
} {
  const base = LIMITER_BASE + (fnv1a(worker) % LIMITER_SLOTS) * 4;
  return { write: String(base), request: String(base + 1), session: String(base + 2) };
}

const ACCESS_DOMAIN = ".cloudflareaccess.com";

/**
 * The Access settings checked and the team made a full domain (`acme` or
 * `acme.cloudflareaccess.com` alike give `acme.cloudflareaccess.com`); none for none.
 */
export function resolveAccess(a: Partial<AccessSettings> | undefined): AccessSettings | undefined {
  if (!a) return undefined;
  const team = (a.team ?? "").trim().toLowerCase();
  const aud = (a.aud ?? "").trim();
  if (!team && !aud) return undefined;
  const name = team.endsWith(ACCESS_DOMAIN) ? team.slice(0, -ACCESS_DOMAIN.length) : team;
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(name)) {
    throw new Error(`access.team must be a Zero Trust team name, not ${JSON.stringify(a.team)}`);
  }
  if (!/^[A-Za-z0-9]+$/.test(aud)) {
    throw new Error(`access.aud must be the Access application's audience tag`);
  }
  return { team: `${name}${ACCESS_DOMAIN}`, aud };
}

/** Settings with every resource named: the given names, else ones made from the Worker's. */
export function resolveDeployment(s: TempraSettings): Deployment {
  const w = s.worker;
  if (!w || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(w)) {
    throw new Error(`Not a Worker name: ${w || "(unset)"} (lowercase letters, digits and dashes)`);
  }
  if (s.signin !== undefined && s.signin !== "access" && s.signin !== "email") {
    throw new Error(`signin must be "access" or "email", not ${JSON.stringify(s.signin)}`);
  }
  const access = resolveAccess(s.access);
  const mailFrom = s.mailFrom || s.mail?.from || undefined;
  if (mailFrom !== undefined && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(mailFrom)) {
    throw new Error(`mail.from must be an email address, not ${JSON.stringify(mailFrom)}`);
  }
  return {
    name: w,
    ...(s.title !== undefined && { title: s.title }),
    ...(s.signin !== undefined && { signin: s.signin }),
    ...(access && { access }),
    renders: s.render ?? false,
    render: s.renderWorker ?? `${w}-render`,
    ...(s.domain && { host: s.domain }),
    ...(s.aliases && { aliases: s.aliases }),
    ...(s.redirects && { redirects: s.redirects }),
    d1: {
      name: s.d1?.name ?? `${w}-accounts`,
      ...(s.d1?.id !== undefined && { id: s.d1.id }),
    },
    ...(s.readReplication && { readReplication: s.readReplication }),
    r2: s.r2 ?? `${w}-blobs`,
    ...(s.kv !== undefined && { kv: s.kv }),
    queue: s.queues?.sweep ?? `${w}-sweep`,
    agentQueue: s.queues?.agent ?? `${w}-agent`,
    mailQueue: s.queues?.mail ?? `${w}-mail`,
    ...(mailFrom && { mailFrom }),
    ...(s.inboundMail && { inboundMail: s.inboundMail }),
    ...(s.edgeRules && { edgeRules: s.edgeRules }),
    limiters: s.limiters ?? limiterNamespaces(w),
    ...(s.cron === false && { cron: false as const }),
    ...(s.version && { version: s.version }),
  };
}

/** The cf `worker` for a resolved deployment. */
export function workerConfig(
  d: Deployment,
  { local = false, entrypoint = "src/index.ts" }: { local?: boolean; entrypoint?: string } = {},
) {
  const host = local ? undefined : d.host;
  return {
    name: d.name,
    entrypoint,
    ...COMPATIBILITY,

    // The static files (TEMPRA-174): the app's bundle under /_app/, the design stylesheet and
    // fonts under /_design/, /favicon.svg, written by the app's build (app/build.ts) with a
    // `_headers` file; the directory is `assetsDirectory` in wrangler.config.ts. Cloudflare
    // serves a request that matches a file before the Worker runs, so they are neither in the
    // Worker's script nor counted or limited by it; anything else reaches the Worker.
    assets: { htmlHandling: "none" as const, notFoundHandling: "none" as const },

    // The deployment's host, its aliases and its redirects (TEMPRA-276, src/hosts.ts). With a
    // host, no workers.dev, so no other origin; without one (an instance with no domain, as
    // igloo does), workers.dev is the Worker's only route, so it is on. Local dev attaches
    // nothing. In CI, cf deploy takes over a domain another Worker holds.
    domains: host ? [host, ...(d.aliases ?? []), ...(d.redirects ?? [])] : [],
    workersDev: !local && !d.host,
    // Never a version's own workers.dev URL (`<version>-<name>.<subdomain>.workers.dev`): left
    // unset, the account's setting decides, and a preview URL is another origin into the Worker.
    previewUrls: false,

    // The daily blob sweep, operator digest and people's digests (v2 spec: A3), after the
    // libraries' 03:00 exports; every 5 minutes, batched notification mail (TEMPRA-74). The
    // Worker tells them apart by schedule (src/index.ts).
    // Mail's cron and queue come only with a sending address (TEMPRA-245).
    triggers: [
      ...(d.cron === false
        ? []
        : [
            triggers.scheduled({ schedule: "30 4 * * *" }),
            ...(d.mailFrom ? [triggers.scheduled({ schedule: "*/5 * * * *" })] : []),
          ]),
      // The blob sweep's fan-out (TEMPRA-81). No dead-letter queue: a message that runs out of
      // retries leaves its state in D1 (a library uncounted or pending, a listing or scan
      // cursor), and the next day's cron sends it again.
      triggers.queue({ name: d.queue, maxBatchSize: 10, maxRetries: 3, retryDelay: 60 }),
      // The managed agent's turns (TEMPRA-222), one at a time and at once: a person waits on
      // each. A failed turn is retried once, then says in its thread that it could not answer.
      // No dead-letter queue.
      triggers.queue({
        name: d.agentQueue,
        maxBatchSize: 1,
        maxBatchTimeout: 0,
        maxRetries: 1,
        retryDelay: 5,
      }),
      // Outgoing mail (TEMPRA-89): batches of up to 10 sent one after another, at most two
      // consumers at once, so a burst is paced under Email Service's rate limit. A transient
      // failure is retried with backoff (the consumer sets each delay: 30 s, 2, 8, 15 minutes);
      // the last failure is counted for the operator's digest. No dead-letter queue.
      ...(d.mailFrom
        ? [
            triggers.queue({
              name: d.mailQueue,
              maxBatchSize: 10,
              maxBatchTimeout: 1,
              maxConcurrency: 2,
              maxRetries: 4,
              retryDelay: 30,
            }),
          ]
        : []),
    ],

    // One SQLite-backed Durable Object per library (spec: Backend architecture). Declared as an
    // export; this replaces Wrangler's `migrations` history (its v1 created the same class).
    // One more per account (TEMPRA-80): leases on its open change-feed sockets, for the
    // per-account cap; it holds no sockets and sleeps between connects.
    exports: {
      Library: workerExports.durableObject({ storage: "sqlite" }),
      AccountFeeds: workerExports.durableObject({ storage: "sqlite" }),
    },

    env: {
      // Bound by Worker name, which cf/config cannot type; src/index.ts types the stub.
      LIBRARY: bindings.durableObject({ worker: d.name, exportName: "Library" }),
      ACCOUNT_FEEDS: bindings.durableObject({ worker: d.name, exportName: "AccountFeeds" }),

      // Account layer (users, libraries, tokens, sessions); migrations in ./migrations. Without
      // an id, cf deploy connects to the database of that name, or creates it.
      DB: bindings.d1(d.d1.id ? { name: d.d1.name, id: d.d1.id } : { name: d.d1.name }),

      // Attachment blobs (blobs/<sha256>), exports and restore records. cf finds or creates it.
      BLOBS: bindings.r2({ name: d.r2 }),

      // The blob sweep's Queue: this Worker sends and consumes (src/index.ts queue()).
      SWEEP_QUEUE: bindings.queue({ name: d.queue }),
      // The managed agent's Queue (TEMPRA-222): comments that ask @tempra send, the Worker
      // consumes (src/index.ts queue(), by the batch's queue name).
      AGENT_QUEUE: bindings.queue({ name: d.agentQueue }),
      // Outgoing mail (TEMPRA-89, src/mail-queue.ts): producers send, the Worker consumes. Only
      // with EMAIL (TEMPRA-245).
      ...(d.mailFrom ? { MAIL_QUEUE: bindings.queue({ name: d.mailQueue }) } : {}),

      // Cloudflare Images (TEMPRA-153, images.ts): attachments scaled for models and readers,
      // cached in BLOBS under variants/. No resource to create; the account needs the Images
      // product enabled. Locally cf dev transforms with its own stand-in.
      IMAGES: bindings.images(),

      // OAuth clients and grants for MCP apps (Cloudflare's OAuth provider library). Without an
      // id, cf creates the namespace on the first deploy and inherits it after.
      OAUTH_KV: bindings.kv(d.kv ? { id: d.kv } : {}),

      // Nightly exports (exports/<library id>/<date>/) older than this are deleted; the newest stays.
      EXPORT_RETENTION_DAYS: bindings.text("30"),

      // How people sign in (TEMPRA-246, src/access-signin.ts): "email" or "access", and for
      // "access" the Access application's team domain and audience tag ("" for none). Not secrets.
      SIGNIN: bindings.text(d.signin ?? "email"),
      ACCESS_TEAM: bindings.text(d.access?.team ?? ""),
      ACCESS_AUD: bindings.text(d.access?.aud ?? ""),

      // Storage per library, SQLite plus attachments: the default until the instance's owner
      // sets one on the Instance page (tempra-dev service/limits; limits.ts StorageLimit).
      LIBRARY_STORAGE_MB: bindings.text("100"),

      // Per-minute limits (v2 spec: Limits): writes per account, requests per token or app. The
      // per-account numbers in limits.ts match; overrides above them need a separate limiter.
      WRITE_LIMITER: bindings.rateLimit({
        namespace: d.limiters.write,
        simple: { limit: 60, period: 60 },
      }),
      REQUEST_LIMITER: bindings.rateLimit({
        namespace: d.limiters.request,
        simple: { limit: 600, period: 60 },
      }),
      // Requests per browser session (TEMPRA-80): every page, API call and feed upgrade made
      // with the session cookie, set well above what the app does while someone reads fast
      // (the gate checks a busy browse stays under a quarter of it).
      SESSION_LIMITER: bindings.rateLimit({
        namespace: d.limiters.session,
        simple: { limit: SESSION_REQUESTS_PER_MINUTE, period: 60 },
      }),

      MAIL_FROM: bindings.text(d.mailFrom ?? ""),
      // Links in mail sent from the crons, which have no request to take an origin from. On
      // workers.dev it is unknown here (the subdomain is the account's): "" for none.
      APP_ORIGIN: bindings.text(
        local ? "http://localhost:8787" : d.host ? `https://${d.host}` : "",
      ),
      // Hosts besides APP_ORIGIN's (TEMPRA-276, src/hosts.ts): aliases served for agents and
      // OAuth with browsers' page loads sent on, and hosts that only redirect.
      ALIAS_HOSTS: bindings.text(local ? "" : (d.aliases ?? []).join(",")),
      REDIRECT_HOSTS: bindings.text(local ? "" : (d.redirects ?? []).join(",")),
      ...(d.mailFrom
        ? { EMAIL: bindings.sendEmail({ allowedSenderAddresses: [d.mailFrom] }) }
        : {}),

      // The diagram render Worker (TEMPRA-165, render/), by service binding to its Renderer
      // entrypoint, when the deployment runs one (`render: true`). Not bound locally: `cf dev`
      // runs this Worker alone, and src/render.ts answers "render unavailable" without it.
      ...(local || !d.renders
        ? {}
        : { RENDER: bindings.worker({ worker: d.render, exportName: "Renderer" }) }),

      // The installed package's version, which agent feedback carries (TEMPRA-336).
      ...(d.version ? { TEMPRA_VERSION: bindings.text(d.version) } : {}),

      // Secrets (typed in src/env.d.ts): SETUP_CODE, ANTHROPIC_API_KEY (the managed agent's
      // model, TEMPRA-222), BRUTAL_URL and BRUTAL_INGEST_KEY (agent feedback, TEMPRA-336). For
      // local dev, copy .dev.vars.sample to .dev.vars.
    },
  };
}

/**
 * The Worker's cf config from settings, or from a function of cf's `--mode` that returns them
 * (the operator's deployments; an instance's `defineTempraInstance`).
 */
export function defineTempra(
  settings: TempraSettings | ((mode: string | undefined) => TempraSettings),
) {
  return defineConfig(({ mode }) => {
    const s = typeof settings === "function" ? settings(mode) : settings;
    return {
      worker: workerConfig(resolveDeployment(s), {
        local: s.local ?? false,
        ...(s.entrypoint && { entrypoint: s.entrypoint }),
      }),
    };
  });
}

// ------------------------------------------------------------------ an instance's settings file

export const CONFIG_FILE = "tempra.config.json";

/** The CLI's environment; the Worker's tsconfig has no Node types, so it is reached by hand. */
function processEnv(): Record<string, string | undefined> {
  return (
    (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {}
  );
}

/**
 * node:fs and node:path, reached by hand: render/ typechecks this file through
 * cloudflare.config.ts with no Node types, and cf and bun both run it under a runtime that has
 * `process.getBuiltinModule`.
 */
interface NodeModules {
  fs: {
    existsSync(path: string): boolean;
    readFileSync(path: string, encoding: "utf-8"): string;
  };
  path: { isAbsolute(path: string): boolean; join(...parts: string[]): string };
}
function node(): NodeModules {
  const get = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }).process
    ?.getBuiltinModule;
  if (!get) throw new Error("Reading tempra.config.json needs Node or Bun.");
  return {
    fs: get("node:fs") as NodeModules["fs"],
    path: get("node:path") as NodeModules["path"],
  };
}

/** Environment variables that override the file, for CI. (`account`'s is cf's CLOUDFLARE_ACCOUNT_ID.) */
export const ENV: Record<Exclude<keyof TempraFile, "account" | "access" | "mail">, string> = {
  worker: "TEMPRA_WORKER",
  domain: "TEMPRA_DOMAIN",
  title: "TEMPRA_TITLE",
  signin: "TEMPRA_SIGNIN",
  render: "TEMPRA_RENDER",
};

/** Environment variables that override the file's `access`, field by field; "" clears one. */
export const ACCESS_ENV: Record<keyof AccessSettings, string> = {
  team: "TEMPRA_ACCESS_TEAM",
  aud: "TEMPRA_ACCESS_AUD",
};

/** The environment variable that overrides the file's `mail.from`; "" turns mail off. */
export const MAIL_ENV = "TEMPRA_MAIL_FROM";

/** The settings file's path: tempra.config.json in `dir`, or the file TEMPRA_CONFIG names. */
export function configPath(dir: string, env = processEnv()): string {
  const named = env.TEMPRA_CONFIG;
  const { path } = node();
  return named
    ? path.isAbsolute(named)
      ? named
      : path.join(dir, named)
    : path.join(dir, CONFIG_FILE);
}

/** The settings file, or null if there is none. */
export function readConfigFile(dir: string, env = processEnv()): Partial<TempraFile> | null {
  const path = configPath(dir, env);
  const { fs } = node();
  if (!fs.existsSync(path)) {
    if (env.TEMPRA_CONFIG) throw new Error(`TEMPRA_CONFIG points at ${path}, which doesn't exist`);
    return null;
  }
  const parsed = JSON.parse(fs.readFileSync(path, "utf-8")) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${path} must hold a JSON object`);
  }
  return parsed as Partial<TempraFile>;
}

/** One `TEMPRA_*` variable as the setting's type; "" clears an optional setting. */
function fromEnv(key: keyof typeof ENV, value: string): unknown {
  if (key === "render") {
    if (value === "" || value === "false" || value === "0") return false;
    if (value === "true" || value === "1") return true;
    throw new Error(`${ENV.render} must be true or false, not ${value}`);
  }
  if (key === "domain") return value || null;
  return value || undefined;
}

/**
 * An instance's settings: the file, then `TEMPRA_*` environment overrides. Without either a file
 * or TEMPRA_WORKER this throws unless `allowDefaults` (local dev and type generation): a deploy
 * that fell back to a default name would make a second instance beside the real one.
 */
export function loadTempraConfig(
  dir: string,
  {
    allowDefaults = false,
    env = processEnv(),
  }: { allowDefaults?: boolean; env?: Record<string, string | undefined> } = {},
): TempraFile {
  const file = readConfigFile(dir, env);
  const overrides: Partial<Record<keyof TempraFile, unknown>> = {};
  for (const [key, name] of Object.entries(ENV) as [keyof typeof ENV, string][]) {
    const value = env[name];
    if (value !== undefined) overrides[key] = fromEnv(key, value);
  }
  // `access` merges field by field: CI may set the audience tag alone.
  const accessEnv: Partial<AccessSettings> = {};
  for (const [key, name] of Object.entries(ACCESS_ENV) as [keyof AccessSettings, string][]) {
    const value = env[name];
    if (value !== undefined) accessEnv[key] = value;
  }
  if (Object.keys(accessEnv).length > 0) {
    const merged = { ...file?.access, ...accessEnv };
    overrides.access = merged.team || merged.aud ? merged : undefined;
  }
  const mailEnv = env[MAIL_ENV];
  if (mailEnv !== undefined) overrides.mail = mailEnv.trim() ? { from: mailEnv.trim() } : undefined;
  if (!file && overrides.worker === undefined && !allowDefaults) {
    throw new Error(
      `No ${CONFIG_FILE} in ${dir}. Copy tempra.config.example.json to ${CONFIG_FILE}, or set TEMPRA_WORKER (and TEMPRA_DOMAIN) in the environment.`,
    );
  }
  const settings = { worker: "tempra", ...file, ...overrides } as TempraFile;
  if (!settings.worker) throw new Error(`${CONFIG_FILE} needs a worker`);
  return settings;
}

/**
 * An instance repo's `cloudflare.config.ts`: `export default defineTempraInstance({ dir:
 * import.meta.dirname, entrypoint })`. Its settings are its `tempra.config.json` and `TEMPRA_*`
 * variables; there is no deployment mode. `--mode local` is local dev, which needs no file, and
 * so does type generation.
 */
export function defineTempraInstance({ dir, entrypoint }: { dir: string; entrypoint?: string }) {
  return defineTempra((mode) => {
    const local = mode === "local";
    const argv = (globalThis as { process?: { argv?: string[] } }).process?.argv ?? [];
    const settings = loadTempraConfig(dir, { allowDefaults: local || argv.includes("types") });
    return { ...settings, local, ...(entrypoint && { entrypoint }) };
  });
}
