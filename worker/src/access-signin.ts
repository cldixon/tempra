import type { Context, Hono, Next } from "hono";
import {
  ACCESS_HEADER,
  type AccessApp,
  accessLogoutUrl,
  fetchedKeys,
  verifyAccessToken,
} from "./access";
import type { User } from "./accounts";
import type { Deps } from "./app";
import { esc, messageBody, type Onward } from "./oauth/pages";
import { fromThisSite } from "./origin";
import { readCookie, SESSION_COOKIE, safeNext, sessionCookie } from "./session";
import { devSignIn, EMAIL, html, NOT_INVITED, passkeySignInPage, toClaim } from "./signin";

/**
 * Sign-in through Cloudflare Access (TEMPRA-246, tempra-dev `service/accounts.md`). When an
 * instance's SIGNIN var is "access", Access proves who someone is at one path, ACCESS_PATH, and
 * Tempra keeps its own session everywhere else: nothing else is behind Access, so the app's pages,
 * the API, MCP, OAuth's endpoints, uploads and static files work as they do with email sign-in.
 *
 * Access's policy lets only the owner's email through (TEMPRA-327, tempra-dev
 * `decisions/passkeys-for-invited-people.md`), so no stranger is mailed a PIN or takes a Zero
 * Trust seat. `/sign-in` offers everyone else a passkey, or a link the owner made for them
 * (`/sign-in/link`, which works in both modes), and links the owner on to this path. Here Access
 * has signed the person in at the edge and passed the request on with its token; this handler
 * checks the token (access.ts), takes the email from it and lets `admit` decide, as email sign-in
 * would: an account is signed in, an invited email gets its account, anyone else is told the
 * email has no invitation, with no account made.
 *
 * Local dev and tests: with DEV_SIGNIN=1 on a loopback host, a request without a token gets a
 * small form that signs in as the email typed (POST to the same path), never anywhere else.
 */

export const ACCESS_PATH = "/sign-in/access";

type Mode = "access" | "email";
type AppEnv = { Bindings: Cloudflare.Env };
type C = Context<AppEnv>;

/** The instance's sign-in mode (SIGNIN): anything but "access" is email links. */
export function signinMode(env: Cloudflare.Env): Mode {
  return (env as { SIGNIN?: string }).SIGNIN === "access" ? "access" : "email";
}

/** The Access application the Worker is deployed with (ACCESS_TEAM, ACCESS_AUD). */
export function accessApp(env: Cloudflare.Env): AccessApp {
  const e = env as { ACCESS_TEAM?: string; ACCESS_AUD?: string };
  return { team: e.ACCESS_TEAM ?? "", aud: e.ACCESS_AUD ?? "" };
}

// ------------------------------------------------------------------ who may come in

/**
 * What `admit` needs of the account layer: whether an email may come in, its account (made when
 * it has none), whether that account may be used (not suspended), and a session for it.
 */
export interface Door {
  mayJoin(email: string): Promise<boolean>;
  user(email: string): Promise<User>;
  active(user: User): Promise<boolean>;
  session(user: User): Promise<string>;
}

export type Admitted =
  | { ok: true; user: User; secret: string }
  | { ok: false; why: "not invited" | "suspended" };

/**
 * Who may come in for an email Access verified, by the instance's one rule (TEMPRA-244,
 * `Accounts.mayJoin`): someone with an account is signed in; an email on the invite list gets its
 * account and is signed in; anyone else is refused, and nothing is made. A suspended account is
 * refused too, with no session: one would be refused on its first request, and the browser would
 * go round through Access again.
 */
export async function admit(email: string, door: Door): Promise<Admitted> {
  if (!(await door.mayJoin(email))) return { ok: false, why: "not invited" };
  const user = await door.user(email);
  if (!(await door.active(user))) return { ok: false, why: "suspended" };
  return { ok: true, user, secret: await door.session(user) };
}

export function accountsDoor(
  d: Pick<Deps, "accounts" | "sessions">,
  userAgent: string | null,
): Door {
  return {
    mayJoin: (email) => d.accounts.mayJoin(email),
    user: (email) => d.accounts.user(email),
    active: async (user) => (await d.accounts.account(user.id)) !== null,
    session: (user) => d.sessions.create(user.id, userAgent),
  };
}

// ------------------------------------------------------------------ the routes

/** The team's keys for this isolate, unless the deps bring their own (tests). */
const isolateKeys = fetchedKeys();

/** Email sign-in's pages that Access mode answers itself; `/sign-in/link` works in both modes. */
const SIGN_IN_PAGES = ["/sign-in", "/sign-in/code"];

const signInPath = (next: string) =>
  next === "/" ? "/sign-in" : `/sign-in?next=${encodeURIComponent(next)}`;

function signedInTo(secret: string, next: string): Response {
  return new Response(null, {
    status: 303,
    headers: { Location: next, "Set-Cookie": sessionCookie(secret), "Cache-Control": "no-store" },
  });
}

function page(title: string, message: string, status: number, onward: Onward | null) {
  return html(messageBody(title, message, onward), status, {}, title);
}

/** Another email: Access's logout, so its next sign-in asks again; none when it is not known. */
function anotherEmail(app: AccessApp): Onward | null {
  return app.team ? { href: accessLogoutUrl(app.team), label: "Use another email" } : null;
}

