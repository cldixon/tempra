# Tempra

Libraries of markdown pages that agents write over MCP and people read and comment on in the app.
Tempra is self-hosted: each instance runs in its owner's own Cloudflare account (a Worker, Durable
Objects, D1, R2, KV and Queues), and its owner invites the people who use it. Libraries import from
and export to Google's Open Knowledge Format (OKF) on request.

## Deploy your own

You need [bun](https://bun.sh) and a Cloudflare account. **Workers Free should be enough** for a
small team: every Cloudflare product an instance uses is on the free plan, though this is not yet
proven on a fresh free account. Cloudflare asks for a payment method to turn on R2 and Zero Trust
and charges nothing for either. On Free, mail goes only to addresses you verify in Cloudflare, and
large uploads, imports and exports may hit Free's 10 ms CPU limit; Workers Paid ($5 a month) lifts
both.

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
at one path of the instance, `/sign-in/access`. Access admits only the owner, so it mails no one
else a PIN and the instance uses one of the 50 free Zero Trust seats, yours. Everyone else signs in
with a link you send them, then adds a passkey for next time.

**No email given** (no terminal, or CI): setup prints a one-time **setup code** instead. Open
`/claim` on your instance and enter it with your email to become the owner.

**Invite people.** As the owner, open Instance from the avatar's menu and invite an email there, or
invite an email to one of your libraries (its Settings, Members). The Instance page also sets who
may create libraries; by default an invited person works only in libraries shared with them. An
invitation works at once: nothing needs deploying. Each invitation gives you a sign-in link to send
(mailed too when the instance sends mail): it signs them in once, within 7 days, then asks them to
add a passkey. Someone with no passkey on a device gets a new link from Sign-in link, beside their
name. They connect their own agents over OAuth.

**Mail (optional).** On its own domain, `bun run mail setup` onboards the domain for Cloudflare
Email Sending, adds its DNS records when the zone is in your account, creates the mail queue and
deploys; invitations and notifications are then mailed. `--signin email` also signs people in with
mailed links instead of Access. An instance on `workers.dev` has no domain to send from.

**@tempra**, the agent that answers comments, runs on your own Anthropic key:
`bun run secrets set ANTHROPIC_API_KEY`.

**Day two.** `bun run status` shows what exists, the version running and the owner; `bun run logs`
streams the Worker's logs. `bun run update` moves to the latest `@tempra/instance` and deploys it
(the deploy applies the migrations it ships). Commit the folder: its `.github/workflows/deploy.yml`
deploys every push to `main` once the repository has the secrets `CLOUDFLARE_API_TOKEN` and
`CLOUDFLARE_ACCOUNT_ID`. `bun run ci` opens Cloudflare's token page with exactly the permissions a
deploy needs, reads the token without showing it, and sets both secrets with `gh`. `bun run destroy`
lists everything of the instance in your account, asks you to type the Worker's name, and deletes
it all, libraries included; it touches nothing else.

The folder's own README lists its commands.

## Agents (MCP)

The instance serves an MCP server at `/mcp` (Streamable HTTP); an app connection reaches all your
libraries or the ones you select, and a token reaches one library. In claude.ai and other apps, add
`https://<your-host>/mcp` as a custom connector and choose, on the consent page, which libraries and
what the app may do. For Claude Code and scripts, mint a token on the **Agents** page (`/agents`):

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
