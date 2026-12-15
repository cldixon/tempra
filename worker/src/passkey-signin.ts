import type { AuthenticationResponseJSON } from "@simplewebauthn/server";
import type { Hono } from "hono";
import type { Deps } from "./app";
import { esc, PAGE_HEADERS } from "./oauth/pages";
import { fromThisSite } from "./origin";
import { signInOptions, signInWith, siteOf } from "./passkeys";
import { readCookie, SESSION_COOKIE, safeNext, sessionCookie } from "./session";
import { html } from "./signin";

/**
 * Signing in with a passkey (TEMPRA-327; tempra-dev `decisions/passkeys-for-invited-people.md`,
 * `service/accounts.md` Passkeys): the sign-in page's "Sign in with a passkey", the page after an
 * invitation link that asks for one, and the small script both run. Adding, listing and removing
 * an account's passkeys is the account API's (account-api.ts).
 *
 * The pages that use the script answer with PASSKEY_HEADERS: the server pages' policy with
 * `script-src 'self'` and `connect-src 'self'` added, for /sign-in/passkey.js and its two calls.
 */

type AppEnv = { Bindings: Cloudflare.Env };

export const PASSKEY_SCRIPT = "/sign-in/passkey.js";

export const PASSKEY_HEADERS: Readonly<Record<string, string>> = {
  ...PAGE_HEADERS,
  "Content-Security-Policy": (PAGE_HEADERS["Content-Security-Policy"] ?? "").replace(
    "default-src 'none';",
    "default-src 'none'; script-src 'self'; connect-src 'self';",
  ),
};

/** Where a page shows what went wrong with a passkey; the script fills it in. */
const errorSlot = `<p id="passkey-error" class="notice" role="alert" hidden></p>`;

/** The sign-in page's passkey button, with the script that drives it. */
export function passkeyButton(next: string, primary = true): string {
  return `${errorSlot}<p><button id="passkey-sign-in"${primary ? ' class="primary"' : ""} type="button" data-next="${esc(next)}">Sign in with a passkey</button></p>
<script type="module" src="${PASSKEY_SCRIPT}"></script>`;
}

/**
 * The page after a sign-in link (an invitation, or a new link from the owner) for someone with no
 * passkey: add one now, or go on.
 */
export function addPasskeyPage(next: string): Response {
  return html(
    `<h1>Add a passkey</h1>
<p class="public-lead">Next time, sign in with a passkey instead of a link. Your device or password manager keeps it.</p>
${errorSlot}<p><button id="passkey-add" class="primary" type="button" data-next="${esc(next)}">Add a passkey</button></p>
<p class="public-aside"><a href="${esc(next)}">Not now</a>. You can add one later from your account.</p>
<script type="module" src="${PASSKEY_SCRIPT}"></script>`,
    200,
    PASSKEY_HEADERS,
    "Add a passkey",
  );
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers },
  });

const refused = (code: string, error: string, status = 400) => json({ error, code }, status);

export function registerPasskeySignIn<E extends AppEnv>(
  app: Hono<E>,
  deps: (env: Cloudflare.Env) => Deps,
) {
  app.get(
    PASSKEY_SCRIPT,
    () =>
      new Response(PASSKEY_JS, {
        headers: {
          "Content-Type": "text/javascript; charset=utf-8",
          "Cache-Control": "public, max-age=300",
          "X-Content-Type-Options": "nosniff",
        },
      }),
  );

  // A challenge for signing in with any of this instance's passkeys.
  app.post("/sign-in/passkey/options", async (c) => {
    if (!fromThisSite(c.req.raw)) return refused("cross_site", "Sign in from this site.", 403);
    const d = deps(c.env);
    if (!(await d.accounts.instance()).owner) {
      return refused("unclaimed", "This instance has no owner yet.", 409);
    }
    const ip = c.req.header("CF-Connecting-IP") ?? "unknown";
    if (d.rateLimit && !(await d.rateLimit("write", `passkey:${ip}`))) {
      return refused("rate_limited", "Too many tries. Wait a minute, then try again.", 429);
    }
    return json(await signInOptions(d.passkeys, siteOf(c.req.url)));
  });

  // The browser's answer: a session for the passkey's account, and where to go.
  app.post("/sign-in/passkey", async (c) => {
    if (!fromThisSite(c.req.raw)) return refused("cross_site", "Sign in from this site.", 403);
    const d = deps(c.env);
    const body = (await c.req.json().catch(() => ({}))) as {
      response?: AuthenticationResponseJSON;
      next?: string;
    };
    const next = safeNext(body.next);
    const userId = body.response
      ? await signInWith(d.passkeys, siteOf(c.req.url), body.response)
      : null;
    // A suspended or deleted account has no account here, and so no session.
    const user = userId ? await d.accounts.account(userId) : null;
    if (!user) {
      console.log(JSON.stringify({ passkey_refused: userId ? "no account" : "not verified" }));
      return refused(
        "passkey_refused",
        "That passkey didn't sign you in here. Ask the instance's owner for a sign-in link.",
        401,
      );
    }
    const secret = await d.sessions.create(user.id, c.req.header("User-Agent") ?? null);
    return json({ next }, 200, { "Set-Cookie": sessionCookie(secret) });
  });

  // Add a passkey, for someone signed in: after an invitation link, or from the Account page.
  app.get("/sign-in/passkey/new", async (c) => {
    const d = deps(c.env);
    const next = safeNext(c.req.query("next"));
    const secret = readCookie(c.req.raw, SESSION_COOKIE);
    const user = secret ? await d.sessions.user(secret) : null;
    if (!user) {
      const back = `/sign-in/passkey/new?next=${encodeURIComponent(next)}`;
      return c.redirect(`/sign-in?next=${encodeURIComponent(back)}`, 302);
    }
    return addPasskeyPage(next);
  });
}

