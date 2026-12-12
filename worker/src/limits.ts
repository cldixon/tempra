import { StoreError } from "./store/errors";

/**
 * Per-account limits (tempra-dev: service/limits): the same for everyone on an instance, as
 * constants. Per-minute rate limits are per deployment, in the Rate Limiting bindings
 * (cloudflare.config.ts): 60 writes per account and 600 requests per token or connected app.
 */
export interface Limits {
  /** Libraries an account may own. */
  libraries: number;
  /** Active (unrevoked, unexpired) bearer tokens across the account's libraries. */
  tokens: number;
}

export const LIMITS: Limits = {
  libraries: 10,
  tokens: 50,
};

/** Storage per library, SQLite plus its attachments; set per deployment (LIBRARY_STORAGE_MB). */
export const DEFAULT_STORAGE_MB = 100;

export function overLimit(what: string, limit: number, code = "limit_reached"): StoreError {
  return new StoreError(403, code, `You have reached the limit of ${limit} ${what}. Delete some.`);
}
