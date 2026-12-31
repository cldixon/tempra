import { bindings, defineConfig, exports } from "cf/config";
import { COMPATIBILITY, deployment as d } from "../cloudflare.config.ts";

/**
 * The diagram render Worker (TEMPRA-165; tempra-dev app/diagrams): Pele to SVG, and SVG to PNG
 * through Browser Rendering, cached in the deployment's blobs bucket under renders/. Reached only
 * through the `RENDER` service binding of the deployment's own Worker: no domain, no workers.dev.
 *
 * This repository builds it only to check it (`cf deploy --dry-run` here, CI's standalone build),
 * named from ../cloudflare.config.ts; nothing deploys it from here. An instance's render Worker is
 * TEMPRA-324.
 */
export default defineConfig(() => {
  return {
    worker: {
      name: d.render,
      entrypoint: "src/index.ts",
      ...COMPATIBILITY,
      domains: [],
      workersDev: false,
      exports: {
        // The RPC entrypoint the main Worker's RENDER binding names.
        Renderer: exports.worker(),
      },
      env: {
        // The deployment's bucket; renders live under renders/, which the blob sweep never lists
        // or deletes (it works on blobs/ only).
        BLOBS: bindings.r2({ name: d.r2 }),
        // Browser Rendering, for PNGs.
        BROWSER: bindings.browser(),
      },
    },
  };
});
