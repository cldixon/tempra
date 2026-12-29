import { readFileSync } from "node:fs";
import { join } from "node:path";
import { defineTempra as defineWorker, loadTempraConfig } from "../worker/config.ts";

/**
 * The published package's `@tempra/instance/config` (TEMPRA-316): what an owner's
 * `cloudflare.config.ts` imports. Settings come from `tempra.config.json` and `TEMPRA_*` variables
 * (worker/config.ts); the Worker is the prebuilt bundle the package ships, beside this file once
 * packed (scripts/pack.ts).
 *
 *   import { defineTempra } from "@tempra/instance/config";
 *   export default defineTempra({ dir: import.meta.dirname });
 */

export {
  type AccessSettings,
  CONFIG_FILE,
  configPath,
  type Deployment,
  limiterNamespaces,
  loadTempraConfig,
  type MailSettings,
  readConfigFile,
  resolveDeployment,
  type Signin,
  type TempraFile,
} from "../worker/config.ts";

/** This package's version, from the package.json beside this file, here and once packed. */
const VERSION = (
  JSON.parse(readFileSync(join(import.meta.dirname, "package.json"), "utf-8")) as {
    version: string;
  }
).version;

/** The prebuilt Worker the package ships, next to the bundled config.js. */
export const BUNDLED_WORKER = join(import.meta.dirname, "worker", "index.js");

/**
 * The local database's id under `--mode local` (`tempra dev`). An instance binds its database by
 * name, but cf's D1 commands take an id, so local dev binds this one and `tempra dev` migrates it.
 * Never used against an account.
 */
export const LOCAL_D1_ID = "00000000-0000-4000-8000-00000000d1d1";

/**
 * An instance's cf config from the `tempra.config.json` in `dir` (worker/config.ts
 * `defineTempraInstance`, with the bundled Worker and a local database id). There are no modes but
 * `--mode local`, which is local dev and needs no file, like type generation. `entrypoint` is for
 * testing another build; owners leave it out.
 */
export function defineTempra({ dir, entrypoint }: { dir: string; entrypoint?: string }) {
  return defineWorker((mode) => {
    const local = mode === "local";
    const argv = (globalThis as { process?: { argv?: string[] } }).process?.argv ?? [];
    const settings = loadTempraConfig(dir, { allowDefaults: local || argv.includes("types") });
    return {
      ...settings,
      local,
      version: VERSION,
      entrypoint: entrypoint ?? BUNDLED_WORKER,
      ...(local && { d1: { id: LOCAL_D1_ID } }),
    };
  });
}
