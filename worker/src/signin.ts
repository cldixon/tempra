import type { Context, Hono } from "hono";
import type { User } from "./accounts";
import type { Deps } from "./app";
import { EMAIL } from "./claim-owner";
import { sendNow } from "./mail-queue";
import { renderMail } from "./mail-template";
import {
  alertNotice,
  esc,
  invalid,
  messageBody,
  messagePage,
  PAGE_HEADERS,
  page,
} from "./oauth/pages";
import { fromThisSite } from "./origin";
import { afterLink, PASSKEY_HEADERS, passkeyButton } from "./passkey-signin";
import {
  clearedSessionCookie,
  LINK_MINUTES,
  newCode,
  readCookie,
  SESSION_COOKIE,
  safeNext,
  sessionCookie,
} from "./session";
import type { Found } from "./tenancy";

/**
 * Sign-in for the UI (v2 spec: Accounts and sign-in): email magic links, each with a code to type
 * on the device that asked (TEMPRA-188), and session cookies.
 * Only an account, which an invitation to a library makes, or an email on the invite list is sent
 * a link (TEMPRA-244): there is no sign-up and no waitlist. Before anyone has claimed the instance
 * with its setup code, sign-in sends people to /claim (claim.ts).
 */

export interface Mailer {
  send(msg: {
    to: string;
    subject: string;
    text: string;
    /** Minimal HTML beside the text (notification mail). */
    html?: string;
    /** Extra headers: List-Unsubscribe and List-Unsubscribe-Post. */
    headers?: Record<string, string>;
  }): Promise<void>;
}

type AppEnv = { Bindings: Cloudflare.Env };
type C = Context<AppEnv>;

function isLoopback(url: URL): boolean {
  return ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
}

/** Local dev and the gate: no mail provider, links shown on the page and logged. */
export function devSignIn(req: Request, env: Cloudflare.Env): boolean {
  return env.DEV_SIGNIN === "1" && isLoopback(new URL(req.url));
}

/**
 * The signed-in user, or the response to send instead: a redirect to the sign-in page for a
 * page load, a 401 page for anything else.
 */
export async function signedIn(
  req: Request,
  deps: Pick<Deps, "accounts" | "sessions">,
): Promise<User | Response> {
  const secret = readCookie(req, SESSION_COOKIE);
  if (secret) {
    const user = await deps.sessions.user(secret);
    if (user) return user;
  }
  return notSignedIn(req);
}

/**
 * `signedIn` for a library's page, image or download (TEMPRA-201): the person, with the library
 * {owner}/{slug} and their membership found in the same D1 query (`Sessions.access`), for
 * `authorizeLibrary` to decide on.
 */
export async function signedInTo(
  req: Request,
  deps: Pick<Deps, "sessions">,
  owner: string,
  slug: string,
): Promise<{ user: User; found: Found } | Response> {
  const secret = readCookie(req, SESSION_COOKIE);
  const got = secret ? await deps.sessions.access(secret, owner, slug) : null;
  return got ? { user: got.user, found: got } : notSignedIn(req);
}

/** No session: the sign-in page for a page load, a 401 page for anything else. */
function notSignedIn(req: Request): Response {
  const url = new URL(req.url);
  if (req.method === "GET" || req.method === "HEAD") {
    const next = encodeURIComponent(url.pathname + url.search);
    return new Response(null, {
      status: 302,
      headers: { Location: `/sign-in?next=${next}`, "Cache-Control": "no-store" },
    });
  }
  return messagePage("Not signed in", "Sign in again, then retry.", 401, SIGN_IN);
}

/**
 * Sends a link by email, or in local dev (no mailer, DEV_SIGNIN=1, loopback) logs it and returns
 * the link, to show on the page. Returns "" once mailed, or null when sending failed.
 */
export async function sendLink(
  req: Request,
  env: Cloudflare.Env,
  d: Pick<Deps, "mailer" | "meter">,
  msg: { to: string; subject: string; text: string; html?: string; link: string },
): Promise<string | null> {
  // Local dev shows the link even when a mailer is bound, so nothing real is sent from cf dev.
  if (!d.mailer || devSignIn(req, env)) {
    if (!devSignIn(req, env)) return null;
    console.log(`Link for ${msg.to}: ${msg.link}`);
    return msg.link;
  }
  try {
    // Not queued (TEMPRA-89): the person is waiting on the page, which must say at once when the
    // link could not be sent. One retry after a short pause covers a passing failure.
    await sendNow(d.mailer, { to: msg.to, subject: msg.subject, text: msg.text, html: msg.html });
    d.meter?.({ kind: "email", account: msg.to });
    return "";
  } catch (e) {
    console.error(JSON.stringify({ mail_failed: msg.subject, error: String(e) }));
    return null;
  }
}

