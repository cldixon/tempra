#!/usr/bin/env bun
/**
 * tempra: set up, deploy and look after one Tempra instance, from the folder that holds its
 * `tempra.config.json` (one made by `bun create tempra`). The commands are in commands.ts; this
 * file connects them to the terminal, cf and Cloudflare's API. `tempra help` lists them.
 */
import { spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cloudflareApi } from "../../worker/scripts/access-app.ts";
import { cf, setCfDir } from "../../worker/scripts/cf-run.ts";
import { CliError, type Ctx, main, NEEDS_TOKEN } from "./commands.ts";

const dir = process.cwd();
setCfDir(dir);
process.env.CF_SEND_TELEMETRY ??= "false";

/**
 * The package's folder. Bundled, this file is cli.js at the package's root, beside migrations/;
 * from the repository (tests), the migrations are worker/'s.
 */
const here = import.meta.dirname;
const pkgDir = existsSync(join(here, "migrations")) ? here : join(here, "..", "..", "worker");

const ctx: Ctx = {
  dir,
  pkgDir,
  env: process.env,
  log: (line) => console.log(line),
  cf,
  async run(cmd) {
    const p = Bun.spawn(cmd, {
      cwd: dir,
      env: process.env,
      stdin: "inherit",
      stdout: "pipe",
      stderr: "pipe",
    });
    let output = "";
    const tee = async (from: ReadableStream<Uint8Array>, to: NodeJS.WriteStream) => {
      const decoder = new TextDecoder();
      for await (const chunk of from) {
        to.write(chunk);
        output += decoder.decode(chunk, { stream: true });
      }
    };
    await Promise.all([tee(p.stdout, process.stdout), tee(p.stderr, process.stderr)]);
    return { code: await p.exited, output };
  },
  ask(question, opts = {}) {
    if (!process.stdin.isTTY) return null;
    if (!opts.secret) return prompt(question);
    // Hidden while typed: the terminal stops echoing until the answer is in.
    spawnSync("stty", ["-echo"], { stdio: "inherit" });
    try {
      return prompt(question);
    } finally {
      spawnSync("stty", ["echo"], { stdio: "inherit" });
      console.log();
    }
  },
  async api() {
    const token = process.env.CLOUDFLARE_API_TOKEN;
    if (!token) throw new CliError(NEEDS_TOKEN);
    return cloudflareApi(await accountId(), token);
  },
  writeFile: (path, text) => {
    writeFileSync(path, text);
  },
  exists: existsSync,
};

/** CLOUDFLARE_ACCOUNT_ID, else the one account cf's session reaches. */
async function accountId(): Promise<string> {
  const set = process.env.CLOUDFLARE_ACCOUNT_ID;
  if (set) return set;
  const who = JSON.parse(await cf(["auth", "whoami"])) as { accounts?: { id: string }[] };
  const accounts = who.accounts ?? [];
  if (accounts.length === 1 && accounts[0]) return accounts[0].id;
  throw new CliError(
    accounts.length
      ? "Your session reaches several accounts: set CLOUDFLARE_ACCOUNT_ID to the instance's."
      : NEEDS_TOKEN,
  );
}

process.exit(await main(process.argv.slice(2), ctx));
