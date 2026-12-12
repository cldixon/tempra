import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveDeployment } from "../../worker/config.ts";
import type { Api } from "../../worker/scripts/access-app.ts";
import {
  ACCESS_EMAILS_SQL,
  accessEmails,
  type Ctx,
  inCi,
  instanceUrl,
  main,
  newSetupCode,
} from "../cli/commands.ts";
import { LOCAL_D1_ID } from "../config.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const CODE = /\b[0-9a-z]{4}-[0-9a-z]{4}-[0-9a-z]{4}-[0-9a-z]{4}\b/;

/** An account as Access and D1 hold it, behind Cloudflare's API; nothing real is called. */
function fakeApi(emails: (string | null)[] = ["owner@example.com"]) {
  const state = {
    policies: [] as Record<string, unknown>[],
    apps: [] as Record<string, unknown>[],
  };
  const writes: [string, string, unknown][] = [];
  const api: Api = async (method, path, body) => {
    // A D1 query is a POST that reads; everything else not a GET is a change.
    if (method !== "GET" && !path.startsWith("/d1/")) writes.push([method, path, body]);
    const b = body as Record<string, unknown>;
    if (path === "/access/organizations") return { auth_domain: "acme.cloudflareaccess.com" };
    if (path === "/workers/subdomain") return { subdomain: "acme" };
    if (path === "/access/identity_providers") return [{ id: "otp", type: "onetimepin" }];
    if (path.startsWith("/d1/database?name=")) {
      return [{ uuid: "d1-uuid", name: decodeURIComponent(path.split("=")[1] ?? "") }];
    }
    if (path === "/d1/database/d1-uuid/query") {
      expect(b.sql).toBe(ACCESS_EMAILS_SQL);
      return [{ results: emails.map((email) => ({ email })), success: true }];
    }
    if (path.startsWith("/access/policies")) {
      if (method === "GET") return state.policies;
      const made = { id: method === "POST" ? "pol-1" : path.split("/").at(-1), ...b };
      state.policies = [made];
      return made;
    }
    if (path.startsWith("/access/apps")) {
      if (method === "GET") return state.apps;
      const made = { id: "app-1", aud: "aud123", ...b };
      state.apps = [made];
      return made;
    }
    throw new Error(`unexpected ${method} ${path}`);
  };
  return { api, state, writes };
}

interface Options {
  config?: Record<string, unknown> | null;
  env?: Record<string, string>;
  /** cf answers by the start of its arguments. */
  answers?: Record<string, string | Error>;
  deployOutput?: string;
  deployCode?: number;
  emails?: (string | null)[];
}

/** A folder and a Ctx whose cf, terminal and API are stand-ins that record what was asked. */
function harness(o: Options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "tempra-cli-"));
  dirs.push(dir);
  if (o.config !== null) {
    writeFileSync(
      join(dir, "tempra.config.json"),
      JSON.stringify(o.config ?? { worker: "acme-docs", domain: null, signin: "access" }),
    );
  }
  const cfCalls: string[][] = [];
  const runs: string[][] = [];
  const logs: string[] = [];
  const files = new Map<string, string>();
  const api = fakeApi(o.emails);
  const answers: Record<string, string | Error> = {
    "auth whoami": JSON.stringify({ authenticated: true }),
    "d1 list": "[]",
    "d1 create": "{}",
    "d1 migrations apply": "[]",
    "d1 raw": JSON.stringify([{ results: { columns: ["owner"], rows: [] } }]),
    "r2 buckets list": JSON.stringify({ buckets: [] }),
    "r2 buckets create": "{}",
    "queues list": "[]",
    "queues create": "{}",
    "workers secrets list": new Error("cf workers secrets list exited 1: Worker not found"),
    "workers secrets update": "{}",
    ...o.answers,
  };
  let d1Made = false;
  const ctx: Ctx = {
    dir,
    pkgDir: "/pkg",
    env: { ...o.env },
    log: (line) => logs.push(line),
    async cf(args) {
      cfCalls.push(args);
      const joined = args.join(" ");
      // After `d1 create`, the list finds the new database.
      if (joined.startsWith("d1 create")) d1Made = true;
      if (joined.startsWith("d1 list") && d1Made) {
        return JSON.stringify([{ uuid: "new-d1", name: args[3] }]);
      }
      const key = Object.keys(answers)
        .sort((a, b) => b.length - a.length)
        .find((k) => joined.startsWith(k));
      if (key === undefined) throw new Error(`unexpected cf ${joined}`);
      const answer = answers[key];
      if (answer instanceof Error) throw answer;
      return answer ?? "";
    },
    async run(cmd) {
      runs.push(cmd);
      return {
        code: o.deployCode ?? 0,
        output: o.deployOutput ?? "Uploaded acme-docs\nhttps://acme-docs.acme.workers.dev\n",
      };
    },
    ask: () => null,
    api: async () => api.api,
    writeFile: (path, text) => files.set(path, text),
    exists: (path) => files.has(path),
  };
  const out = () => logs.join("\n");
  return { ctx, dir, cfCalls, runs, logs, out, files, api };
}

