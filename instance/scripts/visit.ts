/**
 * `fetch` for an instance deployed moments ago. For a while after a first deploy, some of
 * Cloudflare's servers do not know the new workers.dev address yet and answer for it themselves:
 * 404 with error 1042, "No Workers script was found for this host". It can come after requests
 * that worked, and the Worker never saw the request, so that one answer is asked for again, a
 * write too. Every other answer, any other 404 and any 500 included, is the instance's and is
 * returned as it is.
 */
export async function visit(
  url: string,
  init?: RequestInit,
  { tries = 20, waitMs = 3000, fetcher = fetch as Fetcher } = {},
): Promise<Response> {
  for (let i = 1; ; i++) {
    const r = await fetcher(url, init);
    if (i >= tries || !(await unknownHost(r))) return r;
    console.log(`Cloudflare does not know ${new URL(url).host} everywhere yet; asking again`);
    await Bun.sleep(waitMs);
  }
}

type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;

/** Whether this is Cloudflare's own answer for a workers.dev host it has no Worker for. */
async function unknownHost(r: Response): Promise<boolean> {
  if (r.status !== 404) return false;
  // Plain text to most callers ("error code: 1042"), JSON to one that accepts it.
  return /^error code: 1042\s*$|"error_code":\s*1042\b/.test(await r.clone().text());
}
