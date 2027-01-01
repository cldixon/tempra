import { describe, expect, spyOn, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { agentFeedback } from "../src/feedback";
import { instructions } from "../src/mcp/server";
import { instanceParts } from "../src/parts";
import { setup } from "./harness";

// Agent feedback (TEMPRA-336; tempra-dev: service/agent-feedback). The reports go to a double:
// no test files a real one.

const ON = {
  BRUTAL_URL: "https://brutal.example.com/",
  BRUTAL_INGEST_KEY: "ingest-secret",
  TEMPRA_VERSION: "9.9.9",
};
const REPORT = { kind: "bug", title: "It failed", summary: "read answered nothing." };

/** The demo instance with feedback on, its reports answered by `answer`. */
function on(answer = () => Response.json({ id: "rep_1", message: "Recorded." }, { status: 201 })) {
  const sent: { url: string; auth: string | null; body: Record<string, unknown> }[] = [];
  const s = setup();
  s.deps.feedback = agentFeedback(ON, async (url, init) => {
    sent.push({
      url,
      auth: new Headers(init?.headers).get("authorization"),
      body: JSON.parse(String(init?.body)),
    });
    return answer();
  });
  return { ...s, sent };
}

async function connect(app: ReturnType<typeof setup>["app"], token: string) {
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("http://localhost/mcp"), {
      requestInit: { headers: { Authorization: `Bearer ${token}`, "User-Agent": "acme-chat/2.0" } },
      fetch: async (url, init) => app.request(url.toString(), init as RequestInit),
    }),
  );
  return client;
}

describe("agent feedback", () => {
  test("without both settings there is no tool and no word of it", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(agentFeedback({})).toBeUndefined();
      expect(agentFeedback({ BRUTAL_URL: ON.BRUTAL_URL })).toBeUndefined();
      expect(agentFeedback({ BRUTAL_INGEST_KEY: "k", BRUTAL_URL: " " })).toBeUndefined();
      // Half set up is said once, not on every request.
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
    const client = await connect(setup().app, "writer");
    expect((await client.listTools()).tools.map((t) => t.name)).not.toContain("report_feedback");
    expect(client.getInstructions()).not.toContain("report_feedback");
  });

  test("every caller is offered it, a read-only one and one with file tools alone too", async () => {
    const s = on();
    for (const token of ["writer", "reader", "files"]) {
      const { tools } = await (await connect(s.app, token)).listTools();
      const tool = tools.find((t) => t.name === "report_feedback");
      expect(tool?.description).toContain("Tempra");
      expect(tool?.description).toContain("the person who runs this Tempra");
      expect(tool?.description).not.toContain("developers of Tempra");
      // An edit conflict's error holds the whole page.
      expect(Object.keys(tool?.inputSchema.properties ?? {})).not.toContain("tool_output");
    }
  });

  test("its line comes before the rest of the instructions, which are unchanged", async () => {
    const line = (await connect(on().app, "writer")).getInstructions() ?? "";
    expect(line.indexOf("report_feedback")).toBeGreaterThan(0);
    // Clients cut long instructions off at the end.
    expect(line.indexOf("report_feedback")).toBeLessThan(500);
    expect(line.slice(line.indexOf("How to work:"))).toBe(
      instructions({ render: false }).slice(
        instructions({ render: false }).indexOf("How to work:"),
      ),
    );
  });

  test("a report carries the caller's id, scope and app, and Tempra's version", async () => {
    const s = on();
    const client = await connect(s.app, "human");
    const r = await client.callTool({ name: "report_feedback", arguments: REPORT });
    expect(r.isError).toBeFalsy();
    expect(r.content).toEqual([{ type: "text", text: "Recorded." }]);
    expect(s.sent).toHaveLength(1);
    expect(s.sent[0]?.url).toBe("https://brutal.example.com/v1/reports");
    expect(s.sent[0]?.auth).toBe("Bearer ingest-secret");
    expect(s.sent[0]?.body).toMatchObject({
      ...REPORT,
      context: {
        app_version: "9.9.9",
        user_id: "user_1",
        client_name: "acme-chat",
        metadata: { scope: "write" },
      },
    });
    // Never who they are.
    expect(JSON.stringify(s.sent)).not.toContain("owner@example.com");

    await (await connect(s.app, "reader")).callTool({ name: "report_feedback", arguments: REPORT });
    // A token made before tokens named their person: its own id.
    expect(s.sent[1]?.body.context).toMatchObject({ user_id: "t2", metadata: { scope: "read" } });
  });

  test("a long title or summary is shortened and sent, not refused", async () => {
    const s = on();
    const client = await connect(s.app, "writer");
    const r = await client.callTool({
      name: "report_feedback",
      arguments: { kind: "bug", title: "t".repeat(150), summary: "s".repeat(900) },
    });
    expect(r.isError).toBeFalsy();
    expect(s.sent).toHaveLength(1);
    const title = String(s.sent[0]?.body.title);
    const summary = String(s.sent[0]?.body.summary);
    // What a Brutal takes at most.
    expect(title.length).toBeLessThanOrEqual(100);
    expect(title).toStartWith("ttt");
    expect(summary.length).toBeLessThanOrEqual(500);
    expect(summary).toStartWith("sss");
  });

  test("a report that is not taken never fails the agent's turn", async () => {
    const error = spyOn(console, "error").mockImplementation(() => {});
    try {
      for (const answer of [
        () => new Response("no", { status: 401 }),
        () => {
          throw new Error("unreachable");
        },
      ]) {
        const client = await connect(on(answer).app, "writer");
        const r = await client.callTool({ name: "report_feedback", arguments: REPORT });
        expect(r.isError).toBeFalsy();
        expect(JSON.stringify(r.content)).toContain("could not be recorded");
      }
      expect(error).toHaveBeenCalled();
      expect(JSON.stringify(error.mock.calls)).not.toContain("ingest-secret");
    } finally {
      error.mockRestore();
    }
  });

  test("the owner's Instance page says whether it is on", () => {
    const part = (env: object) => instanceParts(env as Env).find((p) => p.id === "feedback");
    expect(part(ON)).toMatchObject({ on: true, label: "Agent feedback" });
    expect(part({ BRUTAL_URL: ON.BRUTAL_URL })?.on).toBe(false);
  });
});
