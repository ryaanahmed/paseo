import { expect, test, vi } from "vitest";
import pino from "pino";
import { AgentManager } from "./agent-manager.js";
import { AgentStorage } from "./agent-storage.js";
import { createPaseoToolCatalog } from "./tools/paseo-tools.js";

const logger = pino({ level: "silent" });

function catalog(peerSend?: Parameters<typeof createPaseoToolCatalog>[0]["peerSend"]) {
  const agentManager = new AgentManager({ clients: {}, logger });
  const agentStorage: AgentStorage = Object.create(AgentStorage.prototype);
  Reflect.set(agentStorage, "get", async () => null);
  return createPaseoToolCatalog({
    agentManager,
    agentStorage,
    providerSnapshotManager: {} as Parameters<
      typeof createPaseoToolCatalog
    >[0]["providerSnapshotManager"],
    callerAgentId: "sender",
    serverId: "srv_origin",
    peerSend,
    logger,
  });
}

test("agent-bound send tool supplies its runtime sender and queues through the strict service", async () => {
  const peerSend = vi.fn(async () => ({
    serverId: "srv_origin",
    recipientAgentId: "recipient",
    clientMessageId: "message-1",
    queued: true,
  }));
  const result = await catalog(peerSend).executeTool("send_agent_prompt", {
    agentId: "recipient",
    prompt: "report",
    notifyOnFinish: false,
  });
  expect(peerSend).toHaveBeenCalledWith(
    expect.objectContaining({
      senderAgentId: "sender",
      serverId: "srv_origin",
      recipientAgentId: "recipient",
      text: "report",
      clientMessageId: expect.any(String),
      activeTurnBehavior: "queue",
    }),
    "sender",
  );
  expect(result.structuredContent).toMatchObject({ success: true, disposition: "queued" });
});

test("standalone MCP caller selection cannot enable strict peer sending", async () => {
  await expect(
    catalog().executeTool("send_agent_prompt", {
      agentId: "recipient",
      prompt: "report",
    }),
  ).rejects.toThrow("agent-bound runtime");
});