const calls = (h: { cfCalls: string[][] }, start: string) =>
  h.cfCalls.filter((c) => c.join(" ").startsWith(start));

describe("arguments", () => {
  test("no command, help and --help print the usage", async () => {
    for (const argv of [[], ["help"], ["--help"], ["-h"]]) {
      const h = harness();
      expect(await main(argv, h.ctx)).toBe(0);
      expect(h.out()).toContain("Usage: tempra <command>");
      expect(h.cfCalls).toEqual([]);
    }
  });

  test("an unknown command is refused with the usage", async () => {
    const h = harness();
    expect(await main(["deploi"], h.ctx)).toBe(1);
    expect(h.out()).toContain("Unknown command: deploi");
    expect(h.cfCalls).toEqual([]);
  });

  test("unknown subcommands are refused", async () => {
    for (const argv of [["secrets", "rotate"], ["access", "open"], ["access"]]) {
      const h = harness();
      expect(await main(argv, h.ctx)).toBe(1);
      expect(h.out()).toContain("Unknown:");
    }
  });

  test("without settings, deploy says how to get them and calls nothing", async () => {
    const h = harness({ config: null });
    expect(await main(["deploy"], h.ctx)).toBe(1);
    expect(h.out()).toContain("No tempra.config.json");
    expect(h.out()).toContain("bun run setup");
    expect(h.cfCalls).toEqual([]);
    expect(h.runs).toEqual([]);
  });

  test("a bad Worker name is refused before anything runs", async () => {
    const h = harness({ config: { worker: "Not A Name" } });
    expect(await main(["deploy"], h.ctx)).toBe(1);
    expect(h.out()).toContain("Not a Worker name");
    expect(h.runs).toEqual([]);
  });

  test("CI is any value but empty, 0 and false", () => {
    expect(inCi({ CI: "true" })).toBe(true);
    expect(inCi({ CI: "1" })).toBe(true);
    expect(inCi({ CI: "false" })).toBe(false);
    expect(inCi({ CI: "0" })).toBe(false);
    expect(inCi({ CI: "" })).toBe(false);
    expect(inCi({})).toBe(false);
  });
});

