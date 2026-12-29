/**
 * The files of an owner's instance folder (TEMPRA-316): their settings, a dependency on
 * `@tempra/instance`, the two cf config files that point at it, a `.gitignore`, a README and a
 * GitHub workflow that deploys on push to `main`. Nothing here talks to Cloudflare.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { CONFIG_FILE, type Given, writeSettings } from "../../instance/cli/settings.ts";
import type { TempraFile } from "../../worker/config.ts";

export interface Versions {
  /** `@tempra/instance`'s version, or a spec to install it from (a path to a tarball). */
  instance: string;
  cf: string;
  wrangler: string;
}

/** What `bun create tempra` was given on its command line. */
export interface CreateArgs {
  folder: string;
  from?: string;
  noSetup: boolean;
  /** --worker and --domain: these are not asked. */
  given: Given;
  /** --email, passed on to `tempra setup`. */
  email?: string;
}

/**
 * Reads `bun create tempra [folder] [--worker name] [--domain host] [--email you@…] [--from spec]
 * [--no-setup]`. A flag's value may follow it or come after `=`; `--domain ""` (or a bare
 * `--domain`) means workers.dev, so a run with no terminal keeps the domain it was given.
 */
export function parseArgs(argv: string[]): CreateArgs {
  const args = [...argv];
  const values: Record<string, string> = {};
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    const m = arg.match(/^--(worker|domain|email|from)(?:=(.*))?$/);
    if (!m) {
      rest.push(arg);
      continue;
    }
    const name = m[1] ?? "";
    if (m[2] !== undefined) {
      values[name] = m[2];
    } else {
      const next = args[i + 1];
      const has = next !== undefined && !next.startsWith("--");
      values[name] = has ? next : "";
      if (has) i++;
    }
  }
  const unknown = rest.find((a) => a.startsWith("--") && a !== "--no-setup");
  if (unknown) throw new Error(`Unknown option ${unknown}`);
  if (values.from === "") throw new Error("--from needs a version or a tarball");
  const email = values.email?.trim();
  return {
    folder: rest.find((a) => !a.startsWith("--")) ?? "my-tempra",
    ...(values.from !== undefined && { from: values.from }),
    noSetup: rest.includes("--no-setup"),
    given: {
      ...(values.worker !== undefined && { worker: values.worker.trim().toLowerCase() }),
      ...(values.domain !== undefined && { domain: values.domain.trim().toLowerCase() }),
    },
    ...(email && { email }),
  };
}

/** `tempra setup`'s arguments: the owner's email when it was given. */
export const setupArgs = (email?: string) => (email ? ["--email", email] : []);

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
          status: "tempra status",
          deploy: "tempra deploy",
          update: "tempra update",
          logs: "tempra logs",
          mail: "tempra mail",
          dev: "tempra dev",
          secrets: "tempra secrets",
          access: "tempra access",
          ci: "tempra ci",
          destroy: "tempra destroy",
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

/** The actions the deploy workflow uses, pinned to the commits of these releases. */
export const CHECKOUT_VERSION = "v6.1.0";
export const CHECKOUT_SHA = "d23441a48e516b6c34aea4fa41551a30e30af803";
export const SETUP_BUN_VERSION = "v2.2.0";
export const SETUP_BUN_SHA = "0c5077e51419868618aeaa5fe8019c62421857d6";

/**
 * Deploys on every push to main with the repository's CLOUDFLARE_API_TOKEN; skips without it. The
 * token reaches only the deploy step (not checkout or `bun install`, which runs packages' install
 * scripts), and the actions are pinned to commits, their versions in comments.
 */
export const DEPLOY_WORKFLOW = `name: Deploy

# Deploys this Tempra instance on every push to main with the repository secret
# CLOUDFLARE_API_TOKEN. \`bun run ci\` makes the token (Workers, KV, R2, D1 and Queues on this
# account, Workers Routes on the instance's zone; no Access permissions: a deploy never calls
# Access) and sets it with gh. The account is "account" in tempra.config.json, which
# setup and \`bun run ci\` write. Without the token it skips with a notice. The token is given to the
# deploy step only. \`tempra deploy\` never prints a setup code.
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
      # Whether the token is set, not the token: the steps before the deploy never see it.
      HAS_TOKEN: \${{ secrets.CLOUDFLARE_API_TOKEN != '' }}
      CF_SEND_TELEMETRY: "false"
    steps:
      - name: No token, no deploy
        if: env.HAS_TOKEN != 'true'
        run: echo "::notice::Not deploying. Add the CLOUDFLARE_API_TOKEN repository secret to deploy on push."
      - uses: actions/checkout@${CHECKOUT_SHA} # ${CHECKOUT_VERSION}
        if: env.HAS_TOKEN == 'true'
        with:
          persist-credentials: false
      - uses: oven-sh/setup-bun@${SETUP_BUN_SHA} # ${SETUP_BUN_VERSION}
        if: env.HAS_TOKEN == 'true'
      - run: bun install --frozen-lockfile
        if: env.HAS_TOKEN == 'true'
      - name: Deploy
        if: env.HAS_TOKEN == 'true'
        env:
          CLOUDFLARE_API_TOKEN: \${{ secrets.CLOUDFLARE_API_TOKEN }}
        run: bun run deploy
`;

