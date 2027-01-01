import { expect, test } from "bun:test";
import worker, { createWorker, editedDay } from "./worker";

const env = {
  ASSETS: {
    fetch: async (request: Request) =>
      new Response(`asset ${new URL(request.url).pathname}`, { headers: { "X-Asset": "1" } }),
  },
};

test("the apex serves assets with security headers", async () => {
  const r = await worker.fetch(new Request("https://tempra.dev/"), env);
  expect(await r.text()).toBe("asset /");
  expect(r.headers.get("X-Asset")).toBe("1");
  expect(r.headers.get("Content-Security-Policy")).toContain("default-src 'none'");
  expect(r.headers.get("X-Content-Type-Options")).toBe("nosniff");
});

test("every page is dark, whatever the system (TEMPRA-285)", async () => {
  // Base.astro is every page's layout; the tokens' light-dark() follow the root's data-theme.
  const layout = await Bun.file(new URL("./src/layouts/Base.astro", import.meta.url)).text();
  expect(layout).toContain('<html lang="en" data-theme="dark">');
});

test("an SVG may style itself inline, and nothing more", async () => {
  const svgEnv = {
    ASSETS: {
      fetch: async () => new Response("<svg/>", { headers: { "Content-Type": "image/svg+xml" } }),
    },
  };
  const r = await worker.fetch(new Request("https://tempra.dev/_astro/favicon.svg"), svgEnv);
  expect(r.headers.get("Content-Security-Policy")).toBe(
    "default-src 'none'; style-src 'unsafe-inline'",
  );
});

test("the landing page's byline says the day it is served, in the app's words (TEMPRA-286)", async () => {
  const page =
    '<p>Tempra · edited <time data-edited datetime="2026-01-01">Jan 1</time></p><time>kept</time>';
  const htmlEnv = {
    ASSETS: {
      fetch: async () =>
        new Response(page, { headers: { "Content-Type": "text/html", ETag: '"build"' } }),
    },
  };
  const dated = createWorker(() => new Date("2026-11-05T09:00:00Z"));
  const r = await dated.fetch(new Request("https://tempra.dev/"), htmlEnv);
  const text = await r.text();
  expect(text).toContain('<time data-edited datetime="2026-11-05">Nov 5</time>');
  expect(text).toContain("<time>kept</time>");
  expect(r.headers.get("ETag")).toBeNull();
  expect(r.headers.get("Cache-Control")).toBe("no-cache");
  expect(r.headers.get("Content-Security-Policy")).toContain("default-src 'none'");
  expect(editedDay(new Date("2026-12-31T23:59:00Z")).text).toBe("Dec 31");
});

test("a page is never answered 304 from the build's ETag; hashed files keep theirs", async () => {
  const seen: (string | null)[] = [];
  const spyEnv = {
    ASSETS: {
      fetch: async (request: Request) => {
        seen.push(request.headers.get("If-None-Match"));
        return new Response("x");
      },
    },
  };
  const headers = { "If-None-Match": '"build"' };
  await worker.fetch(new Request("https://tempra.dev/", { headers }), spyEnv);
  await worker.fetch(new Request("https://tempra.dev/_astro/Base.x.css", { headers }), spyEnv);
  expect(seen).toEqual([null, '"build"']);
});

test("www goes to the apex, keeping the path and query", async () => {
  const r = await worker.fetch(new Request("https://www.tempra.dev/docs?x=1"), env);
  expect(r.status).toBe(301);
  expect(r.headers.get("Location")).toBe("https://tempra.dev/docs?x=1");
});

test("the Worker has tempra.dev and www as custom domains", async () => {
  const config = await Bun.file(new URL("./wrangler.jsonc", import.meta.url)).text();
  expect(config).toContain('{ "pattern": "tempra.dev", "custom_domain": true }');
  expect(config).toContain('{ "pattern": "www.tempra.dev", "custom_domain": true }');
});

test("the landing page is a doc with the one command and one control, Get started", async () => {
  const page = await Bun.file(new URL("./src/pages/index.astro", import.meta.url)).text();
  const layout = await Bun.file(new URL("./src/layouts/Base.astro", import.meta.url)).text();
  const shared = await Bun.file(new URL("./src/site.ts", import.meta.url)).text();
  expect(page).toContain("Docs for agents, for humans.");
  expect(page).toContain("<time data-edited");
  expect(page).toContain("{CREATE}");
  expect(shared).toContain('"bun create tempra my-tempra"');
  expect(page).not.toContain('class="button');
  expect(layout.match(/class="button/g)?.length).toBe(1);
  expect(layout).toContain('href="/docs">Get started</a>');
});

test("nothing is left of a hosted service: no sign-in, sign-up, terms or MCP at tempra.dev", async () => {
  const glob = new Bun.Glob("src/**/*.{astro,ts}");
  const root = new URL(".", import.meta.url).pathname;
  for await (const file of glob.scan(root)) {
    const text = await Bun.file(`${root}${file}`).text();
    for (const gone of [
      "/sign-in",
      "sign-up",
      "waitlist",
      "tempra.dev/mcp",
      "/terms",
      "/privacy",
    ]) {
      expect(`${file}: ${text.includes(gone) ? gone : ""}`).toBe(`${file}: `);
    }
  }
});

test("the docs are one page with the commands an owner runs", async () => {
  const docs = await Bun.file(new URL("./src/pages/docs.astro", import.meta.url)).text();
  for (const said of [
    "{CREATE}",
    "bun run setup",
    "bun run update",
    "bun run sign-in-link",
    "bun run setup --from",
    "bun run destroy",
    "bun run ci",
    "bun run secrets set ANTHROPIC_API_KEY",
    "bun run secrets set BRUTAL_INGEST_KEY",
    "https://<your-host>/mcp",
  ]) {
    expect(docs).toContain(said);
  }
  const pages = [
    ...new Bun.Glob("*.astro").scanSync(new URL("./src/pages", import.meta.url).pathname),
  ];
  expect(pages.sort()).toEqual(["404.astro", "docs.astro", "index.astro"]);
});
