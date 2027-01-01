#!/usr/bin/env bun
/**
 * `bun create tempra [folder]`: make a folder that deploys a Tempra instance (TEMPRA-316).
 *
 * The folder holds the owner's settings (tempra.config.json) and depends on @tempra/instance, which
 * ships the prebuilt Worker and the tempra CLI. It is meant to be its own git repository: commit
 * it, and updating Tempra is bumping that dependency. Asks for a Worker name and a domain in the
 * owner's Cloudflare account (or takes them as flags), then runs `tempra setup`, which asks for the owner's
 * email: three questions at most.
 *
 *   --worker <name>   the Worker's name (default: from the folder's name)
 *   --domain <host>   the instance's domain, on a zone in the Cloudflare account
 *   --email <email>   the owner's email, passed on to `tempra setup`
 *   --mail-from <a>   the address mail comes from, passed on too (default: noreply@mail.<domain>)
 *   --from <spec>     install @tempra/instance from <spec> instead of npm (a version, a tarball)
 *   --no-setup        stop after writing and installing the folder
 */
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { basename, resolve } from "node:path";
import { $ } from "bun";
import { askSettings, workerNameFrom } from "../../instance/cli/settings.ts";
import { parseArgs, scaffold, setupArgs } from "./scaffold.ts";

declare const TEMPRA_VERSION: string;
declare const CF_VERSION: string;
declare const WRANGLER_VERSION: string;

let parsed: ReturnType<typeof parseArgs>;
try {
  parsed = parseArgs(process.argv.slice(2));
} catch (e) {
  console.error((e as Error).message);
  process.exit(1);
}
const { folder, from, noSetup, given, email, mailFrom } = parsed;
const dir = resolve(folder);
const name = basename(dir);
const tty = !!process.stdin.isTTY && !process.env.CI;

if (existsSync(dir) && readdirSync(dir).length > 0) {
  console.error(`${folder} already exists and isn't empty.`);
  process.exit(1);
}

console.log(`\nCreating a Tempra instance in ${folder}\n`);
let settings: ReturnType<typeof askSettings>;
try {
  settings = askSettings((q) => (tty ? prompt(q) : null), { worker: workerNameFrom(name) }, given);
} catch (e) {
  console.error((e as Error).message);
  process.exit(1);
}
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

const next = `Next, in ${folder}: \`bun run ${["setup", ...setupArgs({ email, mailFrom })].join(" ")}\` checks your Cloudflare account, creates what the instance needs, makes you its owner and deploys.`;
// Without a terminal, setup runs only when the owner's email was given: nothing is left to ask.
if (noSetup || (!tty && !email)) {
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
if (!signedIn && tty) {
  console.log("\nSign in to Cloudflare (a browser window opens):");
  await interactive(["bunx", "cf", "auth", "login"]);
}
// setup checks the account and lists what it will create before it creates anything.
await interactive(["bunx", "tempra", "setup", ...setupArgs({ email, mailFrom })]);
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
