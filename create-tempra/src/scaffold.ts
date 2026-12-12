/**
 * The files of an owner's instance folder (TEMPRA-316): their settings, a dependency on
 * `@tempra/instance`, the two cf config files that point at it, a `.gitignore`, a README and a
 * GitHub workflow that deploys on push to `main`. Nothing here talks to Cloudflare.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { CONFIG_FILE, writeSettings } from "../../instance/cli/settings.ts";
import type { TempraFile } from "../../worker/config.ts";

export interface Versions {
  /** `@tempra/instance`'s version, or a spec to install it from (a path to a tarball). */
  instance: string;
  cf: string;
  wrangler: string;
}

/** The folder's files by path, `tempra.config.json` aside (`writeSettings` writes it). */
export function files(name: string, versions: Versions): Record<string, string> {
  return {
    "package.json": `${JSON.stringify(
      {
        name,
        private: true,
        type: "module",
        scripts: {
          setup: "tempra setup",
          deploy: "tempra deploy",
          dev: "tempra dev",
          secrets: "tempra secrets",
          access: "tempra access",
        },
        dependencies: {
          "@tempra/instance": versions.instance,
          cf: versions.cf,
          wrangler: versions.wrangler,
        },
      },
      null,
      2,
    )}\n`,
    "cloudflare.config.ts": `import { defineTempra } from "@tempra/instance/config";

// Your settings are in tempra.config.json; \`bun run setup\` asks for them when it is missing.
export default defineTempra({ dir: import.meta.dirname });
`,
    "wrangler.config.ts": `export { default } from "@tempra/instance/wrangler";\n`,
    ".gitignore": "node_modules/\n.cloudflare/\n.wrangler/\n.dev.vars\n",
    ".github/workflows/deploy.yml": DEPLOY_WORKFLOW,
    "README.md": readme(name),
  };
}

/** Deploys on every push to main with the repository's CLOUDFLARE_API_TOKEN; skips without it. */
export const DEPLOY_WORKFLOW = `name: Deploy

# Deploys this Tempra instance on every push to main with the repository secret
# CLOUDFLARE_API_TOKEN (and CLOUDFLARE_ACCOUNT_ID when the token reaches several accounts).
# Without the token it skips with a notice. \`tempra deploy\` never prints the setup code, and
# \`tempra setup\` refuses to in CI: CI logs may be public.
on:
  push:
    branches: [main]
  workflow_dispatch:

permissions:
  contents: read

concurrency:
  group: deploy
  cancel-in-progress: false

jobs:
  deploy:
    runs-on: ubuntu-latest
    env:
      CLOUDFLARE_API_TOKEN: \${{ secrets.CLOUDFLARE_API_TOKEN }}
      ACCOUNT: \${{ secrets.CLOUDFLARE_ACCOUNT_ID }}
      CF_SEND_TELEMETRY: "false"
    steps:
      - name: No token, no deploy
        if: env.CLOUDFLARE_API_TOKEN == ''
        run: echo "::notice::Not deploying. Add the CLOUDFLARE_API_TOKEN repository secret to deploy on push."
      - uses: actions/checkout@v5
        if: env.CLOUDFLARE_API_TOKEN != ''
      - uses: oven-sh/setup-bun@v2
        if: env.CLOUDFLARE_API_TOKEN != ''
      - run: bun install --frozen-lockfile
        if: env.CLOUDFLARE_API_TOKEN != ''
      - name: Deploy
        if: env.CLOUDFLARE_API_TOKEN != ''
        run: |
          if [ -n "$ACCOUNT" ]; then export CLOUDFLARE_ACCOUNT_ID="$ACCOUNT"; fi
          bun run deploy
`;

function readme(name: string): string {
  return `# ${name}

A [Tempra](https://github.com/cldixon/tempra) instance. Its settings are in \`tempra.config.json\`;
the code comes from [\`@tempra/instance\`](https://www.npmjs.com/package/@tempra/instance).

| Command                        | What it does                                                               |
| ------------------------------ | -------------------------------------------------------------------------- |
| \`bun run setup\`                | Create the resources, deploy, and print the setup code once                |
| \`bun run deploy\`               | Apply the database migrations and deploy                                   |
| \`bun run dev\`                  | Run it locally on http://localhost:8787                                    |
| \`bun run secrets set NAME\`     | Set a secret: \`ANTHROPIC_API_KEY\` turns on @tempra                         |
| \`bun run secrets setup-code\`   | A new setup code, until the instance is claimed                            |
| \`bun run access setup\`         | With \`"signin": "access"\`, make the Access application (after claiming)    |
| \`bun run access sync\`          | Let the owner and invited people through Access (\`deploy\` does it too)     |

**Claim it.** Open \`/claim\` on your instance and enter the setup code that \`bun run setup\`
printed, with your email. You become the owner.

**Update Tempra:** \`bun add @tempra/instance@latest && bun run deploy\`, then commit \`package.json\`
and \`bun.lock\`.

**Deploy on push (optional).** \`.github/workflows/deploy.yml\` deploys every push to \`main\` once
this repository has the secret \`CLOUDFLARE_API_TOKEN\`: a Cloudflare API token from the "Edit
Cloudflare Workers" template, plus D1 Edit and Queues Edit, and with Access sign-in also "Access:
Apps and Policies Write" and "Access: Organizations, Identity Providers, and Groups Write". Add
\`CLOUDFLARE_ACCOUNT_ID\` too if the token reaches more than one account.
`;
}

/** Writes the instance folder into `dir`, which must exist and be empty. */
export function scaffold(
  dir: string,
  name: string,
  settings: TempraFile,
  versions: Versions,
): string[] {
  const written: string[] = [];
  for (const [path, content] of Object.entries(files(name, versions))) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
    written.push(path);
  }
  writeSettings(join(dir, CONFIG_FILE), settings);
  written.push(CONFIG_FILE);
  return written.sort();
}
