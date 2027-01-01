/** An instance's settings, as tempra.config.json holds them. */
export interface TempraFile {
  /** The Worker's name; also names the instance's database, bucket and queues. */
  worker: string;
  /** The id of the Cloudflare account it is in; `tempra setup` and `tempra ci` write it. */
  account?: string;
  /** The instance's domain, on a zone in the same account. */
  domain?: string | null;
  title?: string;
  /** The address sign-in links and other mail come from; `tempra setup` writes it. */
  mail?: { from: string };
  /** The diagram render Worker; not part of an instance yet, so false. */
  render?: boolean;
}

export const CONFIG_FILE: "tempra.config.json";

/**
 * The instance Worker's cf config, from the tempra.config.json in `dir` and TEMPRA_* variables.
 * The default export of cloudflare.config.ts:
 *
 *   export default defineTempra({ dir: import.meta.dirname });
 */
export function defineTempra(options: { dir: string; entrypoint?: string }): unknown;

/** The settings: the file, then TEMPRA_* environment overrides. */
export function loadTempraConfig(
  dir: string,
  options?: { allowDefaults?: boolean; env?: Record<string, string | undefined> },
): TempraFile;
