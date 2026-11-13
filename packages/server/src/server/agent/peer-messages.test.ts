import { expect, test, vi } from "vitest";
import pino from "pino";
import { AgentManager } from "./agent-manager.js";
import { AgentStorage } from "./agent-storage.js";
import { ConnectedHosts } from "../connected-hosts/index.js";
import { PeerMessages } from "./peer-messages.js";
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
    { notifyOnFinish: false },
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

function queuedPeers() {
  const agentManager = new AgentManager({ clients: {}, logger });
  const enqueue = vi.fn().mockResolvedValue({ disposition: "queued" });
  Reflect.set(agentManager, "enqueueAgentMessage", enqueue);
  const agentStorage: AgentStorage = Object.create(AgentStorage.prototype);
  Reflect.set(agentStorage, "get", async (id: string) => ({ id, title: id, archivedAt: null }));
  const hosts: ConnectedHosts = Object.create(ConnectedHosts.prototype);
  const peers = new PeerMessages(
    "srv_local",
    hosts,
    agentManager,
    agentStorage,
    { send: (request) => request.send() },
    logger,
  );
  return { peers, enqueue };
}

test("local queued completion metadata is admitted only for the verified sending agent", async () => {
  const { peers, enqueue } = queuedPeers();
  const message = {
    senderAgentId: "sender",
    serverId: "srv_local",
    recipientAgentId: "recipient",
    text: "local task",
    clientMessageId: "local-notify",
  };
  await peers.send(message, {
    permissions: [],
    sourceId: "agent:sender",
    originSessionId: "agent:sender",
    queuedFinishNotification: { callerAgentId: "sender" },
  });
  expect(enqueue).toHaveBeenCalledWith(
    "recipient",
    expect.any(String),
    { clientMessageId: "local-notify" },
    { sessionMode: undefined, notifyOnFinish: { callerAgentId: "sender" } },
  );
  enqueue.mockClear();
  await expect(
    peers.send(message, {
      permissions: [],
      sourceId: "agent:sender",
      originSessionId: "agent:sender",
      queuedFinishNotification: { callerAgentId: "other-agent" },
    }),
  ).rejects.toMatchObject({ code: "permission_denied" });
  expect(enqueue).not.toHaveBeenCalled();
});

test("remote peer delivery cannot carry a local queued completion watcher", async () => {
  const { peers, enqueue } = queuedPeers();
  await peers.deliver(
    {
      originServerId: "srv_remote",
      senderAgentId: "sender",
      recipientAgentId: "recipient",
      text: "remote task",
      clientMessageId: "remote-no-notify",
      replyTo: { serverId: "srv_remote", agentId: "sender", messageId: "remote-no-notify" },
    },
    "srv_remote",
    { callerAgentId: "sender" },
  );
  expect(enqueue).toHaveBeenCalledWith(
    "recipient",
    expect.any(String),
    { clientMessageId: "remote-no-notify" },
    { sessionMode: undefined, notifyOnFinish: undefined },
  );
});
