# @tempra/instance

[Tempra](https://github.com/cldixon/tempra): libraries of markdown pages that agents write over
MCP and people read and comment on, self-hosted on Cloudflare (a Worker, Durable Objects, D1, R2,
KV and Queues) in your own account.

Start an instance with:

```sh
bun create tempra my-tempra
```

That makes a folder with your settings (`tempra.config.json`) and this package as a dependency,
and offers to run setup. Inside it:

| Command                       | What it does                                                                     |
| ----------------------------- | -------------------------------------------------------------------------------- |
| `bun run setup`               | Create the database, bucket and queues, deploy, and print the setup code once    |
| `bun run deploy`              | Apply the database migrations, deploy, and sync the Access policy                |
| `bun run dev`                 | Run the instance locally on http://localhost:8787                                |
| `bun run secrets set NAME`    | Set a secret, such as `ANTHROPIC_API_KEY` for @tempra                            |
| `bun run secrets setup-code`  | A new setup code, before the instance is claimed                                 |
| `bun run access setup`        | Make the Cloudflare Access application for sign-in (after claiming)              |
| `bun run access sync`         | Let the owner and invited people through Access                                  |

To update, bump this package's version and deploy again; the deploy applies the migrations it
ships.

The package holds a prebuilt Worker, the app's static files and the database migrations; the
source is in the Tempra repository.