/** A server-rendered page with the strict headers sign-in uses: no script, no framing, no cache. */
export function html(
  body: string,
  status = 200,
  headers: Record<string, string> = {},
  title = "Sign in",
  opts: { wide?: boolean } = {},
): Response {
  return new Response(page(title, body, opts), {
    status,
    headers: { ...PAGE_HEADERS, ...headers },
  });
}

/** The request's `waitUntil`, where it has one (not under Hono's own test client). */
function afterResponse(c: C): ((p: Promise<unknown>) => void) | null {
  try {
    const ctx = c.executionCtx;
    return (p) => ctx.waitUntil(p);
  } catch {
    return null;
  }
}

function sameOrigin(c: C): boolean {
  return fromThisSite(c.req.raw);
}

/** An email address's shape (claim-owner.ts, which the claim shares with the instance CLI). */
export { EMAIL };

/** Where everyone goes while the instance has no owner (claim.ts). */
export const toClaim = () =>
  new Response(null, { status: 302, headers: { Location: "/claim", "Cache-Control": "no-store" } });

const SIGN_IN = { href: "/sign-in", label: "Go to sign in" };

/**
 * The one way in (TEMPRA-284, TEMPRA-287, tempra-dev `decisions/one-way-in.md`), and all a
 * stranger sees of an instance: a private Tempra, by invitation from its owner. It names no owner,
 * member, library or title, and offers no way to ask for access.
 */
const SIGN_IN_TITLE = "Sign in";

/** The sign-in page's lead: what this is, and how anyone gets in. */
export const PRIVATE_LEAD =
  "This is a private Tempra instance. Access is by invitation from its owner.";

/**
 * The refusal once a stranger has proved an email (here and access-signin.ts): only that the
 * email has no invitation, and where invitations come from; never who that is.
 */
export const NOT_INVITED = {
  title: "No invitation",
  message: (email: string) =>
    `${email} has no invitation to this private Tempra instance. Invitations come from its owner.`,
};

function signInForm(next: string, opts: { email?: string; error?: string } = {}) {
  const err = opts.error ? alertNotice("email-error", opts.error) : "";
  return `<h1>${SIGN_IN_TITLE}</h1>
<p class="public-lead">${PRIVATE_LEAD}</p>
<p>Enter the email you were invited with, and we'll send you a sign-in link and code.</p>
${err}<form method="post" action="/sign-in" class="stack">
<input type="hidden" name="next" value="${esc(next)}">
<label class="field">Email
<input id="email" name="email" type="text" inputmode="email" autocomplete="email" autocapitalize="off" spellcheck="false" required autofocus value="${esc(opts.email ?? "")}"${invalid("email-error", !!opts.error)}></label>
<p><button class="primary" type="submit">Continue</button></p></form>
<p class="public-aside">Added a passkey before? Use it instead.</p>
${passkeyButton(next, false)}`;
}

/**
 * The sign-in page where Access is the owner's alone (TEMPRA-327): everyone else signs in with a
 * passkey, or with a link the owner made for them; the owner goes on through Access.
 */
export function passkeySignInPage(next: string, accessPath: string): Response {
  const toAccess = next === "/" ? accessPath : `${accessPath}?next=${encodeURIComponent(next)}`;
  return html(
    `<h1>${SIGN_IN_TITLE}</h1>
<p class="public-lead">${PRIVATE_LEAD}</p>
${passkeyButton(next)}
<p class="public-aside">No passkey on this device? Ask the instance's owner for a sign-in link.</p>
<p class="public-aside">The owner signs in <a href="${esc(toAccess)}">with Cloudflare Access</a>.</p>`,
    200,
    PASSKEY_HEADERS,
    SIGN_IN_TITLE,
  );
}

const notSetUp = () =>
  html(
    messageBody(
      "Sign-in is not set up",
      "This deployment has no way to send sign-in emails yet.",
      null,
    ),
    503,
    {},
    "Sign-in is not set up",
  );

