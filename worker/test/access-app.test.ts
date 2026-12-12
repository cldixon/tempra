import { describe, expect, test } from "bun:test";
import {
  type Api,
  cloudflareApi,
  ensureAccessApp,
  instanceHost,
  PERMISSIONS,
  SIGN_IN_PATH,
  type Want,
} from "../scripts/access-app";
import { ACCESS_PATH } from "../src/access-signin";

/** Access as an account holds it: what exists, and every write made. Nothing real is called. */
function fakeAccess(start: { idps?: unknown[]; policies?: unknown[]; apps?: unknown[] } = {}) {
  const state = {
    org: { auth_domain: "acme.cloudflareaccess.com" },
    idps: [...(start.idps ?? [{ id: "cf", type: "cloudflare" }])] as Record<string, unknown>[],
    policies: [...(start.policies ?? [])] as Record<string, unknown>[],
    apps: [...(start.apps ?? [])] as Record<string, unknown>[],
  };
  const writes: [string, string, unknown][] = [];
  let n = 0;
  const api: Api = async (method, path, body) => {
    if (method !== "GET") writes.push([method, path, body]);
    const b = body as Record<string, unknown>;
    if (path === "/access/organizations") return { ...state.org };
    if (path === "/workers/subdomain") return { subdomain: "acme-account" };
    if (path === "/access/identity_providers") {
      if (method === "GET") return state.idps;
      const made = { id: `idp-${++n}`, ...b };
      state.idps.push(made);
      return made;
    }
    if (path.startsWith("/access/policies")) {
      if (method === "GET") return state.policies;
      if (method === "POST") {
        const made = { id: `pol-${++n}`, ...b };
        state.policies.push(made);
        return made;
      }
      const id = path.split("/").at(-1);
      const i = state.policies.findIndex((p) => p.id === id);
      state.policies[i] = { id, ...b };
      return state.policies[i];
    }
    if (path.startsWith("/access/apps")) {
      if (method === "GET") return state.apps;
      const id = method === "POST" ? `app-${++n}` : path.split("/").at(-1);
      const made = { id, aud: `aud${id?.replace(/\W/g, "")}`, ...b };
      if (method === "POST") state.apps.push(made);
      else state.apps[state.apps.findIndex((a) => a.id === id)] = made;
      return made;
    }
    throw new Error(`unexpected ${method} ${path}`);
  };
  return { api, state, writes };
}

const LISTED: Want = {
  worker: "acme-docs",
  host: "docs.acme.example",
  title: "Acme docs",
  policy: { emails: ["Owner@Acme.example", "bob@acme.example", "owner@acme.example"] },
};

