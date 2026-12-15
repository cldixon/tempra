import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  askSettings,
  domainProblem,
  workerNameFrom,
  workerNameProblem,
} from "../../instance/cli/settings.ts";
import { loadTempraConfig, resolveDeployment } from "../../worker/config.ts";
import { DEPLOY_WORKFLOW, files, parseArgs, scaffold, setupArgs } from "../src/scaffold.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const VERSIONS = { instance: "^0.2.0", cf: "1.0.0-beta.9", wrangler: "4.142.0" };

/** Answers questions in order, then blank (the default) for the rest. */
function answering(...answers: string[]) {
  const asked: string[] = [];
  return {
    asked,
    ask: (q: string) => {
      asked.push(q);
      return answers.shift() ?? "";
    },
  };
}

describe("scaffold", () => {
  test("writes the instance folder into an empty directory", () => {
    const dir = mkdtempSync(join(tmpdir(), "create-tempra-"));
    dirs.push(dir);
    const settings = askSettings(() => null, { worker: "acme-docs" });
    const written = scaffold(dir, "acme-docs", settings, VERSIONS);
    expect(written).toEqual([
      ".github/workflows/deploy.yml",
      ".gitignore",
      "README.md",
      "cloudflare.config.ts",
      "package.json",
      "tempra.config.json",
      "wrangler.config.ts",
    ]);

    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf-8"));
    expect(pkg.dependencies).toEqual({
      "@tempra/instance": "^0.2.0",
      cf: "1.0.0-beta.9",
      wrangler: "4.142.0",
    });
    expect(pkg.scripts).toEqual({
      setup: "tempra setup",
      status: "tempra status",
      deploy: "tempra deploy",
      update: "tempra update",
      logs: "tempra logs",
      mail: "tempra mail",
      dev: "tempra dev",
      secrets: "tempra secrets",
      access: "tempra access",
      ci: "tempra ci",
      destroy: "tempra destroy",
    });
    expect(readFileSync(join(dir, "cloudflare.config.ts"), "utf-8")).toContain(
      'import { defineTempra } from "@tempra/instance/config"',
    );
    expect(readFileSync(join(dir, "wrangler.config.ts"), "utf-8")).toBe(
      'export { default } from "@tempra/instance/wrangler";\n',
    );
    expect(readFileSync(join(dir, ".gitignore"), "utf-8")).toContain(".dev.vars");

    // The settings file is one the Worker's own config reads.
    const file = loadTempraConfig(dir, { env: {} });
    expect(file).toEqual({
      worker: "acme-docs",
      domain: null,
      title: "Tempra",
      signin: "access",
      render: false,
    });
    expect(resolveDeployment(file).d1.name).toBe("acme-docs-accounts");
  });

  test("the deploy workflow deploys on push to main with the token, and never runs setup", () => {
    expect(DEPLOY_WORKFLOW).toContain("branches: [main]");
    expect(DEPLOY_WORKFLOW).toContain("secrets.CLOUDFLARE_API_TOKEN");
    expect(DEPLOY_WORKFLOW).toContain("bun run deploy");
    expect(DEPLOY_WORKFLOW).not.toMatch(/run setup|secrets setup-code/);
    expect(DEPLOY_WORKFLOW).toContain("bun install --frozen-lockfile");
    // The token comes from `bun run ci`, and needs nothing for Access.
    expect(DEPLOY_WORKFLOW).toContain("bun run ci");
    expect(DEPLOY_WORKFLOW).toContain("no Access permissions");
  });

  test("the deploy workflow gives the secrets to the deploy step only, and pins its actions", () => {
    type Step = { name?: string; uses?: string; run?: string; env?: Record<string, string> };
    const wf = Bun.YAML.parse(DEPLOY_WORKFLOW) as {
      env?: Record<string, string>;
      jobs: { deploy: { env?: Record<string, string>; steps: Step[] } };
    };
    const job = wf.jobs.deploy;
    const secretRef = /secrets\.CLOUDFLARE_(API_TOKEN|ACCOUNT_ID)\s*}}/;
    // Neither the workflow nor the job holds a secret's value; only whether the token is set.
    expect(JSON.stringify(wf.env ?? {})).not.toMatch(secretRef);
    expect(JSON.stringify(job.env ?? {})).not.toMatch(secretRef);
    const expr = (e: string) => `\${{ ${e} }}`;
    expect(job.env?.HAS_TOKEN).toBe(expr("secrets.CLOUDFLARE_API_TOKEN != ''"));
    const holding = job.steps.filter((s) => secretRef.test(JSON.stringify(s.env ?? {})));
    expect(holding.map((s) => s.name)).toEqual(["Deploy"]);
    expect(holding[0]?.env?.CLOUDFLARE_API_TOKEN).toBe(expr("secrets.CLOUDFLARE_API_TOKEN"));
    expect(holding[0]?.run).toContain("bun run deploy");
    // bun install (packages' install scripts) runs without them.
    const install = job.steps.find((s) => s.run?.includes("bun install"));
    expect(install?.env).toBeUndefined();
    // Every action is pinned to a full commit, its version in a comment.
    const uses = job.steps.flatMap((s) => (s.uses ? [s.uses] : []));
    expect(uses).toHaveLength(2);
    for (const u of uses) expect(u).toMatch(/^[\w-]+\/[\w-]+@[0-9a-f]{40}$/);
    expect(DEPLOY_WORKFLOW).toMatch(/actions\/checkout@[0-9a-f]{40} # v\d+\.\d+\.\d+/);
    expect(DEPLOY_WORKFLOW).toMatch(/oven-sh\/setup-bun@[0-9a-f]{40} # v\d+\.\d+\.\d+/);
  });

  test("the README tells the one-command flow, and nothing of access sync", () => {
    const readme = files("acme-docs", VERSIONS)["README.md"] ?? "";
    expect(readme).toContain("bun run setup");
    expect(readme).toContain("bun run ci");
    expect(readme).toContain("--email");
    expect(readme).toContain("invitation works at once");
    expect(readme).not.toContain("access sync");
  });

  test("the README names every script, and how mail, updates and the end go", () => {
    const f = files("acme-docs", VERSIONS);
    const readme = f["README.md"] ?? "";
    const scripts = Object.keys(JSON.parse(f["package.json"] ?? "{}").scripts);
    for (const name of scripts) expect(readme).toContain(`bun run ${name}`);
    expect(readme).toContain("bun run mail setup");
    expect(readme).toContain("On workers.dev there is");
    expect(readme).toContain("bun run update");
    expect(readme).toContain("type the\nWorker's name");
    expect(readme).toContain("each\ninvitation gives you a link to send");
  });
});