/** Local dev's stand-in for Access: sign in as the email typed. */
function devForm(next: string, error = "") {
  return html(
    `<h1>Sign in</h1>
<p class="public-lead">Local dev: Cloudflare Access is not in front of this path, so sign in as any email.</p>
${error ? `<p class="notice error" role="alert">${esc(error)}</p>` : ""}<form method="post" action="${ACCESS_PATH}" class="stack">
<input type="hidden" name="next" value="${esc(next)}">
<label class="field">Email
<input id="email" name="email" type="text" inputmode="email" autocomplete="email" autocapitalize="off" spellcheck="false" required autofocus></label>
<p><button class="primary" type="submit">Continue</button></p></form>`,
    error ? 400 : 200,
    {},
    "Sign in",
  );
}

/** Lets the verified email in, or says the email has no invitation (NOT_INVITED). */
async function enter(c: C, d: Deps, email: string, next: string): Promise<Response> {
  const got = await admit(email, accountsDoor(d, c.req.header("User-Agent") ?? null));
  if (got.ok) return signedInTo(got.secret, next);
  console.log(JSON.stringify({ access_refused: got.why }));
  if (got.why === "suspended") {
    return page(
      "Account suspended",
      `The account for ${email} is suspended on this instance. Ask its owner.`,
      403,
      anotherEmail(accessApp(c.env)),
    );
  }
  return page(NOT_INVITED.title, NOT_INVITED.message(email), 403, anotherEmail(accessApp(c.env)));
}

/**
 * The Access sign-in path and its seams with email sign-in. Registered before
 * `registerSignInRoutes`, whose pages it takes over while SIGNIN is "access"; while it is "email"
 * every handler here passes the request on, so ACCESS_PATH is a 404.
 */
export function registerAccessSignIn<E extends AppEnv>(
  app: Hono<E>,
  deps: (env: Cloudflare.Env) => Deps,
) {
  // `/sign-in` offers a passkey, a link from the owner, or (for the owner) Access (TEMPRA-327);
  // the code page has nothing to do here and goes back to it.
  for (const path of SIGN_IN_PAGES) {
    app.use(path, async (c, next: Next) => {
      if (signinMode(c.env) !== "access") return next();
      // Nobody can sign in before the instance has an owner: the setup code comes first (claim.ts).
      if (!(await deps(c.env).accounts.instance()).owner) return toClaim();
      const want = safeNext(c.req.query("next"));
      // Someone already signed in goes on, without a trip through Access.
      const secret = readCookie(c.req.raw, SESSION_COOKIE);
      if (c.req.method === "GET" && secret && (await deps(c.env).sessions.user(secret))) {
        return c.redirect(want, 302);
      }
      if (c.req.method === "GET" && path === "/sign-in")
        return passkeySignInPage(want, ACCESS_PATH);
      // Email sign-in's posts and its code page send no mail here: back to the page, 303.
      return new Response(null, {
        status: 303,
        headers: { Location: signInPath(want), "Cache-Control": "no-store" },
      });
    });
  }

  app.get(ACCESS_PATH, async (c, next: Next) => {
    if (signinMode(c.env) !== "access") return next();
    const d = deps(c.env);
    if (!(await d.accounts.instance()).owner) return toClaim();
    const want = safeNext(c.req.query("next"));
    const secret = readCookie(c.req.raw, SESSION_COOKIE);
    if (secret && (await d.sessions.user(secret))) return c.redirect(want, 302);
    const token = c.req.header(ACCESS_HEADER) ?? null;
    if (!token && devSignIn(c.req.raw, c.env)) return devForm(want);
    const app = accessApp(c.env);
    if (!app.team || !app.aud) {
      return page(
        "Sign-in is not set up",
        "This instance signs in through Cloudflare Access, which is not configured yet.",
        503,
        null,
      );
    }
    const verdict = await verifyAccessToken(token, app, d.accessKeys ?? isolateKeys);
    if (!verdict.ok) {
      console.error(JSON.stringify({ access_refused: verdict.why }));
      return page(
        "Could not sign you in",
        "Cloudflare Access did not confirm who you are. Try again.",
        403,
        anotherEmail(app),
      );
    }
    return enter(c as unknown as C, d, verdict.email, want);
  });

  // Local dev's form only: anywhere else a POST here is a 404.
  app.post(ACCESS_PATH, async (c, next: Next) => {
    if (signinMode(c.env) !== "access" || !devSignIn(c.req.raw, c.env)) return next();
    if (!fromThisSite(c.req.raw)) return page("Refused", "Sign in from this site.", 403, null);
    if (!(await deps(c.env).accounts.instance()).owner) return toClaim();
    const form = await c.req.formData();
    const want = safeNext(String(form.get("next") ?? ""));
    const email = String(form.get("email") ?? "")
      .trim()
      .toLowerCase();
    if (!EMAIL.test(email) || email.length > 254) {
      return devForm(want, "That does not look like an email address.");
    }
    return enter(c as unknown as C, deps(c.env), email, want);
  });

  // Signing out ends Tempra's session (signin.ts), then Access's, or the next visit to
  // ACCESS_PATH would sign the same person straight back in.
  for (const path of ["/sign-out", "/sign-out/everywhere"]) {
    app.use(path, async (c, next: Next) => {
      await next();
      const team = accessApp(c.env).team;
      if (signinMode(c.env) !== "access" || !team || c.res.status !== 303) return;
      const headers = new Headers(c.res.headers);
      headers.set("Location", accessLogoutUrl(team));
      // Hono's setter copies the old response's headers over a new one; clear it first.
      c.res = undefined as unknown as Response;
      c.res = new Response(null, { status: 303, headers });
    });
  }
}
