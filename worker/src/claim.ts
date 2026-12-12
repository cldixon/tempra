import type { Context, Hono } from "hono";
import type { Deps } from "./app";
import { emailOk } from "./claim-owner";
import { sha256Hex } from "./format/hash";
import { alertNotice, esc, invalid, messageBody, messagePage } from "./oauth/pages";
import { fromThisSite } from "./origin";
import { readCookie, SESSION_COOKIE, sessionCookie } from "./session";
import { html } from "./signin";

/**
 * Claiming an instance (TEMPRA-244; tempra-dev `service/instances.md`, `decisions/self-hosted-instances.md`):
 * a fresh deployment has no owner. Its first person opens /claim, gives the one-time setup code
 * (the Worker secret SETUP_CODE) and their email, and becomes the owner: their account is made
 * (or found) and signed in, landing on first run. Once there is an owner, /claim says so and the
 * code works no more. A server page, like sign-in: no script, the same headers.
 */

type AppEnv = { Bindings: Cloudflare.Env };
type C = Context<AppEnv>;

const TITLE = "Claim this Tempra";

/** The setup code as the owner may type it: trimmed, any case, spaces and dashes ignored. */
export const normalizeCode = (code: string) => code.replace(/[\s-]+/g, "").toLowerCase();

/**
 * Whether `given` is the setup code, in constant time: both are hashed first, so the comparison
 * takes the same steps whatever is typed and its length gives nothing away.
 */
export function setupCodeMatches(expected: string | undefined, given: string): boolean {
  const want = expected ? normalizeCode(expected) : "";
  if (!want) return false;
  const a = sha256Hex(want);
  const b = sha256Hex(normalizeCode(given));
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function claimForm(opts: { email?: string; error?: string; field?: "code" | "email" } = {}) {
  const err = opts.error ? alertNotice("claim-error", opts.error) : "";
  return `<h1>${TITLE}</h1>
<p class="public-lead">This Tempra has no owner yet. Enter the setup code from its deploy and your email to become its owner.</p>
${err}<form method="post" action="/claim" class="stack">
<label class="field">Setup code
<input id="code" name="code" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" required autofocus${invalid("claim-error", opts.field === "code")}></label>
<label class="field">Your email
<input id="email" name="email" type="text" inputmode="email" autocomplete="email" autocapitalize="off" spellcheck="false" required value="${esc(opts.email ?? "")}"${invalid("claim-error", opts.field === "email")}></label>
<p><button class="primary" type="submit">Claim</button></p></form>`;
}

const claimed = () =>
  html(
    messageBody("Already claimed", "This Tempra has an owner. Sign in instead.", {
      href: "/sign-in",
      label: "Go to sign in",
    }),
    200,
    {},
    "Already claimed",
  );

const noCode = () =>
  html(
    messageBody(
      "No setup code",
      "This Tempra has no owner and no setup code to claim it with. Set the SETUP_CODE secret, then come back.",
      null,
    ),
    503,
    {},
    "No setup code",
  );

export function registerClaimRoutes<E extends AppEnv>(
  app: Hono<E>,
  deps: (env: Cloudflare.Env) => Deps,
) {
  app.get("/claim", async (c) => {
    const d = deps(c.env);
    if ((await d.accounts.instance()).owner) return claimed();
    if (!c.env.SETUP_CODE) return noCode();
    return html(claimForm(), 200, {}, TITLE);
  });

  app.post("/claim", async (c) => {
    const cc = c as unknown as C;
    if (!fromThisSite(cc.req.raw)) {
      return messagePage("Refused", "Claim from this site.", 403, null);
    }
    const d = deps(c.env);
    if ((await d.accounts.instance()).owner) return claimed();
    const expected = c.env.SETUP_CODE;
    if (!expected) return noCode();
    // Guessing is bounded per address, on the write limiter's own keys (60 a minute); the code
    // itself is long and random, so this only keeps a scanner's traffic down.
    const ip = c.req.header("CF-Connecting-IP") ?? "unknown";
    if (d.rateLimit && !(await d.rateLimit("write", `claim:${ip}`))) {
      return html(
        claimForm({ error: "Too many tries. Wait a minute, then try again.", field: "code" }),
        429,
        { "Retry-After": "60" },
        TITLE,
      );
    }
    const form = await c.req.formData();
    const email = String(form.get("email") ?? "")
      .trim()
      .toLowerCase();
    if (!setupCodeMatches(expected, String(form.get("code") ?? ""))) {
      return html(
        claimForm({ email, error: "That setup code is not right.", field: "code" }),
        400,
        {},
        TITLE,
      );
    }
    if (!emailOk(email)) {
      return html(
        claimForm({ email, error: "That does not look like an email address.", field: "email" }),
        400,
        {},
        TITLE,
      );
    }
    const owner = await d.accounts.claim(email);
    // Another claim won the race: the code is dead now.
    if (!owner) return claimed();
    // Whoever was signed in on this browser is signed out of it: the owner is signed in instead.
    const old = readCookie(cc.req.raw, SESSION_COOKIE);
    if (old) await d.sessions.end(old).catch(() => {});
    const secret = await d.sessions.create(owner.id, c.req.header("User-Agent") ?? null);
    console.log(JSON.stringify({ instance_claimed: owner.handle }));
    // `/` sends a person with no libraries on to first run (Welcome).
    return new Response(null, {
      status: 303,
      headers: { Location: "/", "Set-Cookie": sessionCookie(secret), "Cache-Control": "no-store" },
    });
  });
}
