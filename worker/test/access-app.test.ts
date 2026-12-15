import { describe, expect, test } from "bun:test";
import {
  type Api,
  allowed,
  cfApi,
  cloudflareApi,
  ensureAccessApp,
  ensureZeroTrust,
  instanceHost,
  noOrganization,
  PERMISSIONS,
  permissionError,
  SIGN_IN_PATH,
  teamName,
  teamTaken,
  UnsupportedCall,
  type Want,
  ZERO_TRUST_DASHBOARD,
  ZeroTrustByHand,
  zeroTrustTeam,
} from "../scripts/access-app";
import { ACCESS_PATH } from "../src/access-signin";

/** Access as an account holds it: what exists, and every write made. Nothing real is called. */
function fakeAccess(
  start: { idps?: unknown[]; policies?: unknown[]; apps?: unknown[]; org?: boolean } = {},
) {
  const state = {
    org: start.org === false ? null : { auth_domain: "acme.cloudflareaccess.com" },
    idps: [...(start.idps ?? [{ id: "cf", type: "cloudflare" }])] as Record<string, unknown>[],
    policies: [...(start.policies ?? [])] as Record<string, unknown>[],
    apps: [...(start.apps ?? [])] as Record<string, unknown>[],
  };
  const writes: [string, string, unknown][] = [];
  let n = 0;
  const api: Api = async (method, path, body) => {
    if (method !== "GET") writes.push([method, path, body]);
    const b = body as Record<string, unknown>;
    if (path === "/access/organizations") {
      if (method === "POST") {
        if (b.auth_domain === "taken.cloudflareaccess.com")
          throw new Error("POST: 400 [12000] auth_domain taken");
        state.org = { auth_domain: String(b.auth_domain) };
        return state.org;
      }
      if (!state.org) throw new Error("GET /access/organizations: 404 [9999] not found");
      return { ...state.org };
    }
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

const WANT: Want = {
  worker: "acme-docs",
  host: "docs.acme.example",
  title: "Acme docs",
  owner: "owner@acme.example",
};

/** The policy an instance had before TEMPRA-325: a list of the owner's and invited emails. */
const LISTED_POLICY = {
  id: "pol-old",
  name: "acme-docs: sign-in",
  decision: "allow",
  include: [{ email: { email: "owner@acme.example" } }, { email: { email: "bob@acme.example" } }],
  exclude: [],
  require: [],
};

describe("the Access application for an instance's sign-in (TEMPRA-246)", () => {
  test("the path is the Worker's", () => {
    expect(SIGN_IN_PATH).toBe(ACCESS_PATH);
  });

  test("a fresh account gets the PIN login, a policy for the owner alone, and the one-path app", async () => {
    const f = fakeAccess();
    const got = await ensureAccessApp(f.api, WANT);
    expect(got.team).toBe("acme.cloudflareaccess.com");
    expect(got.aud).toMatch(/^audapp/);
    expect(f.writes.map(([m, p]) => `${m} ${p}`)).toEqual([
      "POST /access/identity_providers",
      "POST /access/policies",
      "POST /access/apps",
    ]);
    const [, , policy] = f.writes[1] ?? [];
    expect(policy).toEqual({
      name: "acme-docs: sign-in",
      decision: "allow",
      // Only the owner is mailed a PIN, so no stranger takes a seat (TEMPRA-327).
      include: [{ email: { email: "owner@acme.example" } }],
      exclude: [],
      require: [],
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

  test("an older policy (invited emails, or anyone with a PIN) is converged to the owner's, in place, once", async () => {
    const anyone = { ...LISTED_POLICY, include: [{ login_method: { id: "otp" } }] };
    for (const old of [LISTED_POLICY, anyone]) {
      const f = fakeAccess({ idps: [{ id: "otp", type: "onetimepin" }], policies: [old] });
      const first = await ensureAccessApp(f.api, WANT);
      expect(first.changes[0]).toContain('correct the policy "acme-docs: sign-in"');
      expect(first.changes[0]).toContain("only owner@acme.example");
      expect(f.writes[0]?.slice(0, 2)).toEqual(["PUT", "/access/policies/pol-old"]);
      expect(f.state.policies).toEqual([
        expect.objectContaining({
          id: "pol-old",
          include: [{ email: { email: "owner@acme.example" } }],
        }),
      ]);
      f.writes.length = 0;
      const again = await ensureAccessApp(f.api, WANT);
      expect(again.changes).toEqual([]);
      expect(f.writes).toEqual([]);
    }
  });

  test("before there is an owner the policy lets nobody through; once there is, the owner", async () => {
    const f = fakeAccess();
    const first = await ensureAccessApp(f.api, { ...WANT, owner: null });
    expect(first.changes.join(" ")).toContain("nobody until the instance has an owner");
    expect(f.state.policies[0]).toMatchObject({
      include: [{ email_domain: { domain: "invalid" } }],
    });
    expect(allowed(null)).toEqual([{ email_domain: { domain: "invalid" } }]);
    await ensureAccessApp(f.api, WANT);
    expect(f.state.policies).toHaveLength(1);
    expect(f.state.policies[0]).toMatchObject({
      include: [{ email: { email: "owner@acme.example" } }],
    });
  });

  test("running again changes nothing; a drifted app or policy is corrected", async () => {
    const f = fakeAccess();
    const first = await ensureAccessApp(f.api, WANT);
    f.writes.length = 0;
    const again = await ensureAccessApp(f.api, WANT);
    expect(again).toEqual({ ...first, changes: [] });
    expect(f.writes).toEqual([]);

    // Someone lengthened the session and added a require rule in the dashboard.
    (f.state.apps[0] as Record<string, unknown>).session_duration = "24h";
    (f.state.policies[0] as Record<string, unknown>).require = [{ geo: { country_code: "PT" } }];
    const corrected = await ensureAccessApp(f.api, WANT);
    expect(corrected.changes).toHaveLength(2);
    expect(corrected.aud).toBe(first.aud);
    expect(f.writes.map(([m]) => m)).toEqual(["PUT", "PUT"]);
    expect((f.state.apps[0] as Record<string, unknown>).session_duration).toBe("5m");
    // Nothing it does not manage is touched, and nothing is deleted.
    expect(f.state.idps.map((i) => i.type)).toEqual(["cloudflare", "onetimepin"]);
    expect(f.state.apps).toHaveLength(1);
  });

  test("another app on the host, or one over the whole host, is left alone", async () => {
    const whole = { id: "other", domain: "docs.acme.example", aud: "x", name: "whole host" };
    const f = fakeAccess({ apps: [whole] });
    await ensureAccessApp(f.api, WANT);
    expect(f.state.apps).toHaveLength(2);
    expect(f.state.apps[0]).toEqual(whole);
  });

  test("a dry run reads only", async () => {
    const f = fakeAccess();
    const got = await ensureAccessApp(f.api, WANT, true);
    expect(f.writes).toEqual([]);
    expect(got.changes).toHaveLength(3);
    expect(got.aud).toBe("");
  });

  test("without a Zero Trust organization it says so and writes nothing", async () => {
    const f = fakeAccess({ org: false });
    await expect(ensureAccessApp(f.api, WANT)).rejects.toThrow(/no Zero Trust organization/);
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
    await expect(ensureAccessApp(api, WANT)).rejects.toThrow(PERMISSIONS);
  });
});

describe("the Zero Trust organization", () => {
  test("found, it is used; missing, it is made on the team named after the Worker", async () => {
    const found = fakeAccess();
    expect(await ensureZeroTrust(found.api, { team: "acme-docs", name: "Acme" })).toEqual({
      team: "acme.cloudflareaccess.com",
      created: false,
    });
    expect(found.writes).toEqual([]);

    const none = fakeAccess({ org: false });
    expect(await zeroTrustTeam(none.api)).toBeNull();
    expect(await ensureZeroTrust(none.api, { team: "acme-docs", name: "Acme" })).toEqual({
      team: "acme-docs.cloudflareaccess.com",
      created: true,
    });
    expect(none.writes).toEqual([
      [
        "POST",
        "/access/organizations",
        { name: "Acme", auth_domain: "acme-docs.cloudflareaccess.com" },
      ],
    ]);
    // Again: found, nothing made.
    none.writes.length = 0;
    expect((await ensureZeroTrust(none.api, { team: "acme-docs", name: "Acme" })).created).toBe(
      false,
    );
    expect(none.writes).toEqual([]);
  });

  test("a team name another account holds gets a suffix; a dry run makes nothing", async () => {
    const f = fakeAccess({ org: false });
    const got = await ensureZeroTrust(f.api, { team: "taken", name: "Acme" }, false, () => "x7k2");
    expect(got.team).toBe("taken-x7k2.cloudflareaccess.com");
    const dry = fakeAccess({ org: false });
    expect(
      (await ensureZeroTrust(dry.api, { team: "acme-docs", name: "Acme" }, true)).created,
    ).toBe(true);
    expect(dry.writes).toEqual([]);
  });

  test("a refusal for want of permission is not taken for a missing organization", async () => {
    const refused: Api = async () => {
      throw new Error("cf zero-trust organization get exited 1: [10000] Authentication error");
    };
    await expect(zeroTrustTeam(refused)).rejects.toThrow(/10000/);
    await expect(ensureZeroTrust(refused, { team: "t", name: "n" })).rejects.toThrow(/10000/);
    expect(permissionError(new Error("GET /x: 403 Forbidden"))).toBe(true);
    expect(permissionError(new Error("[9999] not found"))).toBe(false);
  });

  test("a refusal that is not about the name says what to click, naming the team", async () => {
    const f = fakeAccess({ org: false });
    const billing: Api = async (method, path, body) => {
      if (method === "POST" && path === "/access/organizations") {
        throw new Error(
          "cf zero-trust organization create exited 1:\n│ [12006] the account has no Zero Trust plan",
        );
      }
      return f.api(method, path, body);
    };
    const e = await ensureZeroTrust(billing, { team: "acme-docs", name: "Acme" }).catch(
      (x: unknown) => x,
    );
    expect(e).toBeInstanceOf(ZeroTrustByHand);
    const text = String((e as Error).message);
    expect(text).toContain("[12006] the account has no Zero Trust plan");
    expect(text).toContain(ZERO_TRUST_DASHBOARD);
    expect(text).toContain("team name acme-docs");
    expect(text).toContain("Zero Trust Free plan");
    expect(text).toContain("payment method");
    expect(text).toContain("bun run setup");
    // One try: a refusal that is not about the name is not retried under other names.
    expect(f.writes).toEqual([]);
  });

  test("no organization is told from other failures, which are not taken for none", async () => {
    expect(noOrganization(new Error("GET /access/organizations: 404 [9999] not found"))).toBe(true);
    expect(noOrganization(new Error("[12100] access.api.error.not_found"))).toBe(true);
    expect(noOrganization(new Error("[10000] Authentication error"))).toBe(false);
    const broken: Api = async () => {
      throw new Error("cf zero-trust organization get exited 1: 500 Internal Server Error");
    };
    await expect(zeroTrustTeam(broken)).rejects.toThrow(/500/);
    const empty: Api = async () => ({ name: "", auth_domain: "" });
    expect(await zeroTrustTeam(empty)).toBeNull();
    expect(teamTaken(new Error("[12000] auth_domain is already taken"))).toBe(true);
    expect(teamTaken(new Error("[12006] no plan"))).toBe(false);
  });

  test("team names come from the Worker's name", () => {
    expect(teamName("acme-docs")).toBe("acme-docs");
    expect(teamName("acme-docs", "ab12")).toBe("acme-docs-ab12");
  });
});

describe("Cloudflare's API through cf", () => {
  test("each call is a cf command, with the body as --body; the output is parsed", async () => {
    const ran: string[][] = [];
    const api = cfApi(async (args) => {
      ran.push(args);
      return args.includes("list") ? "[]" : '{"ok":true}';
    });
    await api("GET", "/access/organizations");
    await api("POST", "/access/organizations", {
      name: "n",
      auth_domain: "t.cloudflareaccess.com",
    });
    await api("GET", "/access/identity_providers");
    await api("POST", "/access/identity_providers", { type: "onetimepin" });
    await api("GET", "/access/policies");
    await api("POST", "/access/policies", { name: "p" });
    await api("PUT", "/access/policies/pol-1", { name: "p" });
    expect(await api("GET", "/access/apps")).toEqual([]);
    await api("POST", "/access/apps", { name: "a" });
    expect(await api("PUT", "/access/apps/app-1", { name: "a" })).toEqual({ ok: true });
    await api("POST", "/d1/database/db-1/query", { sql: "SELECT 1", params: [] });
    expect(ran).toEqual([
      ["zero-trust", "organization", "get"],
      [
        "zero-trust",
        "organization",
        "create",
        "--body",
        '{"name":"n","auth_domain":"t.cloudflareaccess.com"}',
      ],
      ["zero-trust", "identity-providers", "list"],
      ["zero-trust", "identity-providers", "create", "--body", '{"type":"onetimepin"}'],
      ["zero-trust", "access", "policies", "list"],
      ["zero-trust", "access", "policies", "create", "--body", '{"name":"p"}'],
      ["zero-trust", "access", "policies", "update", "pol-1", "--body", '{"name":"p"}'],
      ["zero-trust", "access", "applications", "list"],
      ["zero-trust", "access", "applications", "create", "--body", '{"name":"a"}'],
      ["zero-trust", "access", "applications", "update", "app-1", "--body", '{"name":"a"}'],
      ["d1", "query", "db-1", "--body", '{"sql":"SELECT 1","params":[]}'],
    ]);
  });

  test("a call cf has no command for is refused, not guessed", async () => {
    const api = cfApi(async () => "{}");
    await expect(api("GET", "/workers/subdomain")).rejects.toBeInstanceOf(UnsupportedCall);
    await expect(api("PATCH", "/access/apps/x")).rejects.toBeInstanceOf(UnsupportedCall);
  });
});
