import { Command } from "commander";
import { beforeEach, expect, test, vi } from "vitest";
import { runArchiveCommand } from "./archive.js";
import { runDetachCommand } from "./detach.js";
import { runStopCommand } from "./stop.js";

const daemonTarget = { kind: "endpoint", host: "localhost:6768" } as const;
const background = {
  id: "background-worker-full-id",
  title: "Background worker",
  status: "idle",
  archivedAt: null,
  cwd: "/repo",
};
const fetchAgents = vi.fn(async (options: { filter?: { includeBackground?: boolean } }) => ({
  entries: options.filter?.includeBackground ? [{ agent: background }] : [],
  pageInfo: { nextCursor: null },
}));
const archiveAgent = vi.fn(async () => ({ archivedAt: "2026-11-20T00:00:00Z" }));
const detachAgent = vi.fn(async () => undefined);
const cancelAgent = vi.fn(async () => undefined);

vi.mock("../../utils/client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../utils/client.js")>()),
  connectToDaemon: async () => ({
    fetchAgents,
    fetchAgent: async () => ({ agent: background }),
    archiveAgent,
    detachAgent,
    cancelAgent,
    close: async () => undefined,
  }),
}));

beforeEach(() => {
  vi.clearAllMocks();
  background.status = "idle";
});

test.each(["background-worker-full-id", "background-worker"])(
  "archives a background worker resolved by %s",
  async (id) => {
    const result = await runArchiveCommand(id, { daemonTarget }, new Command());
    expect(archiveAgent).toHaveBeenCalledExactlyOnceWith(background.id);
    expect(result.data).toEqual({
      agentId: background.id,
      status: "archived",
      archivedAt: "2026-11-20T00:00:00Z",
    });
    expect(fetchAgents).toHaveBeenCalledWith(
      expect.objectContaining({
        filter: { includeArchived: true, includeBackground: true },
      }),
    );
  },
);

test("detaches a background worker", async () => {
  const result = await runDetachCommand("background-worker", { daemonTarget }, new Command());
  expect(detachAgent).toHaveBeenCalledExactlyOnceWith(background.id);
  expect(result.data).toEqual({ agentId: background.id, status: "detached" });
});

test.each(["all", "cwd", "id"])(
  "stops a background worker with %s selection",
  async (selection) => {
    background.status = "running";
    const result = await runStopCommand(
      selection === "id" ? background.id : undefined,
      { daemonTarget, all: selection === "all", cwd: selection === "cwd" ? "/repo" : undefined },
      new Command(),
    );
    expect(cancelAgent).toHaveBeenCalledExactlyOnceWith(background.id);
    expect(result.data).toEqual({ stoppedCount: 1, agentIds: [background.id] });
  },
);