/** The email from the sign-in form, normalized, and whether it looks like one. */
function formEmail(form: FormData): { email: string; ok: boolean } {
  const email = String(form.get("email") ?? "")
    .trim()
    .toLowerCase();
  return { email, ok: EMAIL.test(email) && email.length <= 254 };
}

/** Local dev: the link (and its code) shown on the page instead of mailed. */
const devLink = (shown: string, code?: string) =>
  shown
    ? `<p class="public-aside">Local dev, no email sent: <a id="dev-link" href="${esc(shown)}">link</a>${
        code ? `, code <code id="dev-code">${esc(code)}</code>` : ""
      }</p>`
    : "";

/**
 * The sign-in email (TEMPRA-188), in the mail template (TEMPRA-287): the code in the subject, so
 * it reads from a notification; "Sign in" as a link drawn as a button and the code large in mono;
 * the text part the link and the code.
 */
export function signInMail(link: string, code: string | null) {
  const subject = code ? `Tempra sign-in code: ${code}` : "Your Tempra sign-in link";
  return {
    subject,
    ...renderMail({
      headline: "Sign in to Tempra",
      line: code
        ? "Open the link, or enter the code on the page that asked for it."
        : "Open the link to sign in.",
      button: { label: "Sign in", href: link },
      code: code ? { label: "Code", value: code } : undefined,
      foot: `Works once, within ${LINK_MINUTES} minutes. Didn't ask? Ignore this email.`,
    }),
  };
}

/**
 * Creates and sends a sign-in link and its code, within the per-email and per-IP limits. The dev
 * link to show (and its code), "" when mailed or when over a limit (the page says the same either
 * way), null when sending failed.
 */
async function mailSignInLink(
  c: C,
  d: Deps,
  email: string,
  next: string,
): Promise<{ shown: string; code?: string } | null> {
  const code = newCode();
  const ip = c.req.header("CF-Connecting-IP") ?? null;
  const secret = await d.sessions.createLink(email, ip, null, code);
  if (!secret) return { shown: "" };
  const link = `${new URL(c.req.url).origin}/sign-in/link?t=${secret}&next=${encodeURIComponent(next)}`;
  const shown = await sendLink(c.req.raw, c.env, d, {
    to: email,
    link,
    ...signInMail(link, code),
  });
  return shown === null ? null : { shown, code: shown ? code : undefined };
}

/**
 * "Check your email" after `/sign-in`: what was sent, and the code field (TEMPRA-188), the email
 * carried in the form, for finishing here when the email is read on another device. Its words
 * hold whether or not anything was sent, so it never says which (TEMPRA-284, TEMPRA-244).
 */
function checkEmail(
  email: string,
  next: string,
  opts: { error?: string; shown?: string; code?: string } = {},
) {
  const to = `<strong>${esc(email)}</strong>`;
  const lead = `If ${to} can sign in here, we've sent it an email.<br>It has a sign-in link and a code.`;
  const err = opts.error ? alertNotice("code-error", opts.error) : "";
  return `<h1>Check your email</h1>
<p class="public-lead">${lead}</p>
${err}<form method="post" action="/sign-in/code" class="stack">
<input type="hidden" name="email" value="${esc(email)}"><input type="hidden" name="next" value="${esc(next)}">
<label class="field">Code
<input id="code" class="code-input" name="code" type="text" autocomplete="one-time-code" autocapitalize="characters" spellcheck="false" maxlength="12" required autofocus${invalid("code-error", !!opts.error)}></label>
<p><button class="primary" type="submit">Continue</button></p></form>
<p class="public-aside">Works once, within ${LINK_MINUTES} minutes. Nothing? Check spam, or <a href="/sign-in?next=${esc(encodeURIComponent(next))}">use another email</a>.</p>${devLink(opts.shown ?? "", opts.code)}`;
}

const couldNotSend = (back: string) =>
  html(
    messageBody("Could not send email", "Try again in a few minutes.", {
      href: back,
      label: "Back",
    }),
    502,
    {},
    "Could not send email",
  );

/**
 * After a link or a code was used up: checked again (an invite may have been withdrawn since it
 * was sent), the account made the first time, and a session started.
 */
