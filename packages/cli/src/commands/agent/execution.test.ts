import { Command } from "commander";
import { expect, test, vi } from "vitest";
import { renderJson } from "../../output/json.js";
import { addExecutionOptions, runExecutionCommand } from "./execution.js";

const daemon = vi.hoisted(() => ({
  getAgentExecution: vi.fn(),
  close: vi.fn(async () => {}),
}));
vi.mock("../../utils/client.js", () => ({ connectToDaemon: async () => daemon }));

test.each([
  {},
  { executionId: "execution-1", clientMessageId: "message-1" },
  { executionId: "  " },
])(
  "execution query refuses missing or conflicting identities before connecting: %j",
  async (options) => {
    const command = addExecutionOptions(new Command("execution"));
    await expect(runExecutionCommand("agent-1", options, command)).rejects.toMatchObject({
      code: "INVALID_EXECUTION_QUERY",
    });
  },
);

test("execution JSON remains a list for an exact match and for a missing record", async () => {
  const execution = {
    agentId: "agent-1",
    executionId: "execution-1",
    provider: "codex",
    turnId: "turn-1",
    clientMessageId: "message-1",
    status: "completed",
    startedAt: "2026-10-12T12:00:00.000Z",
    updatedAt: "2026-10-12T12:01:00.000Z",
  };
  daemon.getAgentExecution.mockResolvedValueOnce(execution).mockResolvedValueOnce(null);
  const command = addExecutionOptions(new Command("execution"));
  const output = { format: "json", noColor: true, noHeaders: false, quiet: false } as const;
  const found = await runExecutionCommand("agent-1", { clientMessageId: "message-1" }, command);
  expect(daemon.getAgentExecution).toHaveBeenLastCalledWith("agent-1", {
    kind: "submission",
    clientMessageId: "message-1",
  });
  expect(JSON.parse(renderJson(found, output))).toEqual([execution]);

  const missing = await runExecutionCommand("agent-1", { executionId: "missing" }, command);
  expect(daemon.getAgentExecution).toHaveBeenLastCalledWith("agent-1", {
    kind: "execution",
    executionId: "missing",
  });
  expect(JSON.parse(renderJson(missing, output))).toEqual([]);
  expect(daemon.close).toHaveBeenCalledTimes(2);
});
