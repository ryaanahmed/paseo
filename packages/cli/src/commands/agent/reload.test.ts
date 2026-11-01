import { describe, expect, it } from "vitest";
import { reloadAgent } from "./reload.js";

type ReloadClient = Parameters<typeof reloadAgent>[0];

describe("agent reload", () => {
  it("loads a hidden archived worker by exact ID even when absent from the listing page", async () => {
    const calls: string[] = [];
    const client = {
      fetchAgent: async (options: { agentId: string }) => {
        calls.push(`fetch:${options.agentId}`);
        return { agent: { id: options.agentId, title: "Worker" }, project: null };
      },
      fetchAgents: async (options: unknown) => {
        calls.push(JSON.stringify(options));
        return { entries: [] };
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
    expect(calls).toEqual(["fetch:agent-full-id", "refresh:agent-full-id"]);
  });

  it("retains prefix lookup through archived and background listings", async () => {
    const calls: string[] = [];
    const client = {
      fetchAgent: async (options: { agentId: string }) => {
        calls.push(`fetch:${options.agentId}`);
        return null;
      },
      fetchAgents: async (options: unknown) => {
        calls.push(JSON.stringify(options));
        return { entries: [{ agent: { id: "agent-full-id", title: "Worker" } }] };
      },
      refreshAgent: async (id: string) => {
        calls.push(`refresh:${id}`);
        return { agentId: id, timelineSize: 12 };
      },
    } as ReloadClient;

    expect(await reloadAgent(client, "agent-full")).toEqual({
      agentId: "agent-full-id",
      status: "reloaded",
      timelineSize: 12,
    });
    expect(calls).toEqual([
      "fetch:agent-full",
      '{"filter":{"includeArchived":true,"includeBackground":true}}',
      "refresh:agent-full-id",
    ]);
  });
});
