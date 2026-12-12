import { type Deployment, defineTempra, resolveDeployment, type TempraSettings } from "./config.ts";

export type { Deployment, TempraSettings } from "./config.ts";
export { COMPATIBILITY, SESSION_REQUESTS_PER_MINUTE } from "./config.ts";

/**
 * The operator's deployments of the Worker, for the `cf` CLI (`cf dev`, `cf build`, `cf deploy`,
 * `cf workers types`): `defineTempra` (config.ts) applied to three sets of settings, picked by
 * `--mode`. Scripts import this file too (scripts/cf.ts), so keep it free of Worker code imports.
 *
 * `--mode staging` gives a separate Worker with its own D1, R2 and KV (v2 spec: Operations);
 * `--mode production` is production; `--mode preview` is one pull request's Worker, named by
 * TEMPRA_PR with its resource ids in TEMPRA_PREVIEW_D1_ID and TEMPRA_PREVIEW_KV_ID (scripts/preview.ts
 * sets them); no mode is local dev (`cf dev`), type generation and dry runs, as production.
 *
 * An instance (TEMPRA-243) is not chosen here: its own repo's cloudflare.config.ts calls
 * `defineTempraInstance` on its tempra.config.json, and has no modes. These three keep `--mode`,
 * and spell out every resource's name and id, so their config is what it was before instances
 * (test/config.test.ts holds it to that).
 */

const PRODUCTION: TempraSettings = {
  worker: "tempra",
  title: "Tempra",
  signin: "email",
  render: true,
  renderWorker: "tempra-render",
  // The app at the apex, the landing page its signed-out home (TEMPRA-276).
  domain: "tempra.dev",
  aliases: ["app.tempra.dev"],
  redirects: ["www.tempra.dev"],
  site: "tempra-site",
  d1: { name: "tempra-accounts", id: "60dcce9c-4a20-44db-8d49-1ee040225c4d" },
  readReplication: "auto",
  r2: "tempra-blobs",
  kv: "9e57232de5b940e4b2319f31da509f42",
  queues: { sweep: "tempra-sweep", agent: "tempra-agent", mail: "tempra-mail" },
  // mail.tempra.dev is onboarded for Cloudflare Email Sending.
  mailFrom: "noreply@mail.tempra.dev",
  // The contact address on the landing page's Terms and Privacy.
  inboundMail: { zone: "tempra.dev", routes: [{ address: "hello@tempra.dev", to: "operator" }] },
  edgeRules: { zone: "tempra.dev" },
  admin: { name: "tempra-admin", host: "admin.tempra.dev" },
  usage: "tempra_usage",
  // Production's namespaces since TEMPRA-76; an instance's are derived from its Worker's name.
  limiters: { write: "1001", request: "1002", session: "1003" },
};

const STAGING: TempraSettings = {
  worker: "tempra-staging",
  title: "Tempra (staging)",
  signin: "email",
  render: true,
  renderWorker: "tempra-render-staging",
  domain: "staging.tempra.dev",
  // Production's landing page, so staging shows what tempra.dev will.
  site: "tempra-site",
  d1: { name: "tempra-accounts-staging", id: "d66e1ceb-591e-419d-ba51-9cc32b87f658" },
  readReplication: "auto",
  r2: "tempra-blobs-staging",
  kv: "b63bffc9b65743a99783013effb89324",
  queues: {
    sweep: "tempra-sweep-staging",
    agent: "tempra-agent-staging",
    mail: "tempra-mail-staging",
  },
  mailFrom: "noreply@mail.tempra.dev",
  // One level under the zone, so the zone's certificate covers it.
  admin: { name: "tempra-admin-staging", host: "admin-staging.tempra.dev" },
  // Staging's traffic and counters stay out of production's (TEMPRA-76). Datasets are created on
  // first write and namespaces are only ids, so neither needs a resource made.
  usage: "tempra_usage_staging",
  limiters: { write: "2001", request: "2002", session: "2003" },
};

/**
 * Pull request N's preview settings (tempra-dev library: delivery/preview-deployments): its own
 * Worker and resources on pr-N.tempra.dev, created and deleted by scripts/preview.ts. The ids are
 * known only once the resources exist, so they come from the environment; "" until then.
 */
function previewSettings(pr: string, ids: { d1?: string; kv?: string } = {}): TempraSettings {
  if (!/^[1-9][0-9]*$/.test(pr)) throw new Error(`Not a pull request number: ${pr || "(unset)"}`);
  return {
    worker: `tempra-pr-${pr}`,
    title: `Tempra (PR ${pr})`,
    signin: "email",
    render: true,
    renderWorker: `tempra-render-pr-${pr}`,
    domain: `pr-${pr}.tempra.dev`,
    site: "tempra-site",
    d1: { name: `tempra-accounts-pr-${pr}`, id: ids.d1 ?? "" },
    r2: `tempra-blobs-pr-${pr}`,
    kv: ids.kv ?? "",
    queues: {
      sweep: `tempra-sweep-pr-${pr}`,
      agent: `tempra-agent-pr-${pr}`,
      mail: `tempra-mail-pr-${pr}`,
    },
    mailFrom: "noreply@mail.tempra.dev",
    // Previews are short-lived; the daily sweep and digest run on staging and production only,
    // and their traffic stays out of the usage data.
    cron: false,
    usage: "tempra_usage_preview",
    // One set for every preview: each has its own D1, so keys rarely meet, and never production's.
    limiters: { write: "3001", request: "3002", session: "3003" },
  };
}

/** Pull request N's preview, resolved (scripts/preview.ts). */
export function previewDeployment(pr: string, ids: { d1?: string; kv?: string } = {}): Deployment {
  return resolveDeployment(previewSettings(pr, ids));
}

/** The CLI's environment; the Worker's tsconfig has no Node types, so it is reached by hand. */
const env: Record<string, string | undefined> =
  (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {};

/** The settings a mode names: production for none (local dev, types, dry runs) and "production". */
function settingsFor(mode: string | undefined): TempraSettings {
  return mode === "preview"
    ? previewSettings(env.TEMPRA_PR ?? "", {
        d1: env.TEMPRA_PREVIEW_D1_ID,
        kv: env.TEMPRA_PREVIEW_KV_ID,
      })
    : mode === "staging"
      ? STAGING
      : PRODUCTION;
}

/**
 * The deployment a mode names, resolved: production for none (local dev, types, dry runs) and for
 * "production". render/cloudflare.config.ts and admin/ read it too.
 */
export function deploymentFor(mode: string | undefined): Deployment {
  return resolveDeployment(settingsFor(mode));
}

export default defineTempra((mode) => {
  const s = settingsFor(mode);
  // The operator's deployments bind D1 and KV by id, never by name: a preview whose ids are
  // missing would otherwise make a second database beside its own.
  if (!s.d1?.id || !s.kv) {
    throw new Error(
      `The ${s.worker} deployment's D1 and KV ids are not set in cloudflare.config.ts.`,
    );
  }
  // No mode: local dev, type generation and dry runs. `cf dev` would send local requests to the
  // custom domain, so the domain is attached only with an explicit --mode.
  return { ...s, local: !mode };
});
