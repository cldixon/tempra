import { expect, test } from "bun:test";
import { resolveDeployment } from "../config";
import { queueKind } from "../src/queue-kind";

test("an instance's queues are told apart whatever its Worker is called", () => {
  for (const worker of ["tempra", "acme-docs", "my-mail", "agent-x", "x-mail-staging"]) {
    const d = resolveDeployment({ worker });
    expect(queueKind(d.mailQueue)).toBe("mail");
    expect(queueKind(d.agentQueue)).toBe("agent");
    expect(queueKind(d.queue)).toBe("sweep");
  }
});

test("the operator's staging and preview queues keep their kinds", () => {
  expect(queueKind("tempra-mail")).toBe("mail");
  expect(queueKind("tempra-mail-staging")).toBe("mail");
  expect(queueKind("tempra-mail-pr-7")).toBe("mail");
  expect(queueKind("tempra-agent-staging")).toBe("agent");
  expect(queueKind("tempra-agent-pr-12")).toBe("agent");
  expect(queueKind("tempra-sweep-pr-7")).toBe("sweep");
});