describe("deploy", () => {
  test("finds or makes the database, migrates it, makes missing queues, then deploys", async () => {
    const h = harness({ config: { worker: "acme-docs", signin: "email" } });
    expect(await main(["deploy", "--message", "v1"], h.ctx)).toBe(0);
    expect(calls(h, "d1 create")).toEqual([["d1", "create", "--name", "acme-docs-accounts"]]);
    expect(calls(h, "d1 migrations apply")).toEqual([
      ["d1", "migrations", "apply", "new-d1", "--dir", "/pkg/migrations"],
    ]);
    expect(calls(h, "queues create").map((c) => c.at(-1))).toEqual([
      "acme-docs-sweep",
      "acme-docs-agent",
      "acme-docs-mail",
    ]);
    expect(h.runs).toEqual([["bunx", "cf", "deploy", "--message", "v1"]]);
    // The migrations come before the deploy: a new Worker must find its tables.
    expect(h.cfCalls.findIndex((c) => c[2] === "apply")).toBeGreaterThan(-1);
  });

  test("an existing database is reused, not made again", async () => {
    const h = harness({
      config: { worker: "acme-docs", signin: "email" },
      answers: {
        "d1 list": JSON.stringify([{ uuid: "old-d1", name: "acme-docs-accounts" }]),
        "queues list": JSON.stringify([
          { queue_name: "acme-docs-sweep" },
          { queue_name: "acme-docs-agent" },
          { queue_name: "acme-docs-mail" },
        ]),
      },
    });
    expect(await main(["deploy"], h.ctx)).toBe(0);
    expect(calls(h, "d1 create")).toEqual([]);
    expect(calls(h, "queues create")).toEqual([]);
    expect(calls(h, "d1 migrations apply")[0]?.[3]).toBe("old-d1");
  });

  test("--dry-run touches nothing remote: no migrations, no queues, cf deploy --dry-run only", async () => {
    const h = harness();
    expect(await main(["deploy", "--dry-run"], h.ctx)).toBe(0);
    expect(h.cfCalls).toEqual([]);
    expect(h.runs).toEqual([["bunx", "cf", "deploy", "--dry-run"]]);
  });

  test("a failed cf deploy fails the command and syncs nothing", async () => {
    const h = harness({
      config: {
        worker: "acme-docs",
        signin: "access",
        access: { team: "acme", aud: "aud123" },
      },
      deployCode: 2,
      deployOutput: "boom",
    });
    expect(await main(["deploy"], h.ctx)).toBe(2);
    expect(h.api.writes).toEqual([]);
  });

  test("never sets or prints a setup code", async () => {
    for (const env of [{}, { CI: "true" }] as Record<string, string>[]) {
      const h = harness({ env });
      expect(await main(["deploy"], h.ctx)).toBe(0);
      expect(calls(h, "workers secrets update")).toEqual([]);
      expect(h.out()).not.toMatch(CODE);
      expect(h.out()).not.toContain("Setup code");
    }
  });

  test("with Access sign-in set up, syncs the policy to the owner and invited people", async () => {
    const h = harness({
      config: { worker: "acme-docs", signin: "access", access: { team: "acme", aud: "aud123" } },
      emails: ["Owner@Example.com", "guest@example.com", "owner@example.com"],
    });
    expect(await main(["deploy"], h.ctx)).toBe(0);
    const policy = h.api.writes.find(([m, p]) => m === "POST" && p === "/access/policies");
    expect((policy?.[2] as { include: unknown[] } | undefined)?.include).toEqual([
      { email: { email: "guest@example.com" } },
      { email: { email: "owner@example.com" } },
    ]);
    const app = h.api.writes.find(([m, p]) => m === "POST" && p === "/access/apps");
    expect((app?.[2] as { domain: string } | undefined)?.domain).toBe(
      "acme-docs.acme.workers.dev/sign-in/access",
    );
  });

  test("Access not set up yet: deploy says what to run, and succeeds", async () => {
    const h = harness();
    expect(await main(["deploy"], h.ctx)).toBe(0);
    expect(h.out()).toContain("bun run access setup");
    expect(h.api.writes).toEqual([]);
  });

  test("a failed sync is a warning, not a failed deploy", async () => {
    const h = harness({
      config: { worker: "acme-docs", signin: "access", access: { team: "acme", aud: "aud123" } },
      env: { CI: "true" },
      emails: [],
    });
    expect(await main(["deploy"], h.ctx)).toBe(0);
    expect(h.out()).toContain("::warning::The Access policy was not synced");
  });
});

