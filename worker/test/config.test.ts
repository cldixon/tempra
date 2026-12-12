import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import config, { deploymentFor, previewDeployment } from "../cloudflare.config";
import {
  defineTempra,
  defineTempraInstance,
  limiterNamespaces,
  loadTempraConfig,
  resolveDeployment,
  type TempraSettings,
} from "../config";
import renderConfig from "../render/cloudflare.config";

/** The metering and rate-limit bindings one deployment gets from cloudflare.config.ts. */
async function counters(mode: string) {
  const worker = (await (
    await config({ isPreview: false, mode } as never)
  ).worker) as {
    env: Record<string, { name?: string; namespace?: string }>;
  };
  return {
    usage: worker.env.USAGE?.name,
    write: worker.env.WRITE_LIMITER?.namespace,
    request: worker.env.REQUEST_LIMITER?.namespace,
    session: worker.env.SESSION_LIMITER?.namespace,
  };
}

// TEMPRA-76: staging metered into production's dataset and shared its limiter namespaces.
describe("each deployment meters and rate-limits on its own", () => {
  test("production is unchanged", async () => {
    expect(await counters("production")).toEqual({
      usage: "tempra_usage",
      write: "1001",
      request: "1002",
      session: "1003",
    });
  });

  test("staging and previews share nothing with production or each other", async () => {
    const all = [
      await counters("production"),
      await counters("staging"),
      // The preview mode reads its ids from the environment; the deployment itself is the same.
      (({ usage, limiters }) => ({
        usage,
        write: limiters?.write,
        request: limiters?.request,
        session: limiters?.session,
      }))(previewDeployment("7")),
    ];
    for (const key of ["usage", "write", "request", "session"] as const) {
      const values = all.map((c) => c[key]);
      expect(new Set(values).size).toBe(values.length);
    }
    // No namespace is used twice anywhere, within a deployment or across them.
    const namespaces = all.flatMap((c) => [c.write, c.request, c.session]);
    expect(namespaces.every(Boolean)).toBe(true);
    expect(new Set(namespaces).size).toBe(namespaces.length);
    expect(all[1]?.usage).toBe("tempra_usage_staging");
  });
});

// TEMPRA-81: the blob sweep's queue, sent to and consumed by the same Worker, one per deployment.
describe("each deployment has its own sweep queue", () => {
  async function sweepQueue(mode: string) {
    const worker = (await (
      await config({ isPreview: false, mode } as never)
    ).worker) as {
      env: Record<string, { name?: string }>;
      triggers: { type: string; name?: string }[];
    };
    return {
      producer: worker.env.SWEEP_QUEUE?.name,
      consumer: worker.triggers.find((t) => t.type === "queue")?.name,
    };
  }

  test("production, staging and previews", async () => {
    expect(await sweepQueue("production")).toEqual({
      producer: "tempra-sweep",
      consumer: "tempra-sweep",
    });
    expect(await sweepQueue("staging")).toEqual({
      producer: "tempra-sweep-staging",
      consumer: "tempra-sweep-staging",
    });
    expect(previewDeployment("7").queue).toBe("tempra-sweep-pr-7");
  });
});

// TEMPRA-222: the managed agent's queue, beside the sweep's, one per deployment.
describe("each deployment has its own agent queue", () => {
  async function agentQueue(mode: string) {
    const worker = (await (
      await config({ isPreview: false, mode } as never)
    ).worker) as {
      env: Record<string, { name?: string }>;
      triggers: { type: string; name?: string; maxBatchSize?: number; maxRetries?: number }[];
    };
    const consumer = worker.triggers.find(
      (t) => t.type === "queue" && t.name === worker.env.AGENT_QUEUE?.name,
    );
    return {
      producer: worker.env.AGENT_QUEUE?.name,
      consumer: consumer?.name,
      batch: consumer?.maxBatchSize,
      retries: consumer?.maxRetries,
    };
  }

  test("production, staging and previews", async () => {
    expect(await agentQueue("production")).toEqual({
      producer: "tempra-agent",
      consumer: "tempra-agent",
      batch: 1,
      retries: 1,
    });
    expect((await agentQueue("staging")).producer).toBe("tempra-agent-staging");
    expect((await agentQueue("staging")).consumer).toBe("tempra-agent-staging");
    expect(previewDeployment("7").agentQueue).toBe("tempra-agent-pr-7");
  });
});

