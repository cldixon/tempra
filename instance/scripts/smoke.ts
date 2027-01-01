#!/usr/bin/env bun
/**
 * The packed packages as an owner meets them (TEMPRA-316): pack into a temporary folder, run the
 * packed create-tempra to make an instance folder that installs @tempra/instance from the tarball,
 * then `bun run deploy --dry-run` there, which builds and validates the Worker without an account.
 * Cloudflare credentials are taken out of the environment first, so nothing can reach one.
 * Installs cf and wrangler from the registry.
 *
 *   bun scripts/smoke.ts [--keep]
 */
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { $ } from "bun";

const instanceDir = join(import.meta.dirname, "..");
const keep = process.argv.includes("--keep");
const tmp = mkdtempSync(join(tmpdir(), "tempra-smoke-"));
const env: Record<string, string | undefined> = { ...process.env, CF_SEND_TELEMETRY: "false" };
for (const name of Object.keys(env)) if (name.startsWith("CLOUDFLARE_")) delete env[name];

try {
  const dist = join(tmp, "dist");
  await $`bun scripts/pack.ts --out ${dist}`.cwd(instanceDir).env(env);
  const tarball = readdirSync(dist).find((f) => /^tempra-instance-.+\.tgz$/.test(f));
  if (!tarball) throw new Error("pack made no @tempra/instance tarball");

  // No terminal, so create-tempra takes the flag and the defaults, and does not offer setup.
  await $`bun ${join(dist, "create-tempra", "index.js")} my-tempra --domain docs.example.com --from ${join(dist, tarball)} --no-setup < /dev/null`
    .cwd(tmp)
    .env(env);
  const folder = join(tmp, "my-tempra");
  // Setup saves the sending address, which a deploy needs; there is no account to set up here.
  const mail = { ...env, TEMPRA_MAIL_FROM: "noreply@mail.docs.example.com" };
  const out = await $`bun run deploy --dry-run`.cwd(folder).env(mail).text();
  for (const want of [
    "env.DB (my-tempra-accounts)",
    "env.BLOBS (my-tempra-blobs)",
    "Dry run complete",
  ]) {
    if (!out.includes(want))
      throw new Error(`deploy --dry-run did not say ${JSON.stringify(want)}:\n${out}`);
  }
  console.log(out);
  console.log(`The packed instance builds and validates (${folder}).`);
} finally {
  if (keep) console.log(`Kept ${tmp}`);
  else rmSync(tmp, { recursive: true, force: true });
}