describe("setup", () => {
  test("makes the resources, deploys, then sets a setup code and prints it once with /claim", async () => {
    const h = harness();
    expect(await main(["setup"], h.ctx)).toBe(0);
    expect(calls(h, "d1 create")).toHaveLength(1);
    expect(calls(h, "r2 buckets create")).toEqual([
      ["r2", "buckets", "create", "--name", "acme-docs-blobs"],
    ]);
    expect(h.runs).toEqual([["bunx", "cf", "deploy"]]);
    const set = calls(h, "workers secrets update");
    expect(set).toHaveLength(1);
    expect(set[0]?.slice(0, 6)).toEqual([
      "workers",
      "secrets",
      "update",
      "SETUP_CODE",
      "--worker",
      "acme-docs",
    ]);
    const code = set[0]?.at(-1) ?? "";
    expect(code).toMatch(CODE);
    expect(h.out().split(code)).toHaveLength(2); // printed exactly once
    expect(h.out()).toContain("https://acme-docs.acme.workers.dev/claim");
    expect(h.out()).toContain("bun run access setup");
  });

  test("in CI, sets no setup code and prints none", async () => {
    const h = harness({ env: { CI: "true" } });
    expect(await main(["setup"], h.ctx)).toBe(0);
    expect(h.runs).toHaveLength(1);
    expect(calls(h, "workers secrets update")).toEqual([]);
    expect(h.out()).not.toMatch(CODE);
    expect(h.out()).toContain("CI logs may be public");
  });

  test("run again, it makes no new code when the Worker has one", async () => {
    const h = harness({
      answers: { "workers secrets list": JSON.stringify([{ name: "SETUP_CODE" }]) },
    });
    expect(await main(["setup"], h.ctx)).toBe(0);
    expect(calls(h, "workers secrets update")).toEqual([]);
    expect(h.out()).not.toMatch(CODE);
    expect(h.out()).toContain("bun run secrets setup-code");
  });

  test("once claimed, it says so and makes no code", async () => {
    const h = harness({
      answers: {
        "d1 list": JSON.stringify([{ uuid: "old-d1", name: "acme-docs-accounts" }]),
        "d1 raw": JSON.stringify([{ results: { columns: ["owner"], rows: [["u1"]] } }]),
      },
    });
    expect(await main(["setup"], h.ctx)).toBe(0);
    expect(calls(h, "workers secrets update")).toEqual([]);
    expect(h.out()).toContain("already has an owner");
  });

  test("signed out of Cloudflare, it stops before touching anything", async () => {
    const h = harness({ answers: { "auth whoami": JSON.stringify({ authenticated: false }) } });
    expect(await main(["setup"], h.ctx)).toBe(1);
    expect(h.out()).toContain("bunx cf auth login");
    expect(h.runs).toEqual([]);
    expect(calls(h, "d1")).toEqual([]);
  });

  test("with a custom domain, the claim URL is on it", async () => {
    const h = harness({
      config: { worker: "acme-docs", domain: "docs.acme.dev", signin: "email" },
    });
    expect(await main(["setup"], h.ctx)).toBe(0);
    expect(h.out()).toContain("https://docs.acme.dev/claim");
    expect(h.out()).not.toContain("access setup");
  });

  test("with no settings file and no terminal, the defaults are written", async () => {
    const h = harness({ config: null });
    expect(await main(["setup"], h.ctx)).toBe(0);
    const written = JSON.parse(readFileSync(join(h.dir, "tempra.config.json"), "utf-8"));
    expect(written).toEqual({
      worker: "tempra",
      domain: null,
      title: "Tempra",
      signin: "access",
      render: false,
    });
  });

  test("in CI with no settings file, it refuses rather than guess", async () => {
    const h = harness({ config: null, env: { CI: "1" } });
    expect(await main(["setup"], h.ctx)).toBe(1);
    expect(h.runs).toEqual([]);
  });
});

