import { expect, test, vi } from "vitest";
import pino from "pino";
import type { AgentManager } from "./agent-manager.js";
import type { AgentStorage } from "./agent-storage.js";
import type { ConnectedHosts } from "../connected-hosts/index.js";
import type { AgentMessageDelivery } from "./agent-messages/index.js";
import { formatAgentMessage, parseAgentMessage } from "./agent-messages/index.js";
import { PeerMessages, type PeerDelivery } from "./peer-messages.js";

const logger = pino({ level: "silent" });

function peers(records: Record<string, { title?: string; archivedAt?: string | null }>) {
  const enqueue = vi.fn((message: Parameters<AgentMessageDelivery["enqueue"]>[0]) => ({
    status: "queued" as const,
    messageId: message.messageId ?? "generated",
    activeTurnBehavior: message.activeTurnBehavior ?? "queue",
    guidance: "",
    dispatched: Promise.resolve("turn_started" as const),
  }));
  const sendDirect = vi.fn(async () => ({
    disposition: "turn_started" as const,
    started: Promise.resolve(),
  }));
  const receipts: { messageId: string; request: unknown }[] = [];
  const agentStorage = {
    get: async (id: string) =>
      records[id] ? { id, title: null, archivedAt: null, ...records[id] } : null,
  } as unknown as AgentStorage;
  const service = new PeerMessages({
    serverId: "srv_local",
    connectedHosts: {} as ConnectedHosts,
    agentManager: {} as AgentManager,
    agentStorage,
    agentMessages: { enqueue, sendDirect } as unknown as Pick<
      AgentMessageDelivery,
      "enqueue" | "sendDirect"
    >,
    messageReceipts: {
      send: async (input) => {
        receipts.push({ messageId: input.messageId, request: input.request });
        await input.send(async () => {});
      },
    },
    logger,
  });
  return { service, enqueue, sendDirect, receipts };
}

function delivery(overrides: Partial<PeerDelivery> = {}): PeerDelivery {
  return {
    originServerId: "srv_remote",
    senderAgentId: "sender",
    senderTitle: "Sender",
    recipientAgentId: "recipient",
    text: "remote task",
    clientMessageId: "peer-1",
    replyTo: { serverId: "srv_remote", agentId: "sender", messageId: "peer-1" },
    ...overrides,
  };
}

test("delivery requires a verified origin that matches the reply address", async () => {
  const { service, enqueue } = peers({ recipient: {} });
  await expect(service.deliver(delivery(), null)).rejects.toMatchObject({
    code: "permission_denied",
  });
  await expect(service.deliver(delivery(), "srv_other")).rejects.toMatchObject({
    code: "origin_mismatch",
  });
  await expect(
    service.deliver(
      delivery({
        replyTo: { serverId: "srv_remote", agentId: "someone-else", messageId: "peer-1" },
      }),
      "srv_remote",
    ),
  ).rejects.toMatchObject({ code: "origin_mismatch" });
  await expect(
    service.deliver(delivery({ recipientAgentId: "missing" }), "srv_remote"),
  ).rejects.toMatchObject({ code: "recipient_unknown" });
  expect(enqueue).not.toHaveBeenCalled();
});

test("a verified delivery queues with the origin and reply address as provenance", async () => {
  const { service, enqueue, receipts } = peers({ recipient: {} });
  await expect(service.deliver(delivery(), "srv_remote")).resolves.toEqual({
    serverId: "srv_local",
    recipientAgentId: "recipient",
    clientMessageId: "peer-1",
    queued: true,
  });
  expect(enqueue).toHaveBeenCalledWith(
    expect.objectContaining({
      recipientId: "recipient",
      messageId: "peer-1",
      activeTurnBehavior: "queue",
      source: {
        kind: "agent-message",
        agentId: "sender",
        serverId: "srv_remote",
        title: "Sender",
        replyTo: { serverId: "srv_remote", agentId: "sender", messageId: "peer-1" },
      },
    }),
  );
  // The receipt fingerprint covers the verified origin, so a replay from another origin conflicts.
  expect(receipts[0]).toMatchObject({
    messageId: "peer-1",
    request: { originServerId: "srv_remote", senderAgentId: "sender" },
  });
});

test("a reject delivery dispatches only to an idle recipient through the direct path", async () => {
  const { service, enqueue, sendDirect } = peers({ recipient: {} });
  const receipt = await service.deliver(delivery({ activeTurnBehavior: "reject" }), "srv_remote");
  expect(receipt.queued).toBe(false);
  expect(enqueue).not.toHaveBeenCalled();
  expect(sendDirect).toHaveBeenCalledWith(
    expect.objectContaining({
      recipientId: "recipient",
      messageId: "peer-1",
      source: expect.objectContaining({ serverId: "srv_remote", replyTo: expect.anything() }),
    }),
    expect.any(Function),
  );
});

test("a local send derives the sender's reply address from this daemon's records", async () => {
  const { service, enqueue } = peers({ sender: { title: " Local sender " }, recipient: {} });
  await expect(
    service.send(
      {
        senderAgentId: "sender",
        serverId: "srv_local",
        recipientAgentId: "recipient",
        text: "local task",
        clientMessageId: "local-1",
      },
      { sourceId: "owner", originSessionId: "session" },
    ),
  ).resolves.toMatchObject({ serverId: "srv_local", queued: true });
  expect(enqueue).toHaveBeenCalledWith(
    expect.objectContaining({
      source: {
        kind: "agent-message",
        agentId: "sender",
        serverId: "srv_local",
        title: "Local sender",
        replyTo: { serverId: "srv_local", agentId: "sender", messageId: "local-1" },
      },
    }),
  );
});

test("a send from an unknown or archived sender is refused", async () => {
  const { service, enqueue } = peers({ archived: { archivedAt: "2026-11-01T00:00:00.000Z" } });
  for (const senderAgentId of ["unknown", "archived"]) {
    await expect(
      service.send(
        {
          senderAgentId,
          serverId: "srv_local",
          recipientAgentId: "recipient",
          text: "forged",
          clientMessageId: `from-${senderAgentId}`,
        },
        { sourceId: "owner", originSessionId: "session" },
      ),
    ).rejects.toMatchObject({ code: "sender_unknown" });
  }
  expect(enqueue).not.toHaveBeenCalled();
});

test("the agent-message envelope carries the reply address through format and parse", () => {
  const message = {
    id: "peer-1",
    source: {
      kind: "agent-message" as const,
      agentId: "sender",
      serverId: "srv_remote",
      replyTo: { serverId: "srv_remote", agentId: "sender", messageId: "peer-1" },
    },
    text: "remote task",
  };
  const text = formatAgentMessage(message);
  expect(text).toContain('reply-server-id="srv_remote"');
  expect(text).toContain('reply-agent-id="sender"');
  expect(text).toContain('reply-message-id="peer-1"');
  expect(parseAgentMessage(text)).toEqual(message);
  // A partial reply address is not a valid envelope.
  expect(parseAgentMessage(text.replace(' reply-agent-id="sender"', ""))).toBeNull();
});
