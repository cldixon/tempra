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

That asks for a Worker name (it also names the instance's database, bucket and queues), an
optional custom domain on a zone in your account (without one the instance is on `workers.dev`)
and how people sign in, then writes the folder `my-tempra`: your settings in `tempra.config.json`
and a dependency on [`@tempra/instance`](https://www.npmjs.com/package/@tempra/instance), which
holds the prebuilt Worker. It offers to run setup, which signs you in to Cloudflare, creates the
database, bucket and queues, applies the database migrations, deploys, and prints a **setup code**
once. Run it later with `bun run setup` in the folder.

**Claim it.** Open `/claim` on your instance and enter the setup code with your email: you become
the owner, signed in. The code works once.

**Sign-in.** `"signin": "access"` (the default) signs people in with Cloudflare Access: a one-time
PIN mailed by Cloudflare, at one path of the instance, `/sign-in/access`. After claiming, run
`bun run access setup`, which makes the Access application and its policy and saves them in
`tempra.config.json`, then `bun run deploy`. It needs `CLOUDFLARE_API_TOKEN` set to a token with
Access: Apps and Policies, Access: Organizations, Identity Providers and Groups (both Write), and D1
Read, and a Zero Trust organization on the account (free for up to 50 people). `"signin": "email"`
needs mail sending, which an instance cannot configure yet.

**Invite people.** As the owner, open Instance from the avatar's menu and invite an email there, or
invite an email to one of your libraries (its Settings, Members). The Instance page also sets who
may create libraries; by default an invited person works only in libraries shared with them. With
Access sign-in, `bun run access sync` (or the next
`bun run deploy`) adds everyone with an account or an invitation to the Access policy, so Access
mails a PIN to them and to nobody else. They connect their own agents over OAuth.

**@tempra**, the agent that answers comments, runs on your own Anthropic key:
`bun run secrets set ANTHROPIC_API_KEY`.

**Update.** `bun add @tempra/instance@latest && bun run deploy`. The deploy applies the database
migrations the new version ships. Commit the folder: its `.github/workflows/deploy.yml` deploys
every push to `main` once the repository has the secret `CLOUDFLARE_API_TOKEN`, and never prints
the setup code.

The folder's own README lists its commands (`setup`, `deploy`, `dev`, `secrets`, `access`).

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
Tempra library `cl_dixon/tempra-dev`. A version tag (`v0.1.0`, matching `instance/package.json`)
publishes `@tempra/instance` and `create-tempra` (`.github/workflows/release.yml`).

`fixtures/` holds Google's sample OKF bundles (Apache 2.0), vendored for the round-trip tests.

## Licence

MIT; see `LICENSE`.