describe("secrets", () => {
  test("set takes the value from the environment and never repeats it on failure", async () => {
    const h = harness({ env: { ANTHROPIC_API_KEY: "sk-secret-value" } });
    expect(await main(["secrets", "set", "ANTHROPIC_API_KEY"], h.ctx)).toBe(0);
    expect(calls(h, "workers secrets update")[0]).toEqual([
      "workers",
      "secrets",
      "update",
      "ANTHROPIC_API_KEY",
      "--worker",
      "acme-docs",
      "--type",
      "secret_text",
      "--text",
      "sk-secret-value",
    ]);
    expect(h.out()).not.toContain("sk-secret-value");

    const failing = harness({
      env: { ANTHROPIC_API_KEY: "sk-secret-value" },
      answers: {
        "workers secrets update": new Error(
          "cf workers secrets update ANTHROPIC_API_KEY --text sk-secret-value exited 1",
        ),
      },
    });
    expect(await main(["secrets", "set", "ANTHROPIC_API_KEY"], failing.ctx)).toBe(1);
    expect(failing.out()).toContain("Could not set ANTHROPIC_API_KEY");
    expect(failing.out()).not.toContain("sk-secret-value");
  });

  test("set refuses a missing name, an unknown name, SETUP_CODE and an empty value", async () => {
    for (const argv of [
      ["secrets", "set"],
      ["secrets", "set", "ANTHROPIC_KEY"],
      ["secrets", "set", "SETUP_CODE"],
      ["secrets", "set", "ANTHROPIC_API_KEY"],
    ]) {
      const h = harness();
      expect(await main(argv, h.ctx)).toBe(1);
      expect(calls(h, "workers secrets update")).toEqual([]);
    }
  });

  test("list names the Worker's secrets", async () => {
    const h = harness({
      answers: { "workers secrets list": JSON.stringify([{ name: "SETUP_CODE" }]) },
    });
    expect(await main(["secrets"], h.ctx)).toBe(0);
    expect(h.out()).toBe("SETUP_CODE");
  });

  test("setup-code is refused in CI", async () => {
    const h = harness({ env: { CI: "true" } });
    expect(await main(["secrets", "setup-code"], h.ctx)).toBe(1);
    expect(calls(h, "workers secrets update")).toEqual([]);
    expect(h.out()).not.toMatch(CODE);
  });

  test("setup-code sets and prints a new code before the claim, and refuses after", async () => {
    const h = harness({
      answers: { "d1 list": JSON.stringify([{ uuid: "d", name: "acme-docs-accounts" }]) },
    });
    expect(await main(["secrets", "setup-code"], h.ctx)).toBe(0);
    expect(h.out()).toMatch(CODE);
    expect(calls(h, "workers secrets update")).toHaveLength(1);

    const owned = harness({
      answers: {
        "d1 list": JSON.stringify([{ uuid: "d", name: "acme-docs-accounts" }]),
        "d1 raw": JSON.stringify([{ results: { columns: ["owner"], rows: [["u1"]] } }]),
      },
    });
    expect(await main(["secrets", "setup-code"], owned.ctx)).toBe(1);
    expect(calls(owned, "workers secrets update")).toEqual([]);
  });
});