describe("arguments", () => {
  test("the folder, flags with or without =, and --no-setup", () => {
    expect(
      parseArgs([
        "my-docs",
        "--worker",
        "Team-Docs",
        "--domain=Docs.Acme.dev",
        "--email",
        "ann@example.com",
        "--no-setup",
      ]),
    ).toEqual({
      folder: "my-docs",
      noSetup: true,
      given: { worker: "team-docs", domain: "docs.acme.dev" },
      email: "ann@example.com",
    });
    expect(parseArgs([])).toEqual({ folder: "my-tempra", noSetup: false, given: {} });
    expect(parseArgs(["--from", "./x.tgz", "here"])).toMatchObject({
      folder: "here",
      from: "./x.tgz",
    });
  });

  test('--domain "" (or bare) is workers.dev; an unknown option is refused', () => {
    expect(parseArgs(["x", "--domain", ""]).given).toEqual({ domain: "" });
    expect(parseArgs(["x", "--domain", "--no-setup"]).given).toEqual({ domain: "" });
    expect(() => parseArgs(["x", "--domian", "a.b"])).toThrow("Unknown option --domian");
  });

  test("without a terminal the flags are the answers: the domain is kept, nothing asked", () => {
    const a = answering();
    const { given } = parseArgs(["x", "--worker", "team-docs", "--domain", "docs.acme.dev"]);
    expect(askSettings(() => null, { worker: "x" }, given)).toMatchObject({
      worker: "team-docs",
      domain: "docs.acme.dev",
    });
    expect(askSettings(a.ask, { worker: "x" }, { domain: "" }).domain).toBeNull();
    expect(a.asked).toHaveLength(1); // only the Worker's name
    expect(() => askSettings(a.ask, {}, { domain: "not a domain" })).toThrow();
    expect(() => askSettings(a.ask, {}, { worker: "Bad Name" })).toThrow();
  });

  test("the owner's email goes on to tempra setup", () => {
    expect(setupArgs("ann@example.com")).toEqual(["--email", "ann@example.com"]);
    expect(setupArgs()).toEqual([]);
  });
});

describe("questions", () => {
  test("blank answers take the defaults; the render Worker is not asked about", () => {
    const a = answering();
    expect(askSettings(a.ask, { worker: "my-docs" })).toEqual({
      worker: "my-docs",
      domain: null,
      title: "Tempra",
      signin: "access",
      render: false,
    });
    expect(a.asked).toHaveLength(2);
    expect(a.asked.join("\n")).not.toMatch(/render/i);
  });

  test("a wrong answer is asked again", () => {
    const a = answering("Bad Name", "acme", "not a domain", "Docs.Acme.dev");
    expect(askSettings(a.ask)).toMatchObject({
      worker: "acme",
      domain: "docs.acme.dev",
      signin: "access",
    });
    expect(a.asked).toHaveLength(4);
  });

  test('"-" removes a domain that was set', () => {
    const a = answering("", "-");
    expect(askSettings(a.ask, { worker: "acme", domain: "old.acme.dev" }).domain).toBeNull();
  });

  test("names", () => {
    expect(workerNameFrom("My Tempra")).toBe("my-tempra");
    expect(workerNameFrom("../--")).toBe("tempra");
    expect(workerNameProblem("acme-docs")).toBeNull();
    expect(workerNameProblem("-acme")).not.toBeNull();
    expect(domainProblem("")).toBeNull();
    expect(domainProblem("docs.acme.dev")).toBeNull();
    expect(domainProblem("https://docs.acme.dev")).not.toBeNull();
  });
});
