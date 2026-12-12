/**
 * The Cloudflare Access application an instance signs in through (TEMPRA-246, tempra-dev
 * `service/instances.md`, People): one self-hosted application over one path of the instance's
 * host, `/sign-in/access`, using the one-time PIN login, with a short session (Tempra's own
 * session is what lasts). Nothing else on the host is behind Access. Returns the team domain and
 * the audience tag the Worker is deployed with (`access` in tempra.config.json). Created when
 * missing, corrected when it differs, never deleted; nothing else in the account is touched. Safe
 * to run again; `dryRun` only reads and says what it would do. Run by the instance CLI
 * (TEMPRA-316) through cf, with the owner's own Cloudflare login or an API token: no token ever
 * reaches the Worker.
 *
 * The policy allows anyone who proves an email with the PIN. Access proves the email; the Worker
 * alone decides who is invited (src/access-signin.ts `admit`), so inviting someone needs no change
 * here. An application made with the older policy, which listed the allowed emails, is converged
 * to this one. The cost: every stranger who completes a PIN takes one of the Zero Trust plan's
 * seats (50 on the free plan) until removed.
 */

export type Api = (
  method: "GET" | "POST" | "PUT" | "PATCH",
  path: string,
  body?: unknown,
) => Promise<unknown>;

/** The path Access covers; the Worker's ACCESS_PATH (src/access-signin.ts). */
export const SIGN_IN_PATH = "/sign-in/access";

export interface Want {
  /** The instance's Worker name; names the application and its policy. */
  worker: string;
  /** The instance's host: its custom domain, or `<worker>.<subdomain>.workers.dev` (`instanceHost`). */
  host: string;
  /** The name on Access's sign-in page ("Log in to …"); the Worker's name when unset. */
  title?: string;
  /** How long Access's session for the path lasts; 5 minutes unless set. */
  sessionDuration?: string;
}

export interface Ensured {
  /** The Zero Trust team domain (the tokens' issuer). */
  team: string;
  /** The application's audience tag, or "" when a dry run would create it. */
  aud: string;
  /** What was (or, in a dry run, would be) done. */
  changes: string[];
}

/** What an API token needs for the Access steps of `tempra setup`, for the message when it lacks them. */
export const PERMISSIONS =
  '"Access: Organizations, Identity Providers, and Groups Write" and "Access: Apps and Policies Write"';

interface Idp {
  id: string;
  type: string;
}
interface PolicyRecord {
  id: string;
  name: string;
  decision: string;
  include: unknown[];
  require?: unknown[];
  exclude?: unknown[];
}
interface App {
  id: string;
  name: string;
  domain: string;
  aud: string;
  type: string;
  session_duration?: string;
  allowed_idps?: string[];
  auto_redirect_to_identity?: boolean;
  app_launcher_visible?: boolean;
  destinations?: { type: string; uri: string }[];
  policies?: { id: string }[];
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * The instance's host: its custom domain, else its workers.dev hostname, from the account's
 * workers.dev subdomain.
 */
export async function instanceHost(api: Api, worker: string, domain?: string | null) {
  if (domain) return domain;
  const sub = (await api("GET", "/workers/subdomain")) as { subdomain?: string };
  if (!sub?.subdomain) throw new Error("This account has no workers.dev subdomain; set one first.");
  return `${worker}.${sub.subdomain}.workers.dev`;
}

// ------------------------------------------------------------------ the Zero Trust organization

/** The account's Zero Trust team domain, or null when it has no Zero Trust organization. */
export async function zeroTrustTeam(api: Api): Promise<string | null> {
  let org: Record<string, unknown> | null;
  try {
    org = (await api("GET", "/access/organizations")) as Record<string, unknown> | null;
  } catch (e) {
    // A refusal for want of permission is not "no organization": say so as it is.
    if (permissionError(e)) throw e;
    return null;
  }
  const team = String(org?.auth_domain ?? "");
  return team || null;
}

/** Whether an API error is a missing permission rather than a missing thing. */
export function permissionError(e: unknown): boolean {
  return /\b(401|403)\b|\[10000\]|\b10000\b|Authentication error|not authorized|Unauthorized/i.test(
    String((e as Error)?.message ?? e),
  );
}

/**
 * A team name for a new Zero Trust organization, from the Worker's name: the subdomain of
 * `<team>.cloudflareaccess.com`, which is unique across Cloudflare, so `suffix` varies it.
 */
export function teamName(worker: string, suffix = ""): string {
  const base = worker.replace(/[^a-z0-9-]/g, "-").slice(0, 40);
  return suffix ? `${base}-${suffix}` : base;
}

/**
 * Makes sure the account has a Zero Trust organization; resolves to its team domain. When there
 * is none it creates one named `name` on `<team>.cloudflareaccess.com`, trying `team`, then with
 * a short suffix should another account hold that name.
 */
export async function ensureZeroTrust(
  api: Api,
  want: { team: string; name: string },
  dryRun = false,
  suffix: () => string = () => Math.random().toString(36).slice(2, 6),
): Promise<{ team: string; created: boolean }> {
  const found = await zeroTrustTeam(api);
  if (found) return { team: found, created: false };
  if (dryRun) return { team: `${want.team}.cloudflareaccess.com`, created: true };
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    const team = `${attempt === 0 ? want.team : teamName(want.team, suffix())}.cloudflareaccess.com`;
    try {
      const org = (await api("POST", "/access/organizations", {
        name: want.name,
        auth_domain: team,
      })) as Record<string, unknown> | null;
      return { team: String(org?.auth_domain ?? team), created: true };
    } catch (e) {
      if (permissionError(e)) throw e;
      lastError = e;
    }
  }
  throw new Error(
    `Could not create a Zero Trust organization: ${(lastError as Error)?.message ?? lastError}\nCreate one at https://one.dash.cloudflare.com/ (Zero Trust, the Free plan), then run setup again.`,
  );
}