describe("the Access application for an instance's sign-in (TEMPRA-246)", () => {
  test("the path is the Worker's", () => {
    expect(SIGN_IN_PATH).toBe(ACCESS_PATH);
  });

  test("a fresh account gets the PIN login, a policy listing the people, and the one-path app", async () => {
    const f = fakeAccess();
    const got = await ensureAccessApp(f.api, LISTED);
    expect(got.team).toBe("acme.cloudflareaccess.com");
    expect(got.aud).toMatch(/^audapp/);
    expect(f.writes.map(([m, p]) => `${m} ${p}`)).toEqual([
      "POST /access/identity_providers",
      "POST /access/policies",
      "POST /access/apps",
    ]);
    const [, , policy] = f.writes[1] ?? [];
    expect(policy).toMatchObject({
      name: "acme-docs: sign-in",
      decision: "allow",
      // Cleaned, without repeats, in a stable order.
      include: [
        { email: { email: "bob@acme.example" } },
        { email: { email: "owner@acme.example" } },
      ],
    });
    const [, , app] = f.writes[2] ?? [];
    expect(app).toMatchObject({
      name: "Acme docs",
      domain: "docs.acme.example/sign-in/access",
      destinations: [{ type: "public", uri: "docs.acme.example/sign-in/access" }],
      type: "self_hosted",
      session_duration: "5m",
      allowed_idps: ["idp-1"],
      auto_redirect_to_identity: true,
      app_launcher_visible: false,
    });
  });

  test("anyone with a PIN: the policy includes the PIN login, not emails", async () => {
    const f = fakeAccess({ idps: [{ id: "otp", type: "onetimepin" }] });
    await ensureAccessApp(f.api, { ...LISTED, policy: { anyone: true } });
    expect(f.writes.map(([m, p]) => `${m} ${p}`)).toEqual([
      "POST /access/policies",
      "POST /access/apps",
    ]);
    expect(f.writes[0]?.[2]).toMatchObject({ include: [{ login_method: { id: "otp" } }] });
  });

  test("running again changes nothing; a new invitee or a drifted app is corrected", async () => {
    const f = fakeAccess();
    const first = await ensureAccessApp(f.api, LISTED);
    f.writes.length = 0;
    const again = await ensureAccessApp(f.api, LISTED);
    expect(again).toEqual({ ...first, changes: [] });
    expect(f.writes).toEqual([]);

    // Someone invited; someone lengthened the session in the dashboard.
    (f.state.apps[0] as Record<string, unknown>).session_duration = "24h";
    const synced = await ensureAccessApp(f.api, {
      ...LISTED,
      policy: { emails: ["owner@acme.example", "bob@acme.example", "cat@acme.example"] },
    });
    expect(synced.changes).toHaveLength(2);
    expect(synced.aud).toBe(first.aud);
    expect(f.writes.map(([m]) => m)).toEqual(["PUT", "PUT"]);
    expect((f.state.policies[0] as { include: unknown[] }).include).toHaveLength(3);
    expect((f.state.apps[0] as Record<string, unknown>).session_duration).toBe("5m");
    // Nothing it does not manage is touched, and nothing is deleted.
    expect(f.state.idps.map((i) => i.type)).toEqual(["cloudflare", "onetimepin"]);
    expect(f.state.apps).toHaveLength(1);
  });

  test("another app on the host, or one over the whole host, is left alone", async () => {
    const whole = { id: "other", domain: "docs.acme.example", aud: "x", name: "whole host" };
    const f = fakeAccess({ apps: [whole] });
    await ensureAccessApp(f.api, LISTED);
    expect(f.state.apps).toHaveLength(2);
    expect(f.state.apps[0]).toEqual(whole);
  });

  test("a dry run reads only", async () => {
    const f = fakeAccess();
    const got = await ensureAccessApp(f.api, LISTED, true);
    expect(f.writes).toEqual([]);
    expect(got.changes).toHaveLength(3);
    expect(got.aud).toBe("");
  });

  test("a listed policy needs someone in it", async () => {
    const f = fakeAccess();
    await expect(ensureAccessApp(f.api, { ...LISTED, policy: { emails: [] } })).rejects.toThrow(
      /at least one email/,
    );
    await expect(
      ensureAccessApp(f.api, { ...LISTED, policy: { emails: ["not-an-email"] } }),
    ).rejects.toThrow(/Not an email/);
    expect(f.writes).toEqual([]);
  });

  test("the host: the domain, else the Worker on the account's workers.dev", async () => {
    const f = fakeAccess();
    expect(await instanceHost(f.api, "acme-docs", "docs.acme.example")).toBe("docs.acme.example");
    expect(await instanceHost(f.api, "acme-docs", null)).toBe("acme-docs.acme-account.workers.dev");
  });

  test("a token without the permissions says which ones it needs", async () => {
    const api = cloudflareApi("acc", "t", (async () =>
      Response.json(
        { success: false, errors: [{ code: 10000, message: "Authentication error" }] },
        { status: 403 },
      )) as unknown as typeof fetch);
    await expect(ensureAccessApp(api, LISTED)).rejects.toThrow(PERMISSIONS);
  });
});
