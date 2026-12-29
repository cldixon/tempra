import { describe, expect, test } from "bun:test";
import { visit } from "../scripts/visit";

/* The end-to-end test's fetch: only Cloudflare's own "no Worker at this host" is asked again. */

const answers = (...list: [number, string][]) => {
  const asked: (string | undefined)[] = [];
  const fetcher = async (_url: string, init?: RequestInit) => {
    asked.push(init?.method);
    const [status, body] = list[Math.min(asked.length, list.length) - 1] as [number, string];
    return new Response(body, { status });
  };
  return { asked, opts: { fetcher, waitMs: 0, tries: 3 } };
};

describe("visit", () => {
  test("asks again while Cloudflare does not know the host, as text or JSON", async () => {
    const a = answers(
      [404, "error code: 1042"],
      [404, '{"status":404,"error_code":1042}'],
      [200, "ok"],
    );
    const r = await visit("https://x.workers.dev/mcp", { method: "POST" }, a.opts);
    expect(await r.text()).toBe("ok");
    expect(a.asked).toEqual(["POST", "POST", "POST"]);
  });

  test("the instance's own answers are never asked again, and their body can still be read", async () => {
    for (const own of [
      [404, '{"error":"No such route.","code":"no_route"}'],
      [404, "a page about error code: 1042 and more"],
      [500, '{"error":"Internal error.","code":"internal"}'],
      [500, "error code: 1042"],
    ] as [number, string][]) {
      const a = answers(own, [200, "ok"]);
      const r = await visit("https://x.workers.dev/", undefined, a.opts);
      expect([r.status, await r.text()]).toEqual(own);
      expect(a.asked).toHaveLength(1);
    }
  });

  test("gives up after its tries, with Cloudflare's answer", async () => {
    const a = answers([404, "error code: 1042"]);
    const r = await visit("https://x.workers.dev/", undefined, a.opts);
    expect(r.status).toBe(404);
    expect(a.asked).toHaveLength(3);
  });
});