// ------------------------------------------------------------------ the application

/** The policy's include rule: anyone who signs in with the one-time PIN. */
const anyoneWithPin = (otp: Idp) => [{ login_method: { id: otp.id } }];

export async function ensureAccessApp(api: Api, want: Want, dryRun = false): Promise<Ensured> {
  const changes: string[] = [];
  const domain = `${want.host}${SIGN_IN_PATH}`;
  const sessionDuration = want.sessionDuration ?? "5m";

  const team = await zeroTrustTeam(api);
  if (!team) throw new Error("This account has no Zero Trust organization; create one first.");

  // The one-time PIN login (a code mailed to the person signing in).
  const idps = (await api("GET", "/access/identity_providers")) as Idp[];
  let otp = idps.find((i) => i.type === "onetimepin");
  if (!otp) {
    changes.push("create the one-time PIN login");
    otp = dryRun
      ? { id: "(new)", type: "onetimepin" }
      : ((await api("POST", "/access/identity_providers", {
          name: "One-time PIN",
          type: "onetimepin",
          config: {},
        })) as Idp);
  }

  // One reusable policy for the instance's sign-in. An older one listing emails is converged.
  const policyName = `${want.worker}: sign-in`;
  const policyBody = {
    name: policyName,
    decision: "allow",
    include: anyoneWithPin(otp),
    exclude: [],
    require: [],
  };
  const who = "anyone with a one-time PIN; Tempra decides who is invited";
  const policies = (await api("GET", "/access/policies")) as PolicyRecord[];
  let policy = policies.find((p) => p.name === policyName);
  if (!policy) {
    changes.push(`create the policy "${policyName}" (allow ${who})`);
    policy = dryRun
      ? { id: "(new)", ...policyBody }
      : ((await api("POST", "/access/policies", policyBody)) as PolicyRecord);
  } else if (
    policy.decision !== "allow" ||
    !same(policy.include, policyBody.include) ||
    (policy.require ?? []).length > 0 ||
    (policy.exclude ?? []).length > 0
  ) {
    changes.push(`correct the policy "${policyName}" (allow ${who})`);
    if (!dryRun) {
      policy = (await api("PUT", `/access/policies/${policy.id}`, policyBody)) as PolicyRecord;
    }
  }

  // The application over the one path.
  const name = want.title ?? want.worker;
  const appBody = {
    name,
    domain,
    destinations: [{ type: "public", uri: domain }],
    type: "self_hosted",
    session_duration: sessionDuration,
    allowed_idps: [otp.id],
    auto_redirect_to_identity: true,
    app_launcher_visible: false,
    policies: [{ id: policy.id, precedence: 1 }],
  };
  const apps = (await api("GET", "/access/apps")) as App[];
  let app = apps.find(
    (a) => a.domain === domain || (a.destinations ?? []).some((d) => d.uri === domain),
  );
  if (!app) {
    changes.push(`create the application for ${domain}`);
    if (!dryRun) app = (await api("POST", "/access/apps", appBody)) as App;
  } else if (
    app.name !== name ||
    app.domain !== domain ||
    app.type !== "self_hosted" ||
    app.session_duration !== sessionDuration ||
    !same(app.allowed_idps, [otp.id]) ||
    app.auto_redirect_to_identity !== true ||
    !same(
      (app.policies ?? []).map((p) => p.id),
      [policy.id],
    )
  ) {
    changes.push(`correct the application for ${domain}`);
    if (!dryRun) app = (await api("PUT", `/access/apps/${app.id}`, appBody)) as App;
  }
  return { team, aud: app?.aud ?? "", changes };
}

