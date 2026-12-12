#!/usr/bin/env bun
/**
 * `bun create tempra [folder]`: make a folder that deploys a Tempra instance (TEMPRA-316).
 *
 * The folder holds the owner's settings (tempra.config.json) and depends on @tempra/instance, which
 * ships the prebuilt Worker and the tempra CLI. It is meant to be its own git repository: commit
 * it, and updating Tempra is bumping that dependency. Asks for a Worker name, an optional custom
 * domain and the sign-in method, then offers to run `tempra setup`.
 *
 *   --from <spec>   install @tempra/instance from <spec> instead of npm (a version, a tarball)
 *   --no-setup      stop after writing and installing the folder
 */
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { basename, resolve } from "node:path";
import { $ } from "bun";
import { askSettings, workerNameFrom } from "../../instance/cli/settings.ts";
import { scaffold } from "./scaffold.ts";

declare const TEMPRA_VERSION: string;
declare const CF_VERSION: string;
declare const WRANGLER_VERSION: string;

const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args.splice(i, 2)[1];
};
const from = flag("--from");
const noSetup = args.includes("--no-setup");
const folder = args.find((a) => !a.startsWith("--")) ?? "my-tempra";
const dir = resolve(folder);
const name = basename(dir);
const tty = !!process.stdin.isTTY && !process.env.CI;

if (existsSync(dir) && readdirSync(dir).length > 0) {
  console.error(`${folder} already exists and isn't empty.`);
  process.exit(1);
}

console.log(`\nCreating a Tempra instance in ${folder}\n`);
const settings = askSettings((q) => (tty ? prompt(q) : null), { worker: workerNameFrom(name) });
mkdirSync(dir, { recursive: true });
scaffold(dir, name, settings, {
  instance: from ? resolveSpec(from) : `^${TEMPRA_VERSION}`,
  cf: CF_VERSION,
  wrangler: WRANGLER_VERSION,
});
console.log("Wrote the instance folder");

await $`bun install`.cwd(dir).quiet();
console.log("Installed @tempra/instance");

if ((await $`git --version`.nothrow().quiet()).exitCode === 0) {
  await $`git init -q`.cwd(dir).nothrow().quiet();
}

const next = `Next, in ${folder}: \`bun run setup\` creates its resources in your Cloudflare account, deploys, and prints the setup code that claims it.`;
if (noSetup || !tty) {
  console.log(`\n${next}\n`);
  process.exit(0);
}

const answer = prompt(
  "Set it up now? This creates a database, a bucket and queues in your Cloudflare account and deploys. [Y/n]",
);
if (answer?.trim().toLowerCase().startsWith("n")) {
  console.log(`\n${next}\n`);
  process.exit(0);
}

const whoami = await $`bunx cf auth whoami`.cwd(dir).env(cfEnv()).nothrow().quiet();
let signedIn = false;
try {
  signedIn = whoami.exitCode === 0 && JSON.parse(whoami.stdout.toString()).authenticated;
} catch {
  // Unparseable output means cf could not report a session.
}
if (!signedIn) {
  console.log("\nSign in to Cloudflare (a browser window opens):");
  await interactive(["bunx", "cf", "auth", "login"]);
}
await interactive(["bunx", "tempra", "setup"]);
console.log(`\nYour instance lives in ${folder}: commit it, and deploy with \`bun run deploy\`.\n`);

function cfEnv() {
  return { ...process.env, CF_SEND_TELEMETRY: process.env.CF_SEND_TELEMETRY ?? "false" };
}

/** Runs a command in the new folder with this terminal, so it can ask. */
async function interactive(cmd: string[]) {
  const code = await Bun.spawn(cmd, {
    cwd: dir,
    env: cfEnv(),
    stdio: ["inherit", "inherit", "inherit"],
  }).exited;
  if (code !== 0) process.exit(code);
}

/** A local tarball path becomes absolute, so the new folder can install it. */
function resolveSpec(spec: string): string {
  return /^(\.|\/).*\.tgz$/.test(spec) ? resolve(spec) : spec;
}
