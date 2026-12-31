import { type Deployment, defineTempra, resolveDeployment, type TempraSettings } from "./config.ts";

export type { Deployment, TempraSettings } from "./config.ts";
export { COMPATIBILITY, SESSION_REQUESTS_PER_MINUTE } from "./config.ts";

/**
 * This repository's Worker for the `cf` CLI: local dev (`cf dev`, `bun run dev`, the gate), type
 * generation (`cf workers types`) and dry runs (`cf deploy --dry-run`, CI's standalone build).
 * Scripts import this file too (scripts/cf.ts), so keep it free of Worker code imports.
 *
 * Nothing deploys from here. Tempra is self-hosted (tempra-dev: decisions/self-hosted-instances):
 * an owner's instance deploys from its own repo, whose cloudflare.config.ts calls
 * `defineTempraInstance` on its tempra.config.json (TEMPRA-243), and CI's e2e job deploys a
 * throwaway instance the same way (instance/scripts/e2e.ts). The hosted deployments this file
 * used to build by `--mode` (production, staging and per-PR previews on tempra.dev) were deleted
 * on 2026-12-14 (TEMPRA-322, TEMPRA-329).
 */

/**
 * The D1 and KV ids are placeholders that name nothing in any account: local state is keyed by
 * them (`.wrangler/state`), and scripts/cf.ts runs local D1 commands by id. A `--remote` command
 * against them fails, as it should: nothing deploys this config.
 */
export const LOCAL: TempraSettings = {
  worker: "tempra",
  title: "Tempra",
  signin: "email",
  render: true,
  d1: { name: "tempra-accounts", id: "00000000-0000-4000-8000-00000000d1d1" },
  kv: "00000000000040008000000000000a1d",
  // A sending address, so mail is bound as on an instance with mail; locally it goes to
  // /_dev/mail (DEV_SIGNIN=1), never out.
  mailFrom: "noreply@mail.localhost.test",
  local: true,
};

/** The local Worker, resolved: what scripts and render/cloudflare.config.ts read. */
export const deployment: Deployment = resolveDeployment(LOCAL);

export default defineTempra(LOCAL);
