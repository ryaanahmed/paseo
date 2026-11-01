import { describe, expect, it } from "vitest";
import { reloadAgent } from "./reload.js";

type ReloadClient = Parameters<typeof reloadAgent>[0];

describe("agent reload", () => {
  it("loads a hidden archived worker by its exact ID", async () => {
    const calls: string[] = [];
    const client = {
      fetchAgents: async (options: unknown) => {
        calls.push(JSON.stringify(options));
        return { entries: [{ agent: { id: "agent-full-id", title: "Worker" } }] };
      },
      refreshAgent: async (id: string) => {
        calls.push(`refresh:${id}`);
        return { agentId: id, timelineSize: 12 };
      },
    } as ReloadClient;

    expect(await reloadAgent(client, "agent-full-id")).toEqual({
      agentId: "agent-full-id",
      status: "reloaded",
      timelineSize: 12,
    });
    expect(calls).toEqual([
      '{"filter":{"includeArchived":true,"includeBackground":true}}',
      "refresh:agent-full-id",
    ]);
  });
});
