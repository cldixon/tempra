# CLAUDE.md

## What Tempra is
Libraries of markdown pages on Cloudflare: agents write over MCP, people read and comment in the app. Tempra is self-hosted software, one instance per owner in their own Cloudflare account, not a hosted service. Build nothing for a hosted service (sign-up, waitlist, quotas, billing, an operator's portal). The code still holds that machinery while the move to instances is under way (Linear project "Checkpoint: self-hosted Tempra").

## Spec
The source of truth for design, decisions and current state is the Tempra library **`cl_dixon/tempra-dev`**, over the Tempra MCP tools (`start` with `library: "cl_dixon/tempra-dev"`). This file holds only commands, layout and the rules that keep the build green; everything else is there, and is linked, not copied.

- `guide.md`: what belongs in the library and how it is written. Read it first.
- `decisions/self-hosted-instances.md` and `service/instances.md`: where Tempra is going.
- `service/`: accounts, access, limits, notifications, storage, operations.
- `app/`: the web app (`app/overview.md` first: Svelte conventions, the CSP, build and test), the reader, comments, diagrams, the design system.
- `agents/managed-agent.md`: @tempra.
- `develop/`: `workflow.md` (a Linear issue to a merged change), `environments.md` (CI, previews, deploys).
- `decisions/`: one page per decision in force; `history.md` lists the replaced ones.

Read the pages a change touches before starting. When implementation shows a page is wrong, fix the page first, then the code. Update a page in the same change that alters the behaviour it describes. There is no markdown copy of the spec in this repo; do not add one.

## Tooling
- **bun for everything JS/TS**: `bun install`, `bun add`, `bun run …`, `bun test`, `bunx`. No npm, npx, yarn or pnpm, and no other lockfiles.
- **TypeScript only** on the server. No Rust or WASM.
- **Biome** for lint and format (`biome.json`); no ESLint or Prettier. In `.svelte` files Biome sees only the `<script>` blocks; `svelte-check` (`bun run typecheck` in `app/`) checks the rest.
- **cf** (Cloudflare's CLI, beta, pinned) is a dev dependency of `worker/`: `bunx cf …` from `worker/`. The Worker's config is `worker/cloudflare.config.ts`, for local dev, types and dry runs only (no modes, no deployments); there is no `wrangler.jsonc`. Find a command with `bunx cf cli search "<task>"`, then `--help` on the match. cf takes resource IDs, not names. Scripts call cf through `worker/scripts/cf.ts`, which retries and works around cf not exiting, so calls made through it must be safe to repeat. Set `CF_SEND_TELEMETRY=false` in scripts and CI.
- **wrangler** is only the bundler cf delegates to (`worker/wrangler.config.ts`), pinned exactly. Use it directly only for live logs (`bunx wrangler tail`).
- **`site/`** is the exception: its own project and `bun.lock`, configured with `site/wrangler.jsonc`, deployed by Cloudflare Workers Builds.

## Commands (from the repo root)
| Command | What it does |
| --- | --- |
| `bun install` | Install all workspaces; also builds the app's bundle (`postinstall`) |
| `bun run dev` | `cf dev` for the Worker, with local D1, R2 and DO state in `worker/.wrangler/state`. Copy `worker/.dev.vars.sample` to `worker/.dev.vars` first |
| `bun run check` | Lint, typecheck and tests. Run before every commit |
| `bun run format` | Apply Biome fixes |
| `bun run gate` | Boots `cf dev` on fresh state and drives the API, MCP and the app in Chromium. Run when a change touches routes, OAuth, MCP or the UI. `GATE_TRACE=1` prints each step; `GATE_SCREENSHOTS=<dir>` saves screenshots |
| `bun run seed` | A local user (`dev@localhost`), library (`dev/dev`) and write token; prints the token |
| `cd worker && bunx cf deploy --dry-run` | Build and validate the Worker without an account, as CI's standalone job does. Nothing deploys from this repo: an instance deploys from its owner's repo (`instance/`) |
| `bun run mcp` | One MCP tool call from a terminal against any deployment (`--url` with `TEMPRA_TOKEN`) |
| `bun run agents` | Scripted agents (no model) working on one library over MCP at once |
| `bun run admin` | The account database from a terminal, local by default (TEMPRA-331 trims it to what the Instance page can't do). `--remote` names no database any more: this repo's config is local only |
| `bun run logs --worker <name>` | Recent events for a deployed Worker from Workers Observability |
| `cd design && bun run build` | Regenerate `design/dist/` after editing `design/src/*.css` |
| `cd app && bun run build` | Rebuild the SPA and the Worker's static assets; `bun run dev` there rebuilds on change |
| `cd site && bun run dev` | The landing page locally; `bun run check`, `bun test`, `bun run build` there too |
| `cd instance && bun run pack` | Build `@tempra/instance` and `create-tempra` and pack them into `instance/dist/` (`--out <dir>` for elsewhere) |
| `cd instance && bun run smoke` | Pack, make a folder with the packed `create-tempra`, install the tarball there and run `deploy --dry-run` |
| `cd instance && bun run e2e` | A real instance in the Cloudflare account: the packed `create-tempra` sets up and deploys `tempra-e2e-<random>`, the test uses it, sets it up again and destroys it. CI runs it on every PR and before a release |

## Layout
```
worker/          The Worker and the Library Durable Object (TypeScript, Hono): REST, MCP, OAuth, the app's shell
worker/src/      index.ts wires the bindings; app.ts the REST routes; mcp/ the MCP server; store/ the library's
                 SQLite store; format/ the page format and lint; managed/ @tempra; oauth/ and ui/ the server pages
worker/scripts/  gate, seed, admin, mcp, agents; cf.ts runs cf
worker/migrations/  D1 migrations (the account layer)
worker/test/     bun tests; harness.ts runs the real app in process
worker/render/   @tempra/render: the diagram render Worker (its own cloudflare.config.ts)
app/             @tempra/app: the Svelte 5 SPA; build.ts writes dist/public/, the Worker's static assets
design/          @tempra/design: tokens, CSS, fonts and the Svelte components; dist/ is generated and committed
editor/          @tempra/editor: the stored document tree, its text, anchors, links, diff; DOM-free, no editor
instance/        @tempra/instance, the npm package an owner deploys: scripts/pack.ts packs the Worker bundle, the
                 app's assets, the migrations, config.ts (defineTempra) and cli/ (the tempra CLI)
create-tempra/   bun create tempra: writes an owner's instance folder; packed by instance/scripts/pack.ts
site/            tempra.dev: the landing page and the docs (Astro), its own project
skills/tempra/SKILL.md  The agent skill for working in a library over MCP
fixtures/        Google's four sample OKF bundles, vendored unchanged; do not edit
```

## Rules that keep the build green
- **`worker/` is self-contained**: every dependency in its own `package.json`, nothing imported from outside it but the `@tempra/design`, `@tempra/app` and `@tempra/editor` workspace packages (the Worker imports only `@tempra/editor/doc`). CI builds it alone with those three.
- **`worker/cloudflare.config.ts` must not import Worker code**; scripts load it under bun. Bindings' types are generated from it by `bun run typecheck` into `worker/.cloudflare/types/` (gitignored). Secrets are typed in `worker/src/env.d.ts`.
- **Storage and format logic stays free of Worker APIs**, so it is tested under bun with `bun:sqlite` (`worker/test/sqlite.ts`). Tests stub `cloudflare:workers` with `mock.module` (see `worker/test/healthz.test.ts`).
- **The Library DO's write transaction is synchronous**: no awaits inside it. Hash with `worker/src/format/hash.ts`, not WebCrypto.
- **Every library route goes through `authorizeLibrary`**; `worker/test/tenancy.test.ts` walks every `{owner}/{lib}` route as a stranger and as a `read` member.
- **D1 migrations are additive**: new columns nullable, backfills in a later change.
- **`worker/test/data/library-v1.sqlite`** is a library the store made before the pages rename. Never regenerate it.
- **Never delete a blob that may still be referenced**: in the blob sweep, anything unsure keeps the blob.
- **UI comes from `@tempra/design`**: tokens, CSS and components. A control the app lacks is added to the package (with a test in `app/components.test.ts`), not drawn in a page. No `<style>`, `style:` or inline styles in components; the CSP is `script-src 'self'; style-src 'self'`. After editing `design/src/*.css`, rebuild and commit `design/dist/` (a test fails if it is stale).
- **Svelte runes**: never destructure a hook's result; hooks take getters for changing arguments. `app/overview.md` in tempra-dev has the rest.
- **App tests** run with `bun test --conditions browser` (the package's `test` script). A failing fixture in `app/reader.test.ts` or `editor/editor.test.ts` is a bug, not a fixture to skip.
- **MCP tool descriptions and `INSTRUCTIONS`** in `worker/src/mcp/server.ts` carry the agent workflow; keep them in step with `skills/tempra/SKILL.md`.
- **Dependencies pinned exactly stay pinned**: cf, wrangler, Pele, Vega, `@anthropic-ai/sdk`, `@brutal-ai/sdk` (used only in `worker/src/feedback.ts`), ext-apps.
- **Naming**: the product is Tempra, and a page is a "page" everywhere. OKF is only an import and export format (`format=okf`). No `okf-tool` or `okf-service` names.

## Cloudflare
- `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` are set in the cloud environment; cf and wrangler read them.
- **Do not create or delete remote resources without asking.** The account also holds other projects' resources; `service/operations.md` lists what is not ours to touch.
- The hosted deployment (`tempra` on `tempra.dev`, staging and previews) was retired on 2026-12-14; `service/operations.md` says what is left of it and what is not ours to touch.
- Local dev uses `DEV_SIGNIN=1` from `worker/.dev.vars`: sign-in links show on the page for localhost, and mail goes to `/_dev/mail`.

## CI
`.github/workflows/ci.yml` runs on PRs and pushes to `main`: `bun run check`, `bun run gate`, and a standalone build of `worker/` with `design/`, `editor/` and `app/`. All three must pass before merging. The site has its own workflow, `.github/workflows/site.yml` (check, test and build of `site/`, only when `site/` or `design/` changes); Workers Builds deploys it. Nothing deploys on a push to `main`: the hosted staging and production jobs are gone. There are no PR previews (TEMPRA-330): the `e2e` job deploys a real `tempra-e2e-*` instance on every PR and destroys it, and `bun run dev` covers trying a change locally.