function readme(name: string): string {
  return `# ${name}

A [Tempra](https://github.com/cldixon/tempra) instance: libraries of markdown pages that agents
write over MCP and people read and comment on. It runs in your own Cloudflare account. Its settings
are in \`tempra.config.json\`; the code comes from
[\`@tempra/instance\`](https://www.npmjs.com/package/@tempra/instance).

## Start

\`bun run setup\` does everything, and is safe to run again. It signs in with your Cloudflare
login (\`bunx cf auth login\`; no API token), checks the account and lists anything missing with the
link that fixes it, then says what it will create: the database, bucket and queues, a Zero Trust
organization if the account has none, the Access application for sign-in, and the Worker. It asks
for your email (your Cloudflare login's by default) and makes you the owner. When it ends, open the
URL it prints and sign in with that email: Cloudflare mails you a one-time PIN.

**Invite people** from Instance, in your account's menu in the app. Access admits only you; each
invitation gives you a link to send, which signs them in once and asks them to add a passkey for
next time. An invitation works at once.

## Commands

| Command                         | What it does                                                               |
| ------------------------------- | -------------------------------------------------------------------------- |
| \`bun run setup\`                 | Check the account, create what is missing, make you the owner, and deploy  |
| \`bun run status\`                | What exists, the URL, the version running, the owner, Access and mail      |
| \`bun run deploy\`                | Apply the database migrations and deploy                                   |
| \`bun run update\`                | Move to the latest \`@tempra/instance\` and deploy it                        |
| \`bun run logs\`                  | The Worker's live logs                                                     |
| \`bun run mail setup\`            | Send mail from your domain: invitations, notifications                    |
| \`bun run secrets set NAME\`      | Set a secret: \`ANTHROPIC_API_KEY\` turns on @tempra; \`BRUTAL_URL\` and \`BRUTAL_INGEST_KEY\`, agent feedback |
| \`bun run access setup\`          | Make or correct the Access application for sign-in (setup does it too)     |
| \`bun run ci\`                    | Make the API token for deploy-on-push and store it as a repository secret  |
| \`bun run dev\`                   | Run it locally on http://localhost:8787                                    |
| \`bun run destroy\`               | Delete the instance from Cloudflare, after listing what goes               |

**No terminal?** \`bun run setup --email you@example.com\` answers the question. Without an email it
prints a one-time setup code instead: open \`/claim\` on your instance and enter it with your email.

**Mail (optional).** An instance on its own domain can send mail: \`bun run mail setup\` onboards the
domain for Cloudflare Email Sending, adds its DNS records and deploys (\`--from\` picks the address;
\`--signin email\` signs people in with mailed links instead of Access). On workers.dev there is no
domain to send from. On Workers Free, Cloudflare delivers only to addresses verified in your account.

**Update Tempra:** \`bun run update\`, then commit \`package.json\` and \`bun.lock\`.

**Deploy on push (optional).** \`.github/workflows/deploy.yml\` deploys every push to \`main\` once
this repository has the secret \`CLOUDFLARE_API_TOKEN\`. \`bun run ci\` opens Cloudflare's token page
with the permissions filled in, reads the token without showing it, and sets the secret with \`gh\`
(or says how to add it yourself).

**Which Cloudflare account.** \`account\` in \`tempra.config.json\` is your Cloudflare account's id.
\`bun run setup\` and \`bun run ci\` write it; you never type it. It says where to deploy and gives no
access, so it is committed with the other settings. \`CLOUDFLARE_ACCOUNT_ID\`, when set, wins over it.

**The end.** \`bun run destroy\` lists everything of the instance in your account (its Worker with
every library, database, bucket, queues, KV namespace and Access application), asks you to type the
Worker's name, and deletes them. It touches nothing else, and leaves anything with its names that is
not the instance's own (another Worker, database or bucket), saying which and why.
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
