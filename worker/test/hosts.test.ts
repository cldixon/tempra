import { describe, expect, test } from "bun:test";
import { aliasMoves, hostRedirect, hostsFrom, linkOrigin, ownHostnames } from "../src/hosts";
import { setup } from "./harness";

// TEMPRA-276 (tempra-dev decisions/the-app-at-tempra-dev.md): the app at tempra.dev, the landing
// page its signed-out home, app.tempra.dev kept as an alias, www redirected. Since TEMPRA-244 the
// landing page is not served by the app.

const HOSTS = hostsFrom({
  APP_ORIGIN: "https://tempra.dev",
  ALIAS_HOSTS: "app.tempra.dev",
  REDIRECT_HOSTS: "www.tempra.dev",
});

const HTML = { Accept: "text/html,application/xhtml+xml" };
const at = (url: string, init: RequestInit = {}) => new Request(url, init);

describe("hosts", () => {
  test("links from an alias or redirect host name the app's own host (TEMPRA-289)", () => {
    expect(linkOrigin("https://app.tempra.dev", HOSTS)).toBe("https://tempra.dev");
    expect(linkOrigin("https://www.tempra.dev", HOSTS)).toBe("https://tempra.dev");
    expect(linkOrigin("https://tempra.dev", HOSTS)).toBe("https://tempra.dev");
    expect(linkOrigin("https://pr-7.tempra.dev", HOSTS)).toBe("https://pr-7.tempra.dev");
    expect(linkOrigin("http://localhost:8787", HOSTS)).toBe("http://localhost:8787");
    expect(linkOrigin("https://app.tempra.dev", null)).toBe("https://app.tempra.dev");
  });

  test("a source_url names none of the deployment's hosts, whichever it came in on", () => {
    expect(ownHostnames("app.tempra.dev", HOSTS)).toEqual([
      "app.tempra.dev",
      "tempra.dev",
      "www.tempra.dev",
    ]);
    expect(ownHostnames("localhost", null)).toEqual(["localhost"]);
  });

  test("read from the bindings, the primary never its own alias", () => {
    expect(HOSTS).toEqual({
      primary: "tempra.dev",
      aliases: new Set(["app.tempra.dev"]),
      redirects: new Set(["www.tempra.dev"]),
    });
    expect(hostsFrom({})).toBeNull();
    expect(
      hostsFrom({
        APP_ORIGIN: "https://tempra.dev",
        ALIAS_HOSTS: " tempra.dev, ",
        REDIRECT_HOSTS: "",
      }),
    ).toEqual({ primary: "tempra.dev", aliases: new Set(), redirects: new Set() });
  });

  test("the primary and unnamed hosts are served as they are", () => {
    expect(
      hostRedirect(at("https://tempra.dev/cl_dixon/lib", { headers: HTML }), HOSTS),
    ).toBeNull();
    expect(hostRedirect(at("https://pr-7.tempra.dev/", { headers: HTML }), HOSTS)).toBeNull();
    expect(hostRedirect(at("http://localhost:8787/", { headers: HTML }), HOSTS)).toBeNull();
    expect(hostRedirect(at("https://app.tempra.dev/", { headers: HTML }), null)).toBeNull();
  });

  test("www goes to the apex for everything, keeping path and query", () => {
    for (const init of [{ headers: HTML }, {}, { method: "POST" }]) {
      const r = hostRedirect(at("https://www.tempra.dev/a/b?x=1", init), HOSTS);
      expect(r?.status).toBe(301);
      expect(r?.headers.get("Location")).toBe("https://tempra.dev/a/b?x=1");
    }
  });

  test("a browser's page load on the alias moves to the same path", () => {
    for (const path of [
      "/",
      "/cl_dixon/tempra-dev/process/workflow.md?panel=history",
      "/agents",
      "/sign-in",
      "/sign-in?next=%2Fcl_dixon",
      "/sign-in/link?t=abc&next=%2F",
      "/cl_dixon/lib/-/ledger.jsonl",
      "/unsubscribe?k=x",
    ]) {
      const r = hostRedirect(at(`https://app.tempra.dev${path}`, { headers: HTML }), HOSTS);
      expect(r?.status).toBe(308);
      expect(r?.headers.get("Location")).toBe(`https://tempra.dev${path}`);
    }
  });

  test("agents, OAuth and everything else stay on the alias", () => {
    const stays = [
      // Existing connections are bound to https://app.tempra.dev/mcp.
      at("https://app.tempra.dev/mcp", { method: "POST" }),
      at("https://app.tempra.dev/mcp", { headers: HTML }),
      at("https://app.tempra.dev/.well-known/oauth-protected-resource/mcp", { headers: HTML }),
      at("https://app.tempra.dev/.well-known/oauth-authorization-server"),
      at("https://app.tempra.dev/register", { method: "POST" }),
      at("https://app.tempra.dev/token", { method: "POST" }),
      // Consent, and the sign-in on its way back to it, keep the session on the flow's host.
      at("https://app.tempra.dev/authorize?client_id=x", { headers: HTML }),
      at("https://app.tempra.dev/sign-in?next=%2Fauthorize%3Fclient_id%3Dx", { headers: HTML }),
      at("https://app.tempra.dev/sign-in/link?t=abc&next=/authorize?x", { headers: HTML }),
      // The API, with a token or with nothing that asks for a page.
      at("https://app.tempra.dev/api/v1/libraries", { headers: { Authorization: "Bearer t" } }),
      at("https://app.tempra.dev/cl_dixon/lib/x.md", {
        headers: { ...HTML, Authorization: "Bearer t" },
      }),
      at("https://app.tempra.dev/api/v1/libraries", { headers: HTML }),
      at("https://app.tempra.dev/ul/abc", { method: "PUT" }),
      at("https://app.tempra.dev/healthz", { headers: HTML }),
      // Signed media links and images in an MCP App's iframe ask for no page.
      at("https://app.tempra.dev/cl_dixon/lib/-/media/abc", { headers: { Accept: "video/*" } }),
      at("https://app.tempra.dev/cl_dixon/lib/x.png", { headers: { Accept: "image/*" } }),
      // Writes are never redirected: one-click unsubscribe, sign-in's form, sign-out.
      at("https://app.tempra.dev/unsubscribe?k=x", { method: "POST" }),
      at("https://app.tempra.dev/sign-in", { method: "POST", headers: HTML }),
      at("https://app.tempra.dev/sign-out", { method: "POST", headers: HTML }),
    ];
    for (const req of stays) {
      expect([req.method, req.url, aliasMoves(req)]).toEqual([req.method, req.url, false]);
      expect(hostRedirect(req, HOSTS)).toBeNull();
    }
  });
});

