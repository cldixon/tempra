/**
 * Cloudflare's API as the instance CLI calls it: through cf's own commands, or, for what cf has no
 * command for, with an API token.
 */

export type Api = (
  method: "GET" | "POST" | "PUT" | "PATCH",
  path: string,
  body?: unknown,
) => Promise<unknown>;

/** Whether an API error is a missing permission rather than a missing thing. */
export function permissionError(e: unknown): boolean {
  return /\b(401|403)\b|\[10000\]|\b10000\b|Authentication error|not authorized|Unauthorized/i.test(
    String((e as Error)?.message ?? e),
  );
}

/** Runs cf with these arguments and resolves to its output (scripts/cf-run.ts `cf`, or a stand-in). */
export type CfRun = (args: string[]) => Promise<string>;

/**
 * Cloudflare's API through cf's own commands, so they run with whatever cf is signed in with: the
 * owner's `cf auth login` session (whose default scopes include D1) or
 * CLOUDFLARE_API_TOKEN. cf picks the account (CLOUDFLARE_ACCOUNT_ID when the login reaches
 * several). Only the calls this file and the instance CLI make are mapped; any other is refused.
 * cf prints the API's `result` unwrapped.
 */
export function cfApi(run: CfRun): Api {
  const body = (b: unknown) => ["--body", JSON.stringify(b ?? {})];
  const routes: [string, RegExp, (m: RegExpMatchArray, b: unknown) => string[]][] = [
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

/** A call cf has no command for (which Worker holds a domain, for one). */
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
      throw new Error(`${method} ${path}: ${r.status} ${what}.`);
    }
    return json.result;
  };
}
