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
import { DEPLOY_WORKFLOW, scaffold } from "../src/scaffold.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const VERSIONS = { instance: "^0.1.0", cf: "1.0.0-beta.9", wrangler: "4.142.0" };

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
      "@tempra/instance": "^0.1.0",
      cf: "1.0.0-beta.9",
      wrangler: "4.142.0",
    });
    expect(pkg.scripts).toEqual({
      setup: "tempra setup",
      deploy: "tempra deploy",
      dev: "tempra dev",
      secrets: "tempra secrets",
      access: "tempra access",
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
    expect(a.asked).toHaveLength(3);
    expect(a.asked.join("\n")).not.toMatch(/render/i);
  });

  test("a wrong answer is asked again", () => {
    const a = answering("Bad Name", "acme", "not a domain", "Docs.Acme.dev", "sms", "email");
    expect(askSettings(a.ask)).toMatchObject({
      worker: "acme",
      domain: "docs.acme.dev",
      signin: "email",
    });
    expect(a.asked).toHaveLength(6);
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
