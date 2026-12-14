import { StoreError } from "./store/errors";

/**
 * Per-person limits (tempra-dev: service/limits): the same for everyone on an instance, the owner
 * included. The owner sets them on the Instance page (the `instance` row's `*_limit` columns);
 * until they do, these defaults hold. Per-minute rate limits are per deployment, in the Rate
 * Limiting bindings (cloudflare.config.ts): 60 writes per account and 600 requests per token or
 * connected app.
 */
export interface Limits {
  /** Libraries an account may own. */
  libraries: number;
  /** Active (unrevoked, unexpired) bearer tokens across the account's libraries. */
  tokens: number;
}

/** The defaults, until the instance's owner sets a limit. */
export const LIMITS: Limits = {
  libraries: 10,
  tokens: 50,
};

/** Storage per library, SQLite plus its attachments, when LIBRARY_STORAGE_MB is unset. */
export const DEFAULT_STORAGE_MB = 100;

/** The highest number the owner may set for any limit; "no limit" is its own choice. */
export const MAX_LIMIT = 1_000_000;

/**
 * A limit as the `instance` row stores it (migration 0029): NULL is the default, 0 is no limit,
 * any other number is the limit.
 */
export type StoredLimit = number | null;

/** The three limits the owner sets, as stored. */
export interface LimitSettings {
  libraries: StoredLimit;
  tokens: StoredLimit;
  storageMb: StoredLimit;
}

export const NO_SETTINGS: LimitSettings = { libraries: null, tokens: null, storageMb: null };

/** A stored limit in force: the number, or null for no limit. */
export function effectiveLimit(stored: StoredLimit, fallback: number): number | null {
  if (stored === null) return fallback;
  return stored === 0 ? null : stored;
}

/** The deployment's default storage per library in MB, from LIBRARY_STORAGE_MB. */
export function defaultStorageMb(binding: string | undefined): number {
  return Number(binding) || DEFAULT_STORAGE_MB;
}

/** The instance row's limit columns, or the defaults where there is no row yet. */
export async function readLimitSettings(db: D1Database): Promise<LimitSettings> {
  const row = await db
    .prepare("SELECT library_limit, token_limit, storage_limit_mb FROM instance WHERE id = 1")
    .first<{
      library_limit: number | null;
      token_limit: number | null;
      storage_limit_mb: number | null;
    }>();
  return {
    libraries: row?.library_limit ?? null,
    tokens: row?.token_limit ?? null,
    storageMb: row?.storage_limit_mb ?? null,
  };
}

/**
 * The storage limit in bytes as a Library DO applies it (undefined: no limit), read from D1 and
 * kept for `ttlMs`, so a write that grows the library costs a D1 read at most once a minute per
 * library, and an owner's change reaches every library within that minute. It is read before
 * the store's synchronous transaction, never inside it. A failed read keeps the last value, or
 * the deployment's default, rather than refusing the write.
 */
export class StorageLimit {
  private value: { bytes: number | undefined; at: number } | null = null;

  constructor(
    private readonly read: () => Promise<StoredLimit>,
    private readonly defaultMb: () => number,
    private readonly ttlMs = 60_000,
    private readonly now: () => number = Date.now,
  ) {}

  async bytes(): Promise<number | undefined> {
    const t = this.now();
    if (this.value && t - this.value.at < this.ttlMs) return this.value.bytes;
    let stored: StoredLimit;
    try {
      stored = await this.read();
    } catch (e) {
      console.error(JSON.stringify({ storage_limit: "not read", error: String(e) }));
      if (this.value) return this.value.bytes;
      stored = null;
    }
    const mb = effectiveLimit(stored, this.defaultMb());
    const bytes = mb === null ? undefined : mb * 1048576;
    this.value = { bytes, at: t };
    return bytes;
  }
}

/**
 * Over a limit: names the limit, and who can change it (the instance's owner, on the Instance
 * page), so an agent can tell the person.
 */
export function overLimit(
  what: string,
  limit: number,
  code = "limit_reached",
  owner = false,
): StoreError {
  const change = owner
    ? "You can raise it on the Instance page, or delete some."
    : "Delete some, or ask the instance's owner to raise it.";
  return new StoreError(
    403,
    code,
    `You have reached this instance's limit of ${limit} ${what} per person. ${change}`,
  );
}

/** One limit as the Instance page shows it: in force (null: none), the default, and whether set. */
export interface LimitView {
  value: number | null;
  default: number;
  set: boolean;
}

/** The API's names for the owner's limits. */
const API_NAMES = { libraries: "libraries", tokens: "tokens", storageMb: "storage_mb" } as const;
export type LimitsView = Record<(typeof API_NAMES)[keyof typeof API_NAMES], LimitView>;

/** The owner's limits as the API answers them, with the deployment's storage default. */
export function limitsView(s: LimitSettings, storageDefaultMb: number): LimitsView {
  const one = (stored: StoredLimit, fallback: number): LimitView => ({
    value: effectiveLimit(stored, fallback),
    default: fallback,
    set: stored !== null,
  });
  return {
    libraries: one(s.libraries, LIMITS.libraries),
    tokens: one(s.tokens, LIMITS.tokens),
    storage_mb: one(s.storageMb, storageDefaultMb),
  };
}

/**
 * A change to the owner's limits from the API (`PUT /api/v1/instance/limits`): each field given
 * is a whole number from 1 to MAX_LIMIT, null for no limit, or "default". Anything else is 400.
 */
export function parseLimits(body: Record<string, unknown>): Partial<LimitSettings> {
  const out: Partial<LimitSettings> = {};
  for (const [key, name] of Object.entries(API_NAMES) as [keyof LimitSettings, string][]) {
    if (!(name in body)) continue;
    const v = body[name];
    if (v === "default") out[key] = null;
    else if (v === null) out[key] = 0;
    else if (typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= MAX_LIMIT) {
      out[key] = v;
    } else {
      throw new StoreError(
        400,
        "bad_limit",
        `\`${name}\` is a whole number from 1 to ${MAX_LIMIT}, null for no limit, or "default".`,
      );
    }
  }
  if (Object.keys(out).length === 0) {
    throw new StoreError(400, "nothing_to_change", "Nothing to change.");
  }
  return out;
}
