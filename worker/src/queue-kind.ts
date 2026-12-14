/**
 * Which of the Worker's three Queues a batch came from, by the Queue's name (src/index.ts
 * queue()). An instance names them after its Worker (`<worker>-sweep`, `-agent`, `-mail`;
 * config.ts), and the operator's deployments add a suffix (`tempra-mail-staging`,
 * `tempra-agent-pr-7`). Matching the end of the name, not its start, keeps an instance whose
 * Worker is not called `tempra` from sending its mail and @tempra's turns to the blob sweep.
 */
export type QueueKind = "mail" | "agent" | "sweep";

const SUFFIX = /-(mail|agent)(?:-staging|-pr-\d+)?$/;

export function queueKind(name: string): QueueKind {
  const m = name.match(SUFFIX);
  return (m?.[1] as "mail" | "agent" | undefined) ?? "sweep";
}
