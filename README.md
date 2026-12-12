# Tempra

Libraries of markdown pages that agents write over MCP and people read and comment on in the app.
Tempra is self-hosted: each instance runs in its owner's own Cloudflare account (a Worker, Durable
Objects, D1, R2, KV and Queues), and its owner invites the people who use it. Libraries import from
and export to Google's Open Knowledge Format (OKF) on request.

## Deploy your own

You need [bun](https://bun.sh) and a Cloudflare account on **Workers Paid ($5 a month)**. Workers
Free runs a one-person trial, without mail or @tempra.

```sh
bun create tempra my-tempra
```

That asks for a Worker name (it also names the instance's database, bucket and queues) and an
optional custom domain on a zone in your account (without one the instance is on `workers.dev`),
writes the folder `my-tempra` (your settings in `tempra.config.json` and a dependency on
[`@tempra/instance`](https://www.npmjs.com/package/@tempra/instance), which holds the prebuilt
Worker), signs you in to Cloudflare if needed (`bunx cf auth login`: no API token) and runs setup.
Setup first checks the account and lists everything missing at once, each with the link that fixes
it (the domain's zone, R2, a workers.dev subdomain, which account when your login reaches several),
then says what it will create. It asks for your email (your Cloudflare login's by default) and makes
you the owner, creates the database, bucket and queues, a Zero Trust organization if the account has
none, and the Access application for sign-in, deploys, and ends with the URL to open. Run it again
any time with `bun run setup`; it changes nothing that is already right. For a run with no terminal,
`--worker`, `--domain` and `--email` answer the three questions.

**Sign in.** Open the URL and sign in with your email: Cloudflare Access mails you a one-time PIN,
at one path of the instance, `/sign-in/access`. Access lets anyone prove an email; the instance
itself admits only its owner and the people invited. A Zero Trust organization is free for up to
50 people, and each person who completes a PIN takes one of those seats.

**No email given** (no terminal, or CI): setup prints a one-time **setup code** instead. Open
`/claim` on your instance and enter it with your email to become the owner.

**Invite people.** As the owner, open Instance from the avatar's menu and invite an email there, or
invite an email to one of your libraries (its Settings, Members). The Instance page also sets who
may create libraries; by default an invited person works only in libraries shared with them. An
invitation works at once: nothing needs deploying. They connect their own agents over OAuth.

**@tempra**, the agent that answers comments, runs on your own Anthropic key:
`bun run secrets set ANTHROPIC_API_KEY`.

**Update.** `bun add @tempra/instance@latest && bun run deploy`. The deploy applies the database
migrations the new version ships. Commit the folder: its `.github/workflows/deploy.yml` deploys
every push to `main` once the repository has the secrets `CLOUDFLARE_API_TOKEN` and
`CLOUDFLARE_ACCOUNT_ID`. `bun run ci` opens Cloudflare's token page with exactly the permissions a
deploy needs, reads the token without showing it, and sets both secrets with `gh`.

The folder's own README lists its commands (`setup`, `deploy`, `dev`, `ci`, `secrets`, `access`).

## Agents (MCP)

The instance serves an MCP server at `/mcp` (Streamable HTTP); each connection reaches one
library. In claude.ai and other apps, add `https://<your-host>/mcp` as a custom connector and
choose, on the consent page, which library and what the app may do. For Claude Code and scripts,
mint a token on the **Agents** page (`/agents`):

```sh
claude mcp add --transport http tempra https://<your-host>/mcp \
  --header "Authorization: Bearer <token>"
```

[`skills/tempra/SKILL.md`](skills/tempra/SKILL.md) teaches the workflow to agents that load skills.

## This repository

| Path              | What                                                                         |
| ----------------- | ---------------------------------------------------------------------------- |
| `worker/`         | The Worker and the Library Durable Object                                    |
| `app/`, `design/` | The web app and its design system                                            |
| `editor/`         | The stored document tree                                                     |
| `instance/`       | `@tempra/instance`: packs the Worker, the app and the `tempra` CLI for npm   |
| `create-tempra/`  | `bun create tempra`                                                          |
| `site/`           | The landing page                                                             |

```sh
bun install
bun run dev     # the Worker on http://localhost:8787 (copy worker/.dev.vars.sample to worker/.dev.vars first)
bun run check   # lint, typecheck and tests
```

`CLAUDE.md` has the commands and the rules that keep the build green. The design lives in the
Tempra library `cl_dixon/tempra-dev`. A new version in `instance/package.json`, pushed to `main`, publishes `@tempra/instance` and
`create-tempra` and tags it (`.github/workflows/release.yml`).

`fixtures/` holds Google's sample OKF bundles (Apache 2.0), vendored for the round-trip tests.

## Licence

MIT; see `LICENSE`.