/**
 * Where to go after a sign-in link: the passkey page first for someone with none yet, when the
 * link was one the owner made (an invitation, or a new sign-in link for someone who lost theirs).
 */
export async function afterLink(d: Deps, userId: string, next: string): Promise<string> {
  if ((await d.passkeys.list(userId)).length > 0) return next;
  return `/sign-in/passkey/new?next=${encodeURIComponent(next)}`;
}

/**
 * The browser's half: turns the server's options (base64url JSON) into what
 * navigator.credentials takes, and its answer back, for the two buttons above. Plain script, no
 * build step; the pages load it under `script-src 'self'`.
 */
export const PASSKEY_JS = `const bytes = (s) => {
  const b = s.replace(/-/g, "+").replace(/_/g, "/");
  return Uint8Array.from(atob(b + "=".repeat((4 - (b.length % 4)) % 4)), (c) => c.charCodeAt(0));
};
const text = (buf) => {
  let s = "";
  for (const b of new Uint8Array(buf)) s += String.fromCharCode(b);
  return btoa(s).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "");
};
const ids = (list) => (list || []).map((c) => ({ ...c, id: bytes(c.id) }));
async function post(url, body) {
  const r = await fetch(url, {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body || {}),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || "Something went wrong. Try again.");
  return j;
}
function say(message) {
  const el = document.getElementById("passkey-error");
  if (!el) return;
  el.textContent = message;
  el.hidden = !message;
}
const answer = (cred, response) => ({
  id: cred.id,
  rawId: text(cred.rawId),
  type: cred.type,
  clientExtensionResults: cred.getClientExtensionResults(),
  authenticatorAttachment: cred.authenticatorAttachment || undefined,
  response,
});
async function signIn(button) {
  const o = await post("/sign-in/passkey/options");
  const cred = await navigator.credentials.get({
    publicKey: { ...o, challenge: bytes(o.challenge), allowCredentials: ids(o.allowCredentials) },
  });
  const r = cred.response;
  const done = await post("/sign-in/passkey", {
    next: button.dataset.next,
    response: answer(cred, {
      clientDataJSON: text(r.clientDataJSON),
      authenticatorData: text(r.authenticatorData),
      signature: text(r.signature),
      userHandle: r.userHandle ? text(r.userHandle) : undefined,
    }),
  });
  location.assign(done.next || "/");
}
async function add(button) {
  const o = await post("/api/v1/account/passkeys/options");
  const cred = await navigator.credentials.create({
    publicKey: {
      ...o,
      challenge: bytes(o.challenge),
      user: { ...o.user, id: bytes(o.user.id) },
      excludeCredentials: ids(o.excludeCredentials),
    },
  });
  const r = cred.response;
  await post("/api/v1/account/passkeys", {
    response: answer(cred, {
      clientDataJSON: text(r.clientDataJSON),
      attestationObject: text(r.attestationObject),
      transports: r.getTransports ? r.getTransports() : [],
    }),
  });
  location.assign(button.dataset.next || "/");
}
for (const [id, run] of [["passkey-sign-in", signIn], ["passkey-add", add]]) {
  const button = document.getElementById(id);
  if (!button) continue;
  if (!window.PublicKeyCredential || !navigator.credentials) {
    button.disabled = true;
    say("This browser can't use passkeys.");
    continue;
  }
  button.addEventListener("click", async () => {
    button.disabled = true;
    say("");
    try {
      await run(button);
    } catch (e) {
      say(
        e && (e.name === "NotAllowedError" || e.name === "AbortError")
          ? "No passkey was used. Try again."
          : (e && e.message) || "Something went wrong. Try again.",
      );
      button.disabled = false;
    }
  });
}
`;