async function finishSignIn(
  c: C,
  d: Deps,
  email: string,
  next: string,
  /** The link was one the owner made: someone with no passkey is offered one next (TEMPRA-327). */
  offerPasskey = false,
): Promise<Response> {
  if (!(await d.accounts.mayJoin(email))) {
    return html(
      messageBody(NOT_INVITED.title, NOT_INVITED.message(email), {
        href: "/sign-in",
        label: "Back to sign in",
      }),
      403,
      {},
      NOT_INVITED.title,
    );
  }
  const user = await d.accounts.user(email);
  const secret = await d.sessions.create(user.id, c.req.header("User-Agent") ?? null);
  const to = offerPasskey ? await afterLink(d, user.id, next) : next;
  return new Response(null, {
    status: 303,
    headers: { Location: to, "Set-Cookie": sessionCookie(secret), "Cache-Control": "no-store" },
  });
}

/**
 * A link that no longer works: an invitation's opens /sign-in with its address filled in
 * (TEMPRA-287); a sign-in link's says so, with a way to a new one.
 */
async function deadLink(d: Deps, t: string, next: string): Promise<Response> {
  const invited = t ? await d.sessions.invitationEmail(t) : null;
  if (invited) {
    const q = new URLSearchParams({ email: invited });
    if (next !== "/") q.set("next", next);
    return new Response(null, {
      status: 303,
      headers: { Location: `/sign-in?${q}`, "Cache-Control": "no-store" },
    });
  }
  return html(
    messageBody(
      "This link has expired or was already used",
      `Sign-in links work once, within ${LINK_MINUTES} minutes.`,
      { href: `/sign-in?next=${encodeURIComponent(next)}`, label: "Get a new link" },
    ),
    400,
    {},
    "Link expired",
  );
}

