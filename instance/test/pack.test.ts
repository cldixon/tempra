import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { $ } from "bun";

/**
 * The packed packages (scripts/pack.ts), built into a temporary folder outside the repository and
 * used from there, as an owner's folder uses them: nothing may reach back into Tempra's sources.
 */
const instanceDir = join(import.meta.dirname, "..");
const repo = join(instanceDir, "..");
const version = (
  JSON.parse(readFileSync(join(instanceDir, "package.json"), "utf-8")) as {
    version: string;
  }
).version;
const migrations = readdirSync(join(repo, "worker", "migrations")).filter((f) =>
  f.endsWith(".sql"),
);

let tmp = "";
let dist = "";
let unpacked = "";

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "tempra-pack-"));
  dist = join(tmp, "dist");
  await $`bun scripts/pack.ts --out ${dist}`.cwd(instanceDir).quiet();
  unpacked = join(tmp, "owner", "node_modules", "@tempra");
  mkdirSync(unpacked, { recursive: true });
  await $`tar xzf ${join(dist, `tempra-instance-${version}.tgz`)} -C ${unpacked}`.quiet();
  // npm's tarballs unpack into package/; installed, the folder is the package's name.
  await $`mv ${join(unpacked, "package")} ${join(unpacked, "instance")}`.quiet();
  // cf and wrangler are the owner's (peer dependencies); here, the ones worker/ pins.
  for (const dep of ["cf", "wrangler"]) {
    symlinkSync(join(repo, "worker", "node_modules", dep), join(tmp, "owner", "node_modules", dep));
  }
}, 180_000);

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

async function tarList(name: string): Promise<string[]> {
  const out = await $`tar tzf ${join(dist, name)}`.text();
  return out
    .split("\n")
    .filter(Boolean)
    .map((p) => p.replace(/^package\//, ""))
    .sort();
}

describe("@tempra/instance", () => {
  test("holds the Worker, the app's files, the migrations, the config and the CLI, and nothing else", async () => {
    const files = await tarList(`tempra-instance-${version}.tgz`);
    const top = [...new Set(files.map((f) => f.split("/")[0]))].sort();
    expect(top).toEqual([
      "LICENSE",
      "README.md",
      "assets",
      "cli.js",
      "config.d.ts",
      "config.js",
      "migrations",
      "package.json",
      "worker",
      "wrangler.js",
    ]);
    expect(files.filter((f) => f.startsWith("worker/"))).toEqual(["worker/index.js"]);
    expect(files.filter((f) => f.startsWith("migrations/"))).toEqual(
      migrations.map((m) => `migrations/${m}`).sort(),
    );
    for (const asset of ["assets/_headers", "assets/favicon.svg"]) expect(files).toContain(asset);
    expect(files.some((f) => /^assets\/_app\/.+\.js$/.test(f))).toBe(true);
    expect(files.some((f) => /^assets\/_design\/tempra\.[0-9a-f]+\.css$/.test(f))).toBe(true);
    // No sources, maps or tests ride along.
    expect(files.filter((f) => /\.(ts|map)$/.test(f) && f !== "config.d.ts")).toEqual([]);
    // Small enough to install quickly; the Worker is most of it.
    expect(statSync(join(dist, `tempra-instance-${version}.tgz`)).size).toBeLessThan(8 * 2 ** 20);
  });

  test("its package.json names the CLI, the two entry points and the pinned cf and wrangler", () => {
    const pkg = JSON.parse(readFileSync(join(unpacked, "instance", "package.json"), "utf-8"));
    const worker = JSON.parse(readFileSync(join(repo, "worker", "package.json"), "utf-8"));
    expect(pkg.name).toBe("@tempra/instance");
    expect(pkg.version).toBe(version);
    expect(pkg.private).toBeUndefined();
    expect(pkg.bin).toEqual({ tempra: "cli.js" });
    expect(Object.keys(pkg.exports)).toEqual(["./config", "./wrangler", "./package.json"]);
    expect(pkg.peerDependencies).toEqual({
      cf: worker.devDependencies.cf,
      wrangler: worker.devDependencies.wrangler,
    });
    expect(pkg.dependencies).toBeUndefined();
  });

  test("its config loads in an owner's folder outside the repository", async () => {
    const owner = join(tmp, "owner");
    writeFileSync(
      join(owner, "tempra.config.json"),
      JSON.stringify({ worker: "acme-docs", domain: "docs.acme.dev", signin: "email" }),
    );
    writeFileSync(
      join(owner, "probe.ts"),
      `import { defineTempra, loadTempraConfig } from "@tempra/instance/config";
const config = defineTempra({ dir: import.meta.dirname });
const local = await (await config({ isPreview: false, mode: "local" })).worker;
const deployed = await (await config({ isPreview: false, mode: undefined })).worker;
console.log(JSON.stringify({ file: loadTempraConfig(import.meta.dirname), local, deployed }));
`,
    );
    const out = JSON.parse(
      await $`bun probe.ts`
        .cwd(owner)
        .env({ ...process.env })
        .text(),
    );
    expect(out.file.worker).toBe("acme-docs");
    expect(out.deployed.name).toBe("acme-docs");
    expect(out.deployed.entrypoint).toBe(join(unpacked, "instance", "worker", "index.js"));
    expect(out.deployed.domains).toEqual(["docs.acme.dev"]);
    expect(out.deployed.env.DB).toEqual({ type: "d1", name: "acme-docs-accounts" });
    expect(out.deployed.env.BLOBS).toEqual({ type: "r2", name: "acme-docs-blobs" });
    // Local dev binds its own database by a fixed id, which `tempra dev` migrates.
    expect(out.local.env.DB.id).toBe("00000000-0000-4000-8000-00000000d1d1");
    expect(out.local.domains).toEqual([]);
  });

  test("its CLI runs from the package alone", async () => {
    const owner = join(tmp, "owner");
    const help = await $`bun ${join(unpacked, "instance", "cli.js")} help`.cwd(owner).text();
    expect(help).toContain("Usage: tempra <command>");
    const bad = await $`bun ${join(unpacked, "instance", "cli.js")} nope`
      .cwd(owner)
      .nothrow()
      .quiet();
    expect(bad.exitCode).toBe(1);
  });
});

describe("create-tempra", () => {
  test("holds its script and depends on nothing", async () => {
    expect(await tarList(`create-tempra-${version}.tgz`)).toEqual([
      "LICENSE",
      "README.md",
      "index.js",
      "package.json",
    ]);
    const pkg = JSON.parse(readFileSync(join(dist, "create-tempra", "package.json"), "utf-8"));
    expect(pkg.bin).toEqual({ "create-tempra": "index.js" });
    expect(pkg.dependencies).toBeUndefined();
  });

  test("its script names this release of @tempra/instance and the pinned cf and wrangler", () => {
    const worker = JSON.parse(readFileSync(join(repo, "worker", "package.json"), "utf-8"));
    const script = readFileSync(join(dist, "create-tempra", "index.js"), "utf-8");
    expect(script.startsWith("#!/usr/bin/env bun")).toBe(true);
    expect(script).toContain(JSON.stringify(version));
    expect(script).toContain(JSON.stringify(worker.devDependencies.cf));
    expect(script).toContain(JSON.stringify(worker.devDependencies.wrangler));
    expect(script).not.toContain("TEMPRA_VERSION");
  });
});
