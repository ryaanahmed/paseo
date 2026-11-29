import { Command } from "commander";
import { beforeEach, expect, test, vi } from "vitest";
import { runStopCommand } from "./stop.js";

const daemonTarget = { kind: "instance", home: "/isolated" } as const;
const visible = { id: "foreground-full-id", status: "running", cwd: "/repo" };
const hidden = { id: "background-full-id", status: "running", cwd: "/repo", background: true };
const fetchAgents = vi.fn(async (options: { filter: { includeBackground?: boolean } }) => ({
  entries: (options.filter.includeBackground ? [visible, hidden] : [visible]).map((agent) => ({
    agent,
  })),
}));
const fetchAgent = vi.fn(async (options: { agentId: string }) =>
  options.agentId === hidden.id ? { agent: hidden } : null,
);
const cancelAgent = vi.fn(async () => undefined);

vi.mock("../../utils/client.js", () => ({
  connectToDaemon: async () => ({
    fetchAgents,
    fetchAgent,
    cancelAgent,
    close: async () => undefined,
  }),
}));

beforeEach(() => vi.clearAllMocks());

test("stop with an exact ID can interrupt a background worker", async () => {
  const result = await runStopCommand(hidden.id, { daemonTarget }, new Command());

  expect(cancelAgent).toHaveBeenCalledExactlyOnceWith(hidden.id);
  expect(result.data).toEqual({ stoppedCount: 1, agentIds: [hidden.id] });
});

test.each([{ all: true }, { cwd: "/repo" }])(
  "bulk stop skips hidden workers (%j)",
  async (filter) => {
    const result = await runStopCommand(undefined, { ...filter, daemonTarget }, new Command());

    expect(fetchAgent).not.toHaveBeenCalled();
    expect(cancelAgent).toHaveBeenCalledExactlyOnceWith(visible.id);
    expect(result.data).toEqual({ stoppedCount: 1, agentIds: [visible.id] });
  },
);
