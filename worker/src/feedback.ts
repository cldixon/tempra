import { createBrutal } from "@brutal-ai/sdk";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { FetchFn } from "./fetch-source";
import { feedbackOn, warnOnce } from "./parts";

/**
 * Agent feedback (TEMPRA-336; tempra-dev: service/agent-feedback): one MCP tool, `report_feedback`,
 * for an agent to say what went wrong with Tempra's own tools. Reports go to the owner's Brutal
 * (https://thatsbrutal.fyi), and only where the owner set its address and key; without both there
 * is no tool and nothing is sent. This is the only file that uses Brutal's SDK: the rest of the Worker
 * sees `AgentFeedback`.
 */

/** Who is calling, as a report carries it: an opaque id, never a name or an email. */
export interface FeedbackCaller {
  user?: string;
  /** What the connection may do, since a refused write is normal for a read-only one. */
  scope: "read" | "write";
}

export interface FeedbackTool {
  name: string;
  /** For the server's instructions, near their top: clients cut long ones off at the end. */
  instructions: string;
  register(server: McpServer): void;
}

/** The feedback tool for one caller. */
export type AgentFeedback = (caller: FeedbackCaller) => FeedbackTool | null;

type FeedbackEnv = Partial<Pick<Env, "BRUTAL_URL" | "BRUTAL_INGEST_KEY" | "TEMPRA_VERSION">>;

/**
 * What is normal in Tempra, so it is not reported, and what a report leaves out. The SDK's own
 * wording says reports go to the product's developers; on a self-hosted Tempra they go to the
 * instance's owner, so this says so.
 */
const GUIDANCE = [
  "This Tempra is self-hosted, so reports go to the person who runs this instance.",
  "These are normal, not problems: a 412 conflict (read the page again and reapply), an `edit` whose text does not match exactly once, a 403 on a library or folder you may only read, a 429 (wait a minute), lint in a write's result, and a page stored in a slightly different form from the one you sent.",
  "Report one of them only if doing what its message says does not work.",
  "Give the error's status and code, and the lint's code.",
  "Never quote a page, a comment, or a library's or page's name: describe its shape instead, such as a table of 40 rows with a footnote in a cell.",
].join(" ");

export function agentFeedback(env: FeedbackEnv, fetch?: FetchFn): AgentFeedback | undefined {
  if (!feedbackOn(env)) {
    if (env.BRUTAL_URL?.trim() || env.BRUTAL_INGEST_KEY?.trim()) {
      warnOnce(
        "feedback",
        "Agent feedback is off: it needs both BRUTAL_URL and BRUTAL_INGEST_KEY.",
      );
    }
    return undefined;
  }
  const brutal = createBrutal({
    endpoint: env.BRUTAL_URL,
    ingestKey: env.BRUTAL_INGEST_KEY,
    ...(fetch && { fetch: fetch as typeof globalThis.fetch }),
    context: () => ({ app_version: env.TEMPRA_VERSION || "dev" }),
  });
  return ({ user, scope }) => {
    const tool = brutal.mcpTool({
      product: "Tempra",
      guidance: GUIDANCE,
      // An edit conflict's error holds the whole page, so the output is never asked for.
      omit: ["tool_output"],
      context: () => ({ ...(user && { user_id: user }), metadata: { scope } }),
    });
    return (
      tool && {
        name: tool.name,
        instructions: `If one of these tools fails, refuses valid input, returns something wrong or lacks what you need, call \`${tool.name}\` once about it, then carry on. It goes to the person who runs this Tempra; leave out page content and personal data, and say so if you are asked.`,
        register: (server) => {
          server.registerTool(tool.name, tool.config, tool.handler);
        },
      }
    );
  };
}
