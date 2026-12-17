/**
 * `bun run mcp`: call any Tempra MCP tool from a terminal against a deployment, so an agent
 * session (Claude Code in a container, a person at a shell) can work in it without a connector
 * (tempra-dev: delivery/session-mcp). One call per run, with a token (TEMPRA_TOKEN or --token):
 *
 *   bun run mcp --url https://tempra.example.com tools                         the tool list
 *   bun run mcp --url https://tempra.example.com --library me/notes work '{"kind":"comment"}'
 *   bun run mcp --url https://tempra.example.com comments
 *
 * --library fills in the `library` argument of every call that does not name one.
 */
import { parseArgs } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const { values, positionals } = parseArgs({
  args: process.argv.slice(2),
  allowPositionals: true,
  options: {
    url: { type: "string" },
    token: { type: "string" },
    library: { type: "string" },
    json: { type: "boolean" },
  },
});

const usage = `Usage: bun run mcp --url <base> [--token T] [--library <owner/slug>] <tool|tools> ['{json args}']`;
const [tool, rawArgs] = positionals;
if (!tool || !values.url) {
  console.error(usage);
  process.exit(2);
}

const base = (values.url ?? "").replace(/\/+$/, "");
const token = values.token ?? process.env.TEMPRA_TOKEN ?? "";
const library = values.library;
if (!token) {
  console.error("--url needs a token: --token T or TEMPRA_TOKEN.");
  process.exit(2);
}

const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
  requestInit: { headers: { Authorization: `Bearer ${token}` } },
});
const client = new Client({ name: "tempra-cli", version: "1.0.0" });
await client.connect(transport);
try {
  if (tool === "tools") {
    const { tools } = await client.listTools();
    for (const t of tools) console.log(`${t.name}\t${(t.description ?? "").split("\n")[0]}`);
  } else {
    const args = rawArgs ? (JSON.parse(rawArgs) as Record<string, unknown>) : {};
    if (library && args.library === undefined) args.library = library;
    const r = await client.callTool({ name: tool, arguments: args });
    const text = (r.content as { type: string; text?: string }[])
      .map((c) => c.text ?? "")
      .join("\n");
    if (values.json) console.log(JSON.stringify({ isError: !!r.isError, text }));
    else console.log(text);
    if (r.isError) process.exitCode = 1;
  }
} finally {
  await client.close();
}
