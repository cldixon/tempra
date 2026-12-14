#!/usr/bin/env bun
/**
 * Builds the publishable packages (TEMPRA-316) and packs each into a tarball:
 *
 * - `@tempra/instance`: the prebuilt Worker bundle, the app's static files, the D1 migrations,
 *   `defineTempra` (`@tempra/instance/config`), the Wrangler settings an owner's folder re-exports
 *   (`@tempra/instance/wrangler`) and the `tempra` CLI. An owner deploys it without Tempra's
 *   source; cf and wrangler come from the owner's folder, at the versions worker/ pins.
 * - `create-tempra`: `bun create tempra`, released in step, so it always depends on the matching
 *   `@tempra/instance`.
 *
 *   bun scripts/pack.ts [--out <dir>]     (default instance/dist/)
 *
 * The Worker bundle does not depend on any owner's settings: `cf build` in worker/ builds it from
 * the repository's own config, whose bindings it does not keep. The app's bundle must be built
 * (`bun install` builds it).
 */
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { $ } from "bun";

const instanceDir = join(import.meta.dirname, "..");
const repo = join(instanceDir, "..");
const workerDir = join(repo, "worker");
const { values } = parseArgs({ args: process.argv.slice(2), options: { out: { type: "string" } } });
const dist = resolve(values.out ?? join(instanceDir, "dist"));

const own = JSON.parse(readFileSync(join(instanceDir, "package.json"), "utf-8")) as {
  version: string;
};
const workerPkg = JSON.parse(readFileSync(join(workerDir, "package.json"), "utf-8")) as {
  devDependencies: Record<string, string>;
};
const CF = workerPkg.devDependencies.cf;
const WRANGLER = workerPkg.devDependencies.wrangler;
if (!CF || !WRANGLER) throw new Error("worker/package.json must pin cf and wrangler");
const version = own.version;
const repository = (directory: string) => ({
  type: "git",
  url: "git+https://github.com/cldixon/tempra.git",
  directory,
});

rmSync(dist, { recursive: true, force: true });
const out = join(dist, "package");
mkdirSync(out, { recursive: true });

// ------------------------------------------------------------------ @tempra/instance

const env = { ...process.env, CF_SEND_TELEMETRY: "false" };
const built = join(workerDir, ".cloudflare", "output", "v0", "workers", "default");
rmSync(join(workerDir, ".cloudflare", "output"), { recursive: true, force: true });
await $`bunx cf build`.cwd(workerDir).env(env).quiet();
if (!existsSync(join(built, "bundle", "index.js"))) {
  throw new Error(`cf build left no bundle in ${built}`);
}
cpSync(join(built, "bundle"), join(out, "worker"), { recursive: true });
// The app's static files, as cf build collected them (wrangler.config.ts assetsDirectory).
if (!existsSync(join(built, "assets", "_app"))) {
  throw new Error("The app's bundle is missing: run `bun install` (or `cd app && bun run build`).");
}
cpSync(join(built, "assets"), join(out, "assets"), { recursive: true });

mkdirSync(join(out, "migrations"));
for (const name of readdirSync(join(workerDir, "migrations"))) {
  if (name.endsWith(".sql")) {
    cpSync(join(workerDir, "migrations", name), join(out, "migrations", name));
  }
}

// The config helper and the CLI; cf and wrangler are the owner's.
const external = ["cf", "cf/*", "wrangler", "wrangler/*"];
for (const [entry, target, naming] of [
  ["config.ts", "node", "config.js"],
  ["cli/tempra.ts", "bun", "cli.js"],
] as const) {
  const result = await Bun.build({
    entrypoints: [join(instanceDir, entry)],
    outdir: out,
    target,
    format: "esm",
    external,
    naming,
  });
  if (!result.success) throw new AggregateError(result.logs, `Couldn't bundle ${entry}`);
}
const cli = join(out, "cli.js");
const cliText = readFileSync(cli, "utf-8");
if (!cliText.startsWith("#!")) writeFileSync(cli, `#!/usr/bin/env bun\n${cliText}`);
chmodSync(cli, 0o755);

cpSync(join(instanceDir, "package"), out, { recursive: true });
cpSync(join(repo, "LICENSE"), join(out, "LICENSE"));

writeFileSync(
  join(out, "package.json"),
  `${JSON.stringify(
    {
      name: "@tempra/instance",
      version,
      description:
        "A Tempra instance: libraries of markdown pages for people and their agents, self-hosted on Cloudflare",
      license: "MIT",
      type: "module",
      repository: repository("instance"),
      bin: { tempra: "cli.js" },
      exports: {
        "./config": { types: "./config.d.ts", default: "./config.js" },
        "./wrangler": "./wrangler.js",
        "./package.json": "./package.json",
      },
      files: [
        "cli.js",
        "config.js",
        "config.d.ts",
        "wrangler.js",
        "worker",
        "assets",
        "migrations",
        "README.md",
        "LICENSE",
      ],
      peerDependencies: { cf: CF, wrangler: WRANGLER },
      engines: { bun: ">=1.2.0" },
    },
    null,
    2,
  )}\n`,
);
await $`bun pm pack --destination ${dist} --quiet`.cwd(out).quiet();
console.log(`Packed @tempra/instance@${version} into ${dist}`);

// ------------------------------------------------------------------ create-tempra

const create = join(dist, "create-tempra");
mkdirSync(create, { recursive: true });
const scaffold = await Bun.build({
  entrypoints: [join(repo, "create-tempra", "src", "index.ts")],
  outdir: create,
  target: "bun",
  format: "esm",
  naming: "index.js",
  define: {
    TEMPRA_VERSION: JSON.stringify(version),
    CF_VERSION: JSON.stringify(CF),
    WRANGLER_VERSION: JSON.stringify(WRANGLER),
  },
});
if (!scaffold.success) throw new AggregateError(scaffold.logs, "Couldn't bundle create-tempra");
const index = join(create, "index.js");
const indexText = readFileSync(index, "utf-8");
if (!indexText.startsWith("#!")) writeFileSync(index, `#!/usr/bin/env bun\n${indexText}`);
chmodSync(index, 0o755);
writeFileSync(
  join(create, "README.md"),
  "# create-tempra\n\nCreate your own [Tempra](https://github.com/cldixon/tempra) instance on Cloudflare:\n\n```sh\nbun create tempra my-tempra\n```\n",
);
cpSync(join(repo, "LICENSE"), join(create, "LICENSE"));
writeFileSync(
  join(create, "package.json"),
  `${JSON.stringify(
    {
      name: "create-tempra",
      version,
      description: "Create your own Tempra instance on Cloudflare",
      license: "MIT",
      type: "module",
      repository: repository("create-tempra"),
      bin: { "create-tempra": "index.js" },
      files: ["index.js", "README.md", "LICENSE"],
      engines: { bun: ">=1.2.0" },
    },
    null,
    2,
  )}\n`,
);
await $`bun pm pack --destination ${dist} --quiet`.cwd(create).quiet();
console.log(`Packed create-tempra@${version} into ${dist}`);
