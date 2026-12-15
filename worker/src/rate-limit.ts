import type { TokenInfo } from "./auth";
import { sha256Hex } from "./format/hash";
import { StoreError } from "./store/errors";

/**
 * Per-minute rate limits (tempra-dev: service/limits): tokens and connected apps by request and by
 * the account's writes; a browser session by request alone (TEMPRA-80), so agents spending the
 * account's write budget never lock its person out of the app.
 */

/** Seconds a client over a per-minute limit is told to wait (`Retry-After`): the limiters' period. */
export const RETRY_AFTER_S = 60;

export interface RateLimitDeps {
  /**
   * True when the call may go ahead; absent means no limits (tests, local dev). `render` is the
   * MCP render cap per account (TEMPRA-166), keyed `render:<account>` on WRITE_LIMITER, whose
   * limit (60 a minute) is the render limit too.
   */
  rateLimit?: (kind: "write" | "request" | "session" | "render", key: string) => Promise<boolean>;
}

/** MCP tools that change a library. */
export const WRITE_TOOLS = new Set([
  "write",
  "edit",
  "move",
  "delete",
  "batch",
  "attach",
  "revert",
  "verify",
  "comment",
  "create_library",
]);

/** Who a request counts against: a per-token (or per-connection) key and the account. */
export interface Admission {
  key: string;
  /** The account: the handle of the person the caller acts for. */
  account: string;
  library?: string;
}

export function tokenAdmission(token: TokenInfo): Admission {
  // Grants approved before A1 carry no owner handle; their library id stands in until reconnected.
  return {
    key: `${token.id}|${token.library.id}|${token.actor}`,
    // The person it acts for (a member's agents spend the member's budget, not the owner's).
    account: token.person || token.library.owner || token.library.id,
    library: token.library.id,
  };
}

/**
 * Admits a request (and a write); 429 when it is over a per-minute limit. `limited: false` admits
 * without these limits: a person in the web UI, held to their session's own (admitSession).
 */
export async function admit(
  d: RateLimitDeps,
  who: Admission,
  write: boolean,
  limited = true,
): Promise<void> {
  const { key, account } = who;
  if (limited && d.rateLimit && !(await d.rateLimit("request", key))) {
    throw new StoreError(429, "rate_limited", "Too many requests from this token; slow down.");
  }
  if (limited && write && d.rateLimit && !(await d.rateLimit("write", account))) {
    throw new StoreError(
      429,
      "rate_limited",
      "Too many writes to this account in the last minute; slow down.",
    );
  }
}

/**
 * Admits a request made with a session cookie (TEMPRA-80): every page, API call and feed upgrade
 * of one browser session, keyed by the session's stored hash (the cookie's secret never leaves
 * the Worker). Per session, as a token is limited per token; a second session takes a sign-in
 * link, and those are limited too. 429 when over SESSION_LIMITER's per-minute limit.
 */
export async function admitSession(d: RateLimitDeps, secret: string): Promise<void> {
  if (d.rateLimit && !(await d.rateLimit("session", `session:${sha256Hex(secret)}`))) {
    throw new StoreError(
      429,
      "rate_limited",
      "Too many requests from this browser session; wait a minute.",
    );
  }
}

/** Whether a JSON-RPC body (one message or a batch) calls a tool that writes. */
export function mcpWrites(body: unknown): boolean {
  const msgs = Array.isArray(body) ? body : [body];
  return msgs.some((m) => {
    const msg = m as { method?: string; params?: { name?: string } };
    return msg?.method === "tools/call" && WRITE_TOOLS.has(String(msg.params?.name ?? ""));
  });
}