export function registerSignInRoutes<E extends AppEnv>(
  app: Hono<E>,
  deps: (env: Cloudflare.Env) => Deps,
) {
  const unavailable = (c: C) => !deps(c.env).mailer && !devSignIn(c.req.raw, c.env);

  app.get("/sign-in", async (c) => {
    const next = safeNext(c.req.query("next"));
    const d = deps(c.env);
    const secret = readCookie(c.req.raw, SESSION_COOKIE);
    if (secret && (await d.sessions.user(secret))) return c.redirect(next, 302);
    // Nobody owns the instance yet: its first person claims it (claim.ts).
    if (!(await d.accounts.instance()).owner) return toClaim();
    if (unavailable(c as unknown as C)) return notSetUp();
    // ?email= fills the field in: an expired invitation's link lands here (TEMPRA-287).
    const given = (c.req.query("email") ?? "").trim().toLowerCase();
    const email = EMAIL.test(given) && given.length <= 254 ? given : "";
    return html(signInForm(next, { email }), 200, PASSKEY_HEADERS, SIGN_IN_TITLE);
  });

  // The one way in (TEMPRA-284): the server decides what the email gets, and the page answers the
  // same whatever it decided.
  app.post("/sign-in", async (c) => {
    if (!sameOrigin(c as unknown as C))
      return messagePage("Refused", "Sign in from this site.", 403, SIGN_IN);
    const d = deps(c.env);
    const form = await c.req.formData();
    const next = safeNext(String(form.get("next") ?? ""));
    const { email, ok } = formEmail(form);
    if (!ok) {
      return html(
        signInForm(next, { email, error: "That does not look like an email address." }),
        400,
        PASSKEY_HEADERS,
        SIGN_IN_TITLE,
      );
    }
    if (unavailable(c as unknown as C)) return notSetUp();
    let sent: { shown: string; code?: string } = { shown: "" };
    // Only an account or an invited email is sent anything; nobody else is stored or told.
    if (await d.accounts.mayJoin(email)) {
      const mail = mailSignInLink(c as unknown as C, d, email, next);
      const later = afterResponse(c as unknown as C);
      if (later && !devSignIn(c.req.raw, c.env)) {
        // The link is made and mailed after the answer, so an invited email takes no longer to
        // answer than an unknown one. A failed send is logged (sendLink), not shown: saying so
        // would tell a stranger the address is invited.
        later(
          mail.catch((e) =>
            console.error(JSON.stringify({ mail_failed: "sign-in link", error: String(e) })),
          ),
        );
      } else {
        // Local dev shows the link on the page, so it waits for it.
        const mailed = await mail;
        if (mailed === null) return couldNotSend(`/sign-in?next=${encodeURIComponent(next)}`);
        sent = mailed;
      }
    }
    // The same answer whether the email has an account, is invited, is unknown, or asked too
    // often: the page reveals none of it.
    return html(checkEmail(email, next, sent), 200, {}, "Check your email");
  });

  // The code from the email, typed on the device that asked (TEMPRA-188). A wrong code answers
  // the same page whatever the email is; the store counts it against the email's live codes.
  app.post("/sign-in/code", async (c) => {
    if (!sameOrigin(c as unknown as C))
      return messagePage("Refused", "Sign in from this site.", 403, SIGN_IN);
    const d = deps(c.env);
    const form = await c.req.formData();
    const next = safeNext(String(form.get("next") ?? ""));
    const { email, ok } = formEmail(form);
    if (!ok) return c.redirect(`/sign-in?next=${encodeURIComponent(next)}`, 303);
    const used = await d.sessions.consumeCode(email, String(form.get("code") ?? ""));
    if (!used) {
      return html(
        checkEmail(email, next, {
          error: "That code didn't work. Check it, or open the link in the email.",
        }),
        400,
        {},
        "Check your email",
      );
    }
    return finishSignIn(c as unknown as C, d, used.email, next);
  });

  // Opening the link only shows a button: mail scanners that fetch links cannot use it up. The page
  // names the address the link is for (TEMPRA-287), looked up without using the link. A sign-in
  // link or an invitation's (7 days, no code); an invitation's that is used or expired opens
  // /sign-in with its address filled in.
  app.get("/sign-in/link", async (c) => {
    const d = deps(c.env);
    const t = c.req.query("t") ?? "";
    const next = safeNext(c.req.query("next"));
    const signIn = t ? await d.sessions.peekLink(t, "sign-in") : null;
    const invited = t && !signIn ? await d.sessions.peekLink(t, "invitation") : null;
    const live = signIn ?? invited;
    if (!live) return deadLink(d, t, next);
    const to = `<strong>${esc(live.email)}</strong>`;
    const [title, lead] = invited
      ? ["You're in", `Continue as ${to} to set up your account.`]
      : ["Sign in", `Continue as ${to} on this device.`];
    return html(
      `<h1>${title}</h1><p class="public-lead">${lead}</p>
<form method="post" action="/sign-in/link">
<input type="hidden" name="t" value="${esc(t)}"><input type="hidden" name="next" value="${esc(next)}">
<p><button class="primary" type="submit">Continue</button></p></form>
<p class="public-aside">Not you? <a href="/sign-in?next=${esc(encodeURIComponent(next))}">Use another email</a></p>`,
      200,
      {},
      title,
    );
  });

  app.post("/sign-in/link", async (c) => {
    if (!sameOrigin(c as unknown as C))
      return messagePage("Refused", "Sign in from this site.", 403, SIGN_IN);
    const d = deps(c.env);
    const form = await c.req.formData();
    const next = safeNext(String(form.get("next") ?? ""));
    const t = String(form.get("t") ?? "");
    const signIn = t ? await d.sessions.consumeLink(t, "sign-in") : null;
    const invited = t && !signIn ? await d.sessions.consumeLink(t, "invitation") : null;
    const used = signIn ?? invited;
    if (!used) return deadLink(d, t, next);
    return finishSignIn(c as unknown as C, d, used.email, next, !!invited);
  });

  const signOut = async (c: C, everywhere: boolean) => {
    if (!sameOrigin(c)) return messagePage("Refused", "Sign out from this site.", 403);
    // Where to come back to after signing in again (consent's "Not you? Sign out").
    const form = await c.req.formData().catch(() => null);
    const next = safeNext(String(form?.get("next") ?? ""));
    const d = deps(c.env);
    const secret = readCookie(c.req.raw, SESSION_COOKIE);
    if (secret) {
      const user = everywhere ? await d.sessions.user(secret) : null;
      if (user) await d.sessions.endAll(user.id);
      else await d.sessions.end(secret);
    }
    return new Response(null, {
      status: 303,
      headers: {
        Location: next === "/" ? "/sign-in" : `/sign-in?next=${encodeURIComponent(next)}`,
        "Set-Cookie": clearedSessionCookie,
      },
    });
  };
  app.post("/sign-out", (c) => signOut(c as unknown as C, false));
  app.post("/sign-out/everywhere", (c) => signOut(c as unknown as C, true));
}
