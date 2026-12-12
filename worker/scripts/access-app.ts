/**
 * The Cloudflare Access application an instance signs in through (TEMPRA-246, tempra-dev
 * `service/instances.md`, People): one self-hosted application over one path of the instance's
 * host, `/sign-in/access`, using the one-time PIN login, with a short session (Tempra's own
 * session is what lasts). Nothing else on the host is behind Access. Returns the team domain and
 * the audience tag the Worker is deployed with (`access` in tempra.config.json). Created when
 * missing, corrected when it differs, never deleted; nothing else in the account is touched. Safe
 * to run again; `dryRun` only reads and says what it would do. Modelled on the operator portal's
 * admin/scripts/access.ts. Run by the instance CLI (TEMPRA-316), from the owner's machine or CI:
 * the API token never reaches the Worker.
 *
 * Two policy shapes:
 * - `{ emails }` (recommended): allow only the instance's owner and invited people. Access then
 *   mails a PIN to nobody else, so nobody else takes one of the Zero Trust plan's seats (50 on the
 *   free plan; each person who authenticates holds one until removed, and once they are all held
 *   Access blocks every new person). Inviting someone means syncing the list again.
 * - `{ anyone: true }`: allow anyone who proves an email by PIN, and let the Worker decide. No sync,
 *   but every stranger who completes a PIN takes a seat, so 50 strangers lock invitees out.
 */

export type Api = (
  method: "GET" | "POST" | "PUT" | "PATCH",
  path: string,
  body?: unknown,
) => Promise<unknown>;

/** The path Access covers; the Worker's ACCESS_PATH (src/access-signin.ts). */
export const SIGN_IN_PATH = "/sign-in/access";

export type Policy = { anyone: true } | { emails: string[] };

export interface Want {
  /** The instance's Worker name; names the application and its policy. */
  worker: string;
  /** The instance's host: its custom domain, or `<worker>.<subdomain>.workers.dev` (`instanceHost`). */
  host: string;
  /** Who Access lets through to the Worker. */
  policy: Policy;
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

/** The permissions the API token needs, for the message when it lacks them. */
export const PERMISSIONS =
  '"Access: Organizations, Identity Providers, and Groups Write", "Access: Apps and Policies Write" and "Workers Scripts Read"';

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

/** The emails a policy allows, cleaned, sorted and without repeats (so a re-sync is stable). */
export function policyEmails(emails: string[]): string[] {
  const clean = emails.map((e) => e.trim().toLowerCase()).filter(Boolean);
  for (const e of clean) {
    if (!/^[^\s@]+@[^\s@]+$/.test(e)) throw new Error(`Not an email address: ${e}`);
  }
  return [...new Set(clean)].sort();
}

/** The policy's include rules: the listed emails, or anyone who signs in with the PIN. */
function includeFor(listed: string[] | null, otp: Idp): unknown[] {
  return listed
    ? listed.map((email) => ({ email: { email } }))
    : [{ login_method: { id: otp.id } }];
}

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

export async function ensureAccessApp(api: Api, want: Want, dryRun = false): Promise<Ensured> {
  const changes: string[] = [];
  const domain = `${want.host}${SIGN_IN_PATH}`;
  const sessionDuration = want.sessionDuration ?? "5m";
  // A listed policy is checked before anything is written.
  const listed = "anyone" in want.policy ? null : policyEmails(want.policy.emails);
  if (listed?.length === 0) {
    throw new Error("The Access policy needs at least one email: claim the instance first.");
  }

  const org = (await api("GET", "/access/organizations")) as Record<string, unknown>;
  const team = String(org.auth_domain ?? "");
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

  // One reusable policy for the instance's sign-in.
  const policyName = `${want.worker}: sign-in`;
  const policyBody = {
    name: policyName,
    decision: "allow",
    include: includeFor(listed, otp),
    exclude: [],
    require: [],
  };
  const who = listed ? `${listed.length} email(s)` : "anyone with a one-time PIN";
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
    (policy.require ?? []).length > 0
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

/** Cloudflare's v4 API for one account, unwrapping `result` and naming missing permissions. */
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
