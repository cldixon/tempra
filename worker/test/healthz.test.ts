import { afterEach, describe, expect, mock, setSystemTime, test } from "bun:test";

// `cloudflare:workers` only exists inside workerd; stub it for unit tests under bun.
mock.module("cloudflare:workers", () => ({ DurableObject: class {}, WorkerEntrypoint: class {} }));

const { default: worker } = await import("../src/index");

const ctx = {
  waitUntil() {},
  passThroughOnException() {},
  props: {},
} as unknown as ExecutionContext;

/** Just enough of D1, R2 and the Durable Object namespace for the health checks; counts R2 lists. */
function fakeEnv(opts: { r2Fails?: boolean } = {}) {
  const calls = { r2: 0 };
  const env = {
    DB: { prepare: () => ({ first: async () => ({ 1: 1 }) }) },
    BLOBS: {
      list: async () => {
        calls.r2++;
        if (opts.r2Fails) throw new Error("R2 unreachable at secret-host.internal");
        return { objects: [], delimitedPrefixes: [], truncated: false };
      },
    },
    LIBRARY: { idFromName: (n: string) => n, get: () => ({ ping: async () => "ok" }) },
  } as unknown as Env;
  return { env, calls };
}

// The checks are cached per isolate (this module); each test starts well past the last one's.
let clock = Date.parse("2030-01-01T00:00:00Z");
const later = (ms: number) => {
  clock += ms;
  setSystemTime(new Date(clock));
};
afterEach(() => setSystemTime());

const healthz = (env: Env) => worker.fetch(new Request("http://localhost/healthz"), env, ctx);

describe("GET /healthz", () => {
  test("checks D1, R2 and the Durable Object namespace; says only ok", async () => {
    later(3_600_000);
    const res = await healthz(fakeEnv().env);
    expect(res.status).toBe(200);
    const body: unknown = await res.json();
    expect(body).toEqual({ ok: true });
  });

  test("503 when one is down, without the error's text", async () => {
    later(3_600_000);
    const res = await healthz(fakeEnv({ r2Fails: true }).env);
    expect(res.status).toBe(503);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ ok: false });
    expect(text).not.toContain("secret-host");
  });

  test("the checks run at most once a minute per isolate; a failure is kept 10 s", async () => {
    later(3_600_000);
    const { env, calls } = fakeEnv();
    for (let i = 0; i < 5; i++) expect((await healthz(env)).status).toBe(200);
    expect(calls.r2).toBe(1);
    later(59_000);
    await healthz(env);
    expect(calls.r2).toBe(1);
    later(2_000);
    await healthz(env);
    expect(calls.r2).toBe(2);

    later(3_600_000);
    const down = fakeEnv({ r2Fails: true });
    expect((await healthz(down.env)).status).toBe(503);
    expect((await healthz(down.env)).status).toBe(503);
    expect(down.calls.r2).toBe(1);
    later(11_000);
    const up = fakeEnv();
    expect((await healthz(up.env)).status).toBe(200);
    expect(up.calls.r2).toBe(1);
  });
});