// TEMPRA-284, TEMPRA-286: while production is invite-only, the landing page's one way in is the
// Sign in pill in its header, which signs people in or puts them on the list.
describe("the landing page's calls to action", () => {
  test("invite in production: Sign in, never Join now, Request access, Sign up or Get started", async () => {
    const site = new URL("../../site/src/", import.meta.url);
    const file = (p: string) => Bun.file(new URL(p, site));
    if (!(await file("pages/index.astro").exists())) return; // worker/ built on its own
    expect(await file("layouts/Base.astro").text()).toContain("/sign-in`}>Sign in</a>");
    for (const page of ["pages/index.astro", "layouts/Base.astro"]) {
      const text = await file(page).text();
      expect(text).not.toMatch(/Join now|Sign up|Get started|Request access|request-access/);
    }
  });
});

// TEMPRA-165: each deployment has its own diagram render Worker, bound as RENDER, on its own bucket.
describe("each deployment has its own render Worker", () => {
  type Binding = { type?: string; worker?: string; exportName?: string; name?: string };
  async function workers(mode: string | undefined) {
    const main = (await (
      await config({ isPreview: false, mode } as never)
    ).worker) as {
      name: string;
      env: Record<string, Binding>;
    };
    const render = (await (
      await renderConfig({ isPreview: false, mode } as never)
    ).worker) as {
      name: string;
      domains?: string[];
      workersDev?: boolean;
      exports: Record<string, unknown>;
      env: Record<string, Binding>;
    };
    return { main, render };
  }

  test("production and staging: names, the binding and the bucket", async () => {
    for (const [mode, name] of [
      ["production", "tempra-render"],
      ["staging", "tempra-render-staging"],
    ] as const) {
      const { main, render } = await workers(mode);
      expect(render.name).toBe(name);
      expect(main.env.RENDER).toMatchObject({ worker: name, exportName: "Renderer" });
      // The render Worker caches in its deployment's own bucket, under renders/.
      expect(render.env.BLOBS?.name).toBe(main.env.BLOBS?.name as string);
      expect(render.env.BROWSER?.type).toBe("browser");
      expect(Object.keys(render.exports)).toEqual(["Renderer"]);
      // Reached only through the binding.
      expect(render.domains).toEqual([]);
      expect(render.workersDev).toBe(false);
    }
    expect(deploymentFor("production").render).toBe("tempra-render");
    expect(previewDeployment("7").render).toBe("tempra-render-pr-7");
  });

  test("no mode (cf dev, types, dry runs): no RENDER binding, so renders are unavailable", async () => {
    const { main, render } = await workers(undefined);
    expect(main.env.RENDER).toBeUndefined();
    expect(render.name).toBe("tempra-render");
  });

  test("a preview's render Worker is named by TEMPRA_PR, on the preview's bucket", async () => {
    const before = process.env.TEMPRA_PR;
    process.env.TEMPRA_PR = "42";
    try {
      // The render Worker needs no D1 or KV ids, so it resolves before they exist.
      const render = (await (
        await renderConfig({ isPreview: false, mode: "preview" } as never)
      ).worker) as { name: string; env: Record<string, Binding> };
      expect(render.name).toBe("tempra-render-pr-42");
      expect(render.env.BLOBS?.name).toBe("tempra-blobs-pr-42");
    } finally {
      if (before === undefined) Reflect.deleteProperty(process.env, "TEMPRA_PR");
      else process.env.TEMPRA_PR = before;
    }
  });
});

