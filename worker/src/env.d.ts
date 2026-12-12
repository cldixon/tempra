import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";

/** Secrets and injected helpers that `cf workers types` does not know about (they are not in cloudflare.config.ts). */
interface AuthEnv {
  /**
   * The one-time setup code that claims the instance on /claim (TEMPRA-244, claim.ts): set as a
   * secret by the first deploy, dead once the instance has an owner.
   */
  SETUP_CODE?: string;
  /** The operator's portal's email (secret; the Operator entrypoint only, until TEMPRA-323). */
  OPERATOR_EMAIL?: string;
  /** Local dev and the gate: "1" shows sign-in links on the page (loopback hosts only). */
  DEV_SIGNIN?: string;
  /** The managed agent's model key (TEMPRA-222, secret); without it @tempra is off. */
  ANTHROPIC_API_KEY?: string;
  /** Local dev and the gate: "fake" runs the managed agent on a scripted stand-in (DEV_SIGNIN=1 only). */
  AGENT_MODEL?: string;
  /** Injected by the OAuth provider into the default handler's env. */
  OAUTH_PROVIDER: OAuthHelpers;
}

declare global {
  interface Env extends AuthEnv {}
  namespace Cloudflare {
    interface Env extends AuthEnv {}
  }
}
