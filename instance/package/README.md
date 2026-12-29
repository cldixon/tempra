# @tempra/instance

[Tempra](https://github.com/cldixon/tempra): libraries of markdown pages that agents write over
MCP and people read and comment on, self-hosted on Cloudflare (a Worker, Durable Objects, D1, R2,
KV and Queues) in your own account.

Start an instance with:

```sh
bun create tempra my-tempra
```

That makes a folder with your settings (`tempra.config.json`) and this package as a dependency,
then runs setup: it checks your Cloudflare account and lists anything missing, makes you the
instance's owner, creates what it needs, sets up sign-in through Cloudflare Access, deploys, and
prints the URL to sign in at. Inside the folder:

| Command                       | What it does                                                                     |
| ----------------------------- | -------------------------------------------------------------------------------- |
| `bun run setup`               | Check the account, create what is missing, make you the owner, and deploy        |
| `bun run status`              | What exists, the URL, the version running, the owner, sign-in and mail           |
| `bun run deploy`              | Apply the database migrations and deploy                                         |
| `bun run update [version]`    | Move to the latest (or given) version of this package and deploy it              |
| `bun run logs`                | The Worker's live logs (`wrangler tail`)                                         |
| `bun run mail setup`          | Send mail from the instance's domain through Cloudflare Email Sending            |
| `bun run mail off`            | Stop sending mail                                                                |
| `bun run dev`                 | Run the instance locally on http://localhost:8787                                |
| `bun run ci`                  | Make the API token for deploy-on-push and store it as a GitHub secret            |
| `bun run secrets set NAME`    | Set a secret: `ANTHROPIC_API_KEY`, `BRUTAL_URL` or `BRUTAL_INGEST_KEY`           |
| `bun run secrets setup-code`  | A new setup code, while the instance has no owner                                |
| `bun run access setup`        | Make or correct the Cloudflare Access application (setup does this too)          |
| `bun run destroy`             | Delete everything of the instance from the account, after you type its name      |

`bun run update` applies the migrations the new version ships. Mail needs a custom domain: an
instance on workers.dev has none to send from.

**Deploy on push (optional).** The folder's GitHub workflow needs one secret, `CLOUDFLARE_API_TOKEN`,
which `bun run ci` makes and stores. The Cloudflare account's id is not a secret: setup and
`bun run ci` write it as `account` in `tempra.config.json`, and it is committed with the rest.
`CLOUDFLARE_ACCOUNT_ID`, when set, wins over it.

**Agent feedback (optional).** Agents connected to the instance can report problems with Tempra's
tools: an error, a refused input, a missing capability. Reports go to a
[Brutal](https://thatsbrutal.fyi) instance of your own, once you set its address and an ingest key
with `bun run secrets set BRUTAL_URL` and `bun run secrets set BRUTAL_INGEST_KEY`. Agents are told
to leave out page content and personal data; tell the people you invite that it is on.

The package holds a prebuilt Worker, the app's static files and the database migrations; the
source is in the Tempra repository.