// TEMPRA-276 (tempra-dev decisions/the-app-at-tempra-dev.md): the app at the apex, app.tempra.dev
// an alias, www a redirect. Built from the config alone, so a
// fresh account gets the same hosts from a deploy.
describe("hosts and the landing page", () => {
  async function worker(mode?: string) {
    return (await (
      await config({ isPreview: false, mode } as never)
    ).worker) as {
      domains: string[];
      env: Record<string, unknown>;
    };
  }

  test("production serves tempra.dev, keeps app.tempra.dev, redirects www", async () => {
    const w = await worker("production");
    expect(w.domains).toEqual(["tempra.dev", "app.tempra.dev", "www.tempra.dev"]);
    expect(w.env.APP_ORIGIN).toMatchObject({ value: "https://tempra.dev" });
    expect(w.env.ALIAS_HOSTS).toMatchObject({ value: "app.tempra.dev" });
    expect(w.env.REDIRECT_HOSTS).toMatchObject({ value: "www.tempra.dev" });
  });

  test("staging and previews have one host each", async () => {
    const w = await worker("staging");
    expect(w.domains).toEqual(["staging.tempra.dev"]);
    expect(previewDeployment("7")).toMatchObject({ host: "pr-7.tempra.dev" });
    expect(previewDeployment("7").aliases).toBeUndefined();
  });

  test("local dev attaches no host", async () => {
    const w = await worker();
    expect(w.domains).toEqual([]);
  });
});

// TEMPRA-243: the operator's three deployments are `defineTempra` over three sets of settings, and
// their config is exactly what cloudflare.config.ts made before instances. test/data/cloudflare-
// config.json is that config, recorded from the file as it was (no mode, production, staging and
// PR 7's preview, the main Worker and render/'s).
describe("the operator's deployments are unchanged by defineTempra", () => {
  test("every mode's config matches the recording", async () => {
    const saved = Object.fromEntries(
      ["TEMPRA_PR", "TEMPRA_PREVIEW_D1_ID", "TEMPRA_PREVIEW_KV_ID"].map((k) => [k, process.env[k]]),
    );
    Object.assign(process.env, {
      TEMPRA_PR: "7",
      TEMPRA_PREVIEW_D1_ID: "d1-id",
      TEMPRA_PREVIEW_KV_ID: "kv-id",
    });
    try {
      const want = JSON.parse(
        await Bun.file(new URL("./data/cloudflare-config.json", import.meta.url)).text(),
      );
      const have: Record<string, unknown> = {};
      for (const mode of [undefined, "production", "staging", "preview"]) {
        have[`main:${mode}`] = await config({ isPreview: false, mode } as never);
        have[`render:${mode}`] = await renderConfig({ isPreview: false, mode } as never);
      }
      expect(JSON.parse(JSON.stringify(have))).toEqual(want);
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) Reflect.deleteProperty(process.env, k);
        else process.env[k] = v;
      }
    }
  });

  test("a preview without its ids is refused, not bound by name", async () => {
    const before = { d1: process.env.TEMPRA_PREVIEW_D1_ID, pr: process.env.TEMPRA_PR };
    Reflect.deleteProperty(process.env, "TEMPRA_PREVIEW_D1_ID");
    process.env.TEMPRA_PR = "7";
    try {
      expect(() => config({ isPreview: false, mode: "preview" } as never)).toThrow(
        /ids are not set/,
      );
    } finally {
      if (before.d1 !== undefined) process.env.TEMPRA_PREVIEW_D1_ID = before.d1;
      if (before.pr === undefined) Reflect.deleteProperty(process.env, "TEMPRA_PR");
      else process.env.TEMPRA_PR = before.pr;
    }
  });
});

// TEMPRA-243: an instance's settings file, its environment overrides and what it binds.
describe("an instance from tempra.config.json", () => {
  type Built = {
    name: string;
    domains: string[];
    workersDev: boolean;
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
    expect(w.env.USAGE).toMatchObject({ name: "acme_docs_usage" });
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

  test("the operator's deployments sign in by email", async () => {
    for (const mode of [undefined, "production", "staging"]) {
      const w = (await (await config({ isPreview: false, mode } as never)).worker) as { env: Env };
      expect(w.env.SIGNIN?.value).toBe("email");
      expect(w.env.ACCESS_TEAM?.value).toBe("");
    }
    expect(previewDeployment("7").signin).toBe("email");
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
  test("deterministic, three apart from the operator's, and different per name", () => {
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

  test("the operator's hand-picked namespaces stay as they were", () => {
    expect(deploymentFor("production").limiters).toEqual({
      write: "1001",
      request: "1002",
      session: "1003",
    });
    expect(deploymentFor("staging").limiters.write).toBe("2001");
    expect(previewDeployment("7").limiters.write).toBe("3001");
  });
});