describe("the signed-out home (TEMPRA-244: no landing page in the app)", () => {
  test("signed out, / goes to sign-in once the instance is claimed", async () => {
    const s = setup();
    const r = await s.anon.request("/", { headers: HTML });
    expect(r.status).toBe(302);
    expect(r.headers.get("Location")).toBe("/sign-in?next=%2F");
    const stale = await s.anon.request("/", { headers: { Cookie: "__Host-tempra_session=gone" } });
    expect(stale.status).toBe(302);
  });

  test("signed out on an unclaimed instance, / goes to /claim", async () => {
    const s = setup({ unclaimed: true });
    const r = await s.anon.request("/", { headers: HTML });
    expect(r.status).toBe(302);
    expect(r.headers.get("Location")).toBe("/claim");
  });

  test("signed in, / is the app, and the site's paths are not served", async () => {
    const s = setup();
    const r = await s.app.request("/", { headers: HTML });
    expect(r.status).toBe(200);
    expect(await r.text()).toContain('id="tempra-boot"');
    for (const path of ["/terms", "/privacy", "/robots.txt"]) {
      expect([path, (await s.anon.request(path)).status]).not.toEqual([path, 200]);
    }
  });

  test("the alias moves a browser to the host before the app sees it", async () => {
    const s = setup();
    Object.assign(s.env, {
      APP_ORIGIN: "https://tempra.dev",
      ALIAS_HOSTS: "app.tempra.dev",
      REDIRECT_HOSTS: "www.tempra.dev",
    });
    const page = await s.anon.request("https://app.tempra.dev/owner/demo", { headers: HTML });
    expect(page.status).toBe(308);
    expect(page.headers.get("Location")).toBe("https://tempra.dev/owner/demo");
    // The MCP endpoint answers on the alias as it always has (here: a challenge for a token).
    const mcp = await s.anon.request("https://app.tempra.dev/mcp", { method: "POST" });
    expect(mcp.status).toBe(401);
    expect(mcp.headers.get("WWW-Authenticate")).toContain(
      "https://app.tempra.dev/.well-known/oauth-protected-resource/mcp",
    );
  });
});
