import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import config, { deployment } from "../cloudflare.config";
import {
  defineTempra,
  defineTempraInstance,
  limiterNamespaces,
  loadTempraConfig,
  resolveDeployment,
  type TempraSettings,
} from "../config";
import renderConfig from "../render/cloudflare.config";

type Binding = {
  type?: string;
  name?: string;
  id?: string;
  namespace?: string;
  value?: string;
  worker?: string;
  exportName?: string;
};
type Built = {
  name: string;
  domains: string[];
  workersDev: boolean;
  previewUrls: boolean;
  triggers: { type: string; name?: string; maxBatchSize?: number; maxRetries?: number }[];
  exports: Record<string, unknown>;
  env: Record<string, Binding>;
};

/** This repository's Worker as cf builds it, for a `--mode` (none for `cf dev`, types, dry runs). */
async function local(mode?: string): Promise<Built> {
  return (await (
    await config({ isPreview: false, mode } as never)
  ).worker) as unknown as Built;
}

// TEMPRA-329: the hosted deployments (production, staging and per-PR previews on tempra.dev) were
// deleted on 2026-12-14, so this repository's config is local dev, type generation and dry runs
// only. An instance deploys from its own repository (defineTempraInstance, below).
describe("this repository's config is local dev only", () => {
  test("one Worker, no host, no workers.dev, the origin localhost", async () => {
    const w = await local();
    expect(w.name).toBe("tempra");
    expect(w.domains).toEqual([]);
    expect(w.workersDev).toBe(false);
    expect(w.previewUrls).toBe(false);
    expect(w.env.APP_ORIGIN?.value).toBe("http://localhost:8787");
    expect(w.env.ALIAS_HOSTS?.value).toBe("");
    expect(w.env.REDIRECT_HOSTS?.value).toBe("");
  });

  test("there are no modes: any --mode gives the same Worker", async () => {
    const none = JSON.stringify(await local());
    for (const mode of ["production", "staging", "preview", "local"]) {
      expect(JSON.stringify(await local(mode))).toBe(none);
    }
  });

  test("it names no hosted deployment, host or resource", async () => {
    const text = JSON.stringify([await local(), await (await renderConfig()).worker]);
    expect(text).not.toContain("tempra.dev");
    expect(text).not.toMatch(/-staging|-pr-|staging\.|pr-[0-9]/);
    // The hosted deployments' D1 and KV, kept as a fallback until deleted (TEMPRA-335): a
    // `--remote` script against this config must never reach them.
    expect(text).not.toContain("60dcce9c-4a20-44db-8d49-1ee040225c4d");
    expect(text).not.toContain("d66e1ceb-591e-419d-ba51-9cc32b87f658");
    expect(text).not.toContain("9e57232de5b940e4b2319f31da509f42");
    expect(text).not.toContain("b63bffc9b65743a99783013effb89324");
    // Nor their hand-picked rate-limit namespaces (1001 to 3003).
    const w = await local();
    for (const key of ["WRITE_LIMITER", "REQUEST_LIMITER", "SESSION_LIMITER"]) {
      expect(Number(w.env[key]?.namespace)).toBeGreaterThanOrEqual(10_000_000);
    }
    expect(deployment.limiters).toEqual(limiterNamespaces("tempra"));
  });

  test("D1 and KV are bound by id, so local D1 commands (scripts/cf.ts) know the database", async () => {
    const w = await local();
    expect(w.env.DB).toMatchObject({ type: "d1", name: "tempra-accounts" });
    expect(w.env.DB?.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(w.env.OAUTH_KV?.id).toMatch(/^[0-9a-f]{32}$/);
  });

  // TEMPRA-81, TEMPRA-222, TEMPRA-89: the three queues, sent to and consumed by the same Worker.
  test("the sweep, agent and mail queues are produced and consumed by the Worker", async () => {
    const w = await local();
    const consumer = (name?: string) =>
      w.triggers.find((t) => t.type === "queue" && t.name === name);
    expect(w.env.SWEEP_QUEUE?.name).toBe("tempra-sweep");
    expect(consumer("tempra-sweep")).toBeDefined();
    expect(w.env.AGENT_QUEUE?.name).toBe("tempra-agent");
    expect(consumer("tempra-agent")).toMatchObject({ maxBatchSize: 1, maxRetries: 1 });
    expect(w.env.MAIL_QUEUE?.name).toBe("tempra-mail");
    expect(consumer("tempra-mail")).toBeDefined();
    expect(w.env.EMAIL?.type).toBeDefined();
  });

  test("signs in by email", async () => {
    const w = await local();
    expect(w.env.SIGNIN?.value).toBe("email");
    expect(w.env.ACCESS_TEAM?.value).toBe("");
  });

  // TEMPRA-165: the diagram render Worker, built here only to check it (CI's standalone build).
  test("no RENDER locally; the render Worker builds, on the same bucket, reached by binding only", async () => {
    const w = await local();
    expect(w.env.RENDER).toBeUndefined();
    const render = (await (await renderConfig()).worker) as unknown as Built;
    expect(render.name).toBe("tempra-render");
    expect(render.env.BLOBS?.name).toBe(w.env.BLOBS?.name as string);
    expect(render.env.BROWSER?.type).toBe("browser");
    expect(Object.keys(render.exports)).toEqual(["Renderer"]);
    expect(render.domains).toEqual([]);
    expect(render.workersDev).toBe(false);
  });
});

// TEMPRA-243: an instance's settings file, its environment overrides and what it binds.
describe("an instance from tempra.config.json", () => {
  type Built = {
    name: string;
    domains: string[];
    workersDev: boolean;
    previewUrls: boolean;
    triggers: { type: string; name?: string }[];
    env: Record<string, Record<string, unknown>>;
  };
  async function build(settings: TempraSettings): Promise<Built> {
    return (await (
      await defineTempra(settings)({ isPreview: false } as never)
    ).worker) as unknown as Built;
  }
  function dirWith(file: object | null): string {
    const dir = mkdtempSync(join(tmpdir(), "tempra-instance-"));
    if (file) writeFileSync(join(dir, "tempra.config.json"), JSON.stringify(file));
    return dir;
  }

  test("only a worker: everything named after it, on workers.dev", async () => {
    const dir = dirWith({ worker: "acme-docs" });
    const settings = loadTempraConfig(dir, { env: {} });
    expect(settings).toEqual({ worker: "acme-docs" });
    const w = await build(settings);
    expect(w.name).toBe("acme-docs");
    expect(w.domains).toEqual([]);
    expect(w.workersDev).toBe(true);
    // workers.dev is its only route, but never a version's own preview URL.
    expect(w.previewUrls).toBe(false);
    // D1 by name alone and KV with no id: cf deploy finds or creates them.
    expect(w.env.DB).toEqual({ type: "d1", name: "acme-docs-accounts" });
    expect(w.env.OAUTH_KV).toEqual({ type: "kv" });
    expect(w.env.BLOBS).toMatchObject({ name: "acme-docs-blobs" });
    expect(w.env.SWEEP_QUEUE).toMatchObject({ name: "acme-docs-sweep" });
    expect(w.env.AGENT_QUEUE).toMatchObject({ name: "acme-docs-agent" });
    // No mail sender: no MAIL_QUEUE, its consumer or the 5-minute cron (TEMPRA-245).
    expect(w.env.MAIL_QUEUE).toBeUndefined();
    expect(w.triggers.filter((t) => t.type === "queue").map((t) => t.name)).toEqual([
      "acme-docs-sweep",
      "acme-docs-agent",
    ]);
    expect(
      w.triggers
        .filter((t) => t.type === "scheduled")
        .map((t) => (t as { schedule?: string }).schedule),
    ).toEqual(["30 4 * * *"]);
    expect(w.env.USAGE).toBeUndefined();
    // No `render: true`: no render Worker (TEMPRA-245).
    expect(w.env.RENDER).toBeUndefined();
    expect(w.env.LIBRARY).toMatchObject({ worker: "acme-docs" });
    // Nothing of the operator's: no site, mail sender, aliases or origin it cannot know.
    expect(w.env.EMAIL).toBeUndefined();
    expect(w.env.APP_ORIGIN).toMatchObject({ value: "" });
    expect(w.env.MAIL_FROM).toMatchObject({ value: "" });
    const ns = limiterNamespaces("acme-docs");
    expect(w.env.WRITE_LIMITER).toMatchObject({ namespace: ns.write });
    expect(w.env.REQUEST_LIMITER).toMatchObject({ namespace: ns.request });
    expect(w.env.SESSION_LIMITER).toMatchObject({ namespace: ns.session });
  });

  test('the file\'s mail.from binds mail; TEMPRA_MAIL_FROM overrides it, and "" turns it off', async () => {
    const dir = dirWith({
      worker: "acme-docs",
      domain: "docs.acme.dev",
      mail: { from: "hi@acme.dev" },
    });
    const settings = loadTempraConfig(dir, { env: {} });
    expect(resolveDeployment(settings).mailFrom).toBe("hi@acme.dev");
    const w = await build(settings);
    expect(w.env.MAIL_FROM).toMatchObject({ value: "hi@acme.dev" });
    expect(w.env.EMAIL).toBeDefined();
    expect(w.env.MAIL_QUEUE).toMatchObject({ name: "acme-docs-mail" });
    expect(
      resolveDeployment(loadTempraConfig(dir, { env: { TEMPRA_MAIL_FROM: "ci@acme.dev" } }))
        .mailFrom,
    ).toBe("ci@acme.dev");
    const off = loadTempraConfig(dir, { env: { TEMPRA_MAIL_FROM: "" } });
    expect(resolveDeployment(off).mailFrom).toBeUndefined();
    expect((await build(off)).env.EMAIL).toBeUndefined();
    expect(() => resolveDeployment({ worker: "x", mail: { from: "not an address" } })).toThrow(
      /mail.from/,
    );
  });

  test("render and a mail sender bind RENDER, EMAIL, MAIL_QUEUE and the 5-minute cron", async () => {
    const w = await build({ worker: "acme-docs", render: true, mailFrom: "docs@acme.example" });
    expect(w.env.RENDER).toMatchObject({ worker: "acme-docs-render", exportName: "Renderer" });
    expect(w.env.EMAIL).toBeDefined();
    expect(w.env.MAIL_QUEUE).toMatchObject({ name: "acme-docs-mail" });
    expect(w.triggers.filter((t) => t.type === "queue").map((t) => t.name)).toContain(
      "acme-docs-mail",
    );
    expect(
      w.triggers
        .filter((t) => t.type === "scheduled")
        .map((t) => (t as { schedule?: string }).schedule),
    ).toEqual(["30 4 * * *", "*/5 * * * *"]);
  });

  test("a domain: attached, workers.dev off, the origin from it", async () => {
    const w = await build({ worker: "acme-docs", domain: "docs.acme.example" });
    expect(w.domains).toEqual(["docs.acme.example"]);
    expect(w.workersDev).toBe(false);
    expect(w.previewUrls).toBe(false);
    expect(w.env.APP_ORIGIN).toMatchObject({ value: "https://docs.acme.example" });
  });

  test("local dev attaches nothing and binds no RENDER", async () => {
    const w = await build({ worker: "acme-docs", domain: "docs.acme.example", local: true });
    expect(w.domains).toEqual([]);
    expect(w.workersDev).toBe(false);
    expect(w.env.RENDER).toBeUndefined();
    expect(w.env.APP_ORIGIN).toMatchObject({ value: "http://localhost:8787" });
  });

  test("TEMPRA_* variables win over the file", () => {
    const dir = dirWith({
      worker: "acme-docs",
      domain: "docs.acme.example",
      title: "Acme",
      signin: "email",
      render: true,
    });
    const settings = loadTempraConfig(dir, {
      env: {
        TEMPRA_WORKER: "acme-ci",
        TEMPRA_DOMAIN: "",
        TEMPRA_TITLE: "Acme CI",
        TEMPRA_SIGNIN: "access",
        TEMPRA_RENDER: "false",
      },
    });
    expect(settings).toEqual({
      worker: "acme-ci",
      domain: null,
      title: "Acme CI",
      signin: "access",
      render: false,
    });
    expect(resolveDeployment(settings)).toMatchObject({
      name: "acme-ci",
      title: "Acme CI",
      signin: "access",
      renders: false,
    });
    expect(resolveDeployment(settings).host).toBeUndefined();
  });

  test("no file and no TEMPRA_WORKER is refused, unless defaults are allowed", () => {
    const dir = dirWith(null);
    expect(() => loadTempraConfig(dir, { env: {} })).toThrow(/No tempra\.config\.json/);
    expect(loadTempraConfig(dir, { env: { TEMPRA_WORKER: "from-ci" } }).worker).toBe("from-ci");
    expect(loadTempraConfig(dir, { env: {}, allowDefaults: true }).worker).toBe("tempra");
    expect(() => loadTempraConfig(dir, { env: { TEMPRA_CONFIG: "elsewhere.json" } })).toThrow(
      /doesn't exist/,
    );
  });

  test("bad settings are refused", () => {
    expect(() => resolveDeployment({ worker: "Not_A_Worker" })).toThrow(/Not a Worker name/);
    expect(() => resolveDeployment({ worker: "ok", signin: "magic" as never })).toThrow(/signin/);
    const dir = dirWith({ worker: "ok" });
    expect(() => loadTempraConfig(dir, { env: { TEMPRA_RENDER: "maybe" } })).toThrow(
      /TEMPRA_RENDER/,
    );
  });

  test("the example file loads", () => {
    const example = JSON.parse(
      readFileSync(join(import.meta.dir, "../tempra.config.example.json"), "utf8"),
    );
    const dir = dirWith(example);
    expect(resolveDeployment(loadTempraConfig(dir, { env: {} })).name).toBe(example.worker);
  });

  test("defineTempraInstance reads the file in its directory; --mode local needs none", async () => {
    const dir = dirWith({ worker: "acme-docs", domain: "docs.acme.example" });
    const w = (await (
      await defineTempraInstance({ dir })({ isPreview: false } as never)
    ).worker) as unknown as Built;
    expect(w.name).toBe("acme-docs");
    expect(w.domains).toEqual(["docs.acme.example"]);
    const local = (await (
      await defineTempraInstance({ dir: dirWith(null) })({
        isPreview: false,
        mode: "local",
      } as never)
    ).worker) as unknown as Built;
    expect(local.name).toBe("tempra");
    expect(local.domains).toEqual([]);
  });
});

// TEMPRA-246: how an instance signs in, bound as text vars for src/access-signin.ts.
describe("sign-in through Cloudflare Access, from settings", () => {
  type Env = Record<string, { value?: string }>;
  async function env(settings: TempraSettings): Promise<Env> {
    return (
      (await (
        await defineTempra(settings)({ isPreview: false } as never)
      ).worker) as {
        env: Env;
      }
    ).env;
  }
  const AUD = "a1b2c3d4e5f6";

  test("access: the mode, the team as a full domain and the audience tag", async () => {
    for (const team of ["acme", "acme.cloudflareaccess.com", " ACME.cloudflareaccess.com "]) {
      const e = await env({ worker: "acme-docs", signin: "access", access: { team, aud: AUD } });
      expect(e.SIGNIN?.value).toBe("access");
      expect(e.ACCESS_TEAM?.value).toBe("acme.cloudflareaccess.com");
      expect(e.ACCESS_AUD?.value).toBe(AUD);
    }
  });

  test("email, or nothing said: email links, and no application", async () => {
    for (const s of [{ worker: "acme-docs" }, { worker: "acme-docs", signin: "email" as const }]) {
      const e = await env(s);
      expect([e.SIGNIN?.value, e.ACCESS_TEAM?.value, e.ACCESS_AUD?.value]).toEqual([
        "email",
        "",
        "",
      ]);
    }
  });

  test("the file's access, and TEMPRA_ACCESS_* over it field by field", () => {
    const dir = dirWith({
      worker: "acme-docs",
      signin: "access",
      access: { team: "acme", aud: "fromfile" },
    });
    expect(loadTempraConfig(dir, { env: {} }).access).toEqual({ team: "acme", aud: "fromfile" });
    const ci = loadTempraConfig(dir, { env: { TEMPRA_ACCESS_AUD: AUD } });
    expect(resolveDeployment(ci).access).toEqual({ team: "acme.cloudflareaccess.com", aud: AUD });
    const fresh = loadTempraConfig(dirWith({ worker: "x" }), {
      env: { TEMPRA_SIGNIN: "access", TEMPRA_ACCESS_TEAM: "acme", TEMPRA_ACCESS_AUD: AUD },
    });
    expect(resolveDeployment(fresh)).toMatchObject({
      signin: "access",
      access: { team: "acme.cloudflareaccess.com", aud: AUD },
    });
    // Both cleared: no application.
    const cleared = loadTempraConfig(dir, {
      env: { TEMPRA_ACCESS_TEAM: "", TEMPRA_ACCESS_AUD: "" },
    });
    expect(resolveDeployment(cleared).access).toBeUndefined();
  });

  test("a bad team or audience tag is refused", () => {
    expect(() =>
      resolveDeployment({ worker: "x", access: { team: "https://acme.example", aud: AUD } }),
    ).toThrow(/access.team/);
    expect(() => resolveDeployment({ worker: "x", access: { team: "acme", aud: "" } })).toThrow(
      /access.aud/,
    );
  });
});

function dirWith(file: object | null): string {
  const dir = mkdtempSync(join(tmpdir(), "tempra-instance-"));
  if (file) writeFileSync(join(dir, "tempra.config.json"), JSON.stringify(file));
  return dir;
}

// TEMPRA-243: rate-limit namespaces are account-wide, so instances on one account must not share.
describe("rate-limit namespaces from the Worker's name", () => {
  test("deterministic, clear of the retired hosted ids, and different per name", () => {
    expect(limiterNamespaces("acme-docs")).toEqual(limiterNamespaces("acme-docs"));
    const names = ["tempra", "acme-docs", "acme-docs-2", "notes", "team-wiki", "a", "b"];
    const all = names.flatMap((n) => Object.values(limiterNamespaces(n)));
    expect(new Set(all).size).toBe(all.length);
    for (const id of all) {
      expect(id).toMatch(/^[1-9][0-9]*$/);
      const n = Number(id);
      expect(n).toBeGreaterThanOrEqual(10_000_000);
      expect(n).toBeLessThan(2 ** 31);
    }
    const ns = limiterNamespaces("notes");
    expect([Number(ns.request) - Number(ns.write), Number(ns.session) - Number(ns.write)]).toEqual([
      1, 2,
    ]);
  });
});