// ------------------------------------------------------------------ reaching Cloudflare's API

/** Runs cf with these arguments and resolves to its output (scripts/cf-run.ts `cf`, or a stand-in). */
export type CfRun = (args: string[]) => Promise<string>;

/**
 * Cloudflare's API through cf's own commands, so they run with whatever cf is signed in with: the
 * owner's `cf auth login` session (whose default scopes include Access, Zero Trust and D1) or
 * CLOUDFLARE_API_TOKEN. cf picks the account (CLOUDFLARE_ACCOUNT_ID when the login reaches
 * several). Only the calls this file and the instance CLI make are mapped; any other is refused.
 * cf prints the API's `result` unwrapped.
 */
export function cfApi(run: CfRun): Api {
  const zt = ["zero-trust"];
  const body = (b: unknown) => ["--body", JSON.stringify(b ?? {})];
  const routes: [string, RegExp, (m: RegExpMatchArray, b: unknown) => string[]][] = [
    ["GET", /^\/access\/organizations$/, () => [...zt, "organization", "get"]],
    ["POST", /^\/access\/organizations$/, (_, b) => [...zt, "organization", "create", ...body(b)]],
    ["GET", /^\/access\/identity_providers$/, () => [...zt, "identity-providers", "list"]],
    [
      "POST",
      /^\/access\/identity_providers$/,
      (_, b) => [...zt, "identity-providers", "create", ...body(b)],
    ],
    ["GET", /^\/access\/policies$/, () => [...zt, "access", "policies", "list"]],
    ["POST", /^\/access\/policies$/, (_, b) => [...zt, "access", "policies", "create", ...body(b)]],
    [
      "PUT",
      /^\/access\/policies\/([\w-]+)$/,
      (m, b) => [...zt, "access", "policies", "update", m[1] ?? "", ...body(b)],
    ],
    ["GET", /^\/access\/apps$/, () => [...zt, "access", "applications", "list"]],
    ["POST", /^\/access\/apps$/, (_, b) => [...zt, "access", "applications", "create", ...body(b)]],
    [
      "PUT",
      /^\/access\/apps\/([\w-]+)$/,
      (m, b) => [...zt, "access", "applications", "update", m[1] ?? "", ...body(b)],
    ],
    [
      "POST",
      /^\/d1\/database\/([\w-]+)\/query$/,
      (m, b) => ["d1", "query", m[1] ?? "", ...body(b)],
    ],
  ];
  return async (method, path, b) => {
    for (const [verb, pattern, args] of routes) {
      const m = method === verb ? path.match(pattern) : null;
      if (!m) continue;
      const out = (await run(args(m, b))).trim();
      return out ? JSON.parse(out) : null;
    }
    throw new UnsupportedCall(method, path);
  };
}

/** A call cf has no command for (the account's workers.dev subdomain, for one). */
export class UnsupportedCall extends Error {
  constructor(method: string, path: string) {
    super(`cf has no command for ${method} ${path}`);
  }
}

/** Cloudflare's v4 API for one account with an API token, unwrapping `result`. */
export function cloudflareApi(account: string, token: string, fetcher: typeof fetch = fetch): Api {
  return async (method, path, body) => {
    const r = await fetcher(`https://api.cloudflare.com/client/v4/accounts/${account}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const json = (await r.json().catch(() => ({}))) as {
      success?: boolean;
      result?: unknown;
      errors?: { code: number; message: string }[];
    };
    if (!r.ok || json.success === false) {
      const what = (json.errors ?? []).map((e) => `${e.code} ${e.message}`).join("; ");
      const hint =
        r.status === 403 || r.status === 401
          ? ` The API token needs ${PERMISSIONS} on this account.`
          : "";
      throw new Error(`${method} ${path}: ${r.status} ${what}.${hint}`);
    }
    return json.result;
  };
}