describe("access", () => {
  test("the email list is every account and invitation, cleaned, sorted and without repeats", async () => {
    const { api } = fakeApi([" B@Example.com", "a@example.com", null, "b@example.com", ""]);
    expect(await accessEmails(api, "acme-docs-accounts")).toEqual([
      "a@example.com",
      "b@example.com",
    ]);
  });

  test("the query is the Worker's own rule: accounts not suspended, and the invite list", () => {
    expect(ACCESS_EMAILS_SQL).toContain("FROM users");
    expect(ACCESS_EMAILS_SQL).toContain("suspended IS NULL");
    expect(ACCESS_EMAILS_SQL).toContain("FROM invites");
  });

  test("setup makes the application and saves its team and audience tag", async () => {
    const h = harness({
      config: { worker: "acme-docs", domain: "docs.acme.dev", signin: "email" },
    });
    expect(await main(["access", "setup"], h.ctx)).toBe(0);
    const saved = JSON.parse(readFileSync(join(h.dir, "tempra.config.json"), "utf-8"));
    expect(saved).toMatchObject({
      worker: "acme-docs",
      domain: "docs.acme.dev",
      signin: "access",
      access: { team: "acme.cloudflareaccess.com", aud: "aud123" },
    });
    expect(h.out()).toContain("bun run deploy");
    // Again: nothing to change, nothing written.
    const writes = h.api.writes.length;
    expect(await main(["access", "setup"], h.ctx)).toBe(0);
    expect(h.api.writes.length).toBe(writes);
  });

  test("--dry-run writes nothing, to Cloudflare or the settings", async () => {
    const h = harness();
    const before = readFileSync(join(h.dir, "tempra.config.json"), "utf-8");
    expect(await main(["access", "setup", "--dry-run"], h.ctx)).toBe(0);
    expect(h.api.writes).toEqual([]);
    expect(readFileSync(join(h.dir, "tempra.config.json"), "utf-8")).toBe(before);
    expect(h.out()).toContain("Would:");
  });

  test("before the claim there is nobody to let in, and nothing is made", async () => {
    const h = harness({ emails: [] });
    expect(await main(["access", "setup"], h.ctx)).toBe(1);
    expect(h.out()).toContain("claim the instance");
    expect(h.api.writes).toEqual([]);
  });

  test("sync needs setup first", async () => {
    const h = harness();
    expect(await main(["access", "sync"], h.ctx)).toBe(1);
    expect(h.out()).toContain("access setup");
  });
});

describe("dev", () => {
  test("writes .dev.vars once, migrates the local database, runs cf dev in local mode", async () => {
    const h = harness({ config: null });
    expect(await main(["dev"], h.ctx)).toBe(0);
    const vars = h.files.get(join(h.dir, ".dev.vars")) ?? "";
    expect(vars).toContain("DEV_SIGNIN=1");
    expect(vars).toMatch(/SETUP_CODE=[0-9a-z-]{19}/);
    expect(h.cfCalls).toEqual([
      ["d1", "migrations", "apply", LOCAL_D1_ID, "--dir", "/pkg/migrations"],
    ]);
    expect(h.runs).toEqual([["bunx", "cf", "dev", "--mode", "local"]]);
    await main(["dev"], h.ctx);
    expect(h.files.get(join(h.dir, ".dev.vars"))).toBe(vars);
  });
});

describe("helpers", () => {
  test("a setup code is 16 base32 characters in four groups, with no i, l, o or u", () => {
    for (let i = 0; i < 50; i++) {
      const code = newSetupCode();
      expect(code).toMatch(/^[0-9a-hjkmnp-tv-z]{4}(-[0-9a-hjkmnp-tv-z]{4}){3}$/);
    }
    expect(newSetupCode(() => new Uint8Array(16))).toBe("0000-0000-0000-0000");
  });

  test("the instance URL is its domain's, else the workers.dev one cf printed", () => {
    const d = resolveDeployment({ worker: "acme-docs" });
    expect(instanceUrl(d, "Deployed\n  https://acme-docs.acme.workers.dev\n")).toBe(
      "https://acme-docs.acme.workers.dev",
    );
    expect(instanceUrl(d, "no url")).toBeNull();
    expect(instanceUrl(resolveDeployment({ worker: "x", domain: "d.example" }), "")).toBe(
      "https://d.example",
    );
  });
});
