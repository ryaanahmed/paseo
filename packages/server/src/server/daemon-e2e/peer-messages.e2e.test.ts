import { afterEach, expect, test } from "vitest";
import { createPaseoApi } from "@getpaseo/client";
import { createHostClient } from "@getpaseo/client/node";
import { createTestPaseoDaemon, type TestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import { createTestAgentClients } from "../test-utils/fake-agent-client.js";

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).toReversed()) await close();
});

async function localDaemon(onPrompt: (prompt: string) => void) {
  const daemon = await createTestPaseoDaemon({
    agentClients: createTestAgentClients({
      onStartTurn: (prompt, config) => {
        if (config.title === "Recipient") onPrompt(JSON.stringify(prompt));
      },
    }),
  });
  cleanup.push(() => daemon.close());
  const client = createHostClient(`127.0.0.1:${daemon.port}`, {
    clientId: crypto.randomUUID(),
    reconnect: { enabled: false },
  });
  await client.connect();
  const api = createPaseoApi(client);
  cleanup.push(async () => {
    await api.dispose();
    await client.close();
  });
  return { daemon, client, api };
}

async function agents(daemon: TestPaseoDaemon, api: ReturnType<typeof createPaseoApi>) {
  const workspace = await api.workspaces.create({
    source: { kind: "directory", path: daemon.staticDir },
  });
  const sender = await workspace.agents.create({
    config: { provider: "claude/claude-test" },
    title: "Sender",
  });
  const recipient = await workspace.agents.create({
    config: { provider: "claude/claude-test" },
    title: "Recipient",
  });
  return { sender, recipient };
}

test("local peer send queues with a derived reply address and deduplicates by message ID", async () => {
  const prompts: string[] = [];
  const { daemon, client, api } = await localDaemon((prompt) => prompts.push(prompt));
  const { sender, recipient } = await agents(daemon, api);
  const serverId = daemon.daemon.getServerId();
  expect(client.getLastServerInfoMessage()?.features?.peerMessagesV1).toBe(true);
  const input = {
    senderAgentId: sender.id,
    serverId,
    recipientAgentId: recipient.id,
    text: "FIRST_PEER_MESSAGE",
    clientMessageId: "peer-message-1",
  };
  await expect(client.sendPeerMessage(input)).resolves.toMatchObject({
    serverId,
    recipientAgentId: recipient.id,
    clientMessageId: input.clientMessageId,
    queued: true,
  });
  await expect.poll(() => prompts.length, { timeout: 10000 }).toBe(1);
  const envelope = JSON.parse(prompts[0]!) as string;
  expect(envelope).toContain(`source-agent-id="${sender.id}"`);
  expect(envelope).toContain(`source-agent-server-id="${serverId}"`);
  expect(envelope).toContain(`reply-server-id="${serverId}"`);
  expect(envelope).toContain(`reply-agent-id="${sender.id}"`);
  expect(envelope).toContain(`reply-message-id="${input.clientMessageId}"`);
  await client.sendPeerMessage(input);
  expect(prompts).toHaveLength(1);
  await expect(client.sendPeerMessage({ ...input, text: "different" })).rejects.toMatchObject({
    code: "message_id_conflict",
  });
});

test("peer send rejects nonlocal senders and direct destination provenance", async () => {
  const prompts: string[] = [];
  const { daemon, client, api } = await localDaemon((prompt) => prompts.push(prompt));
  const { sender, recipient } = await agents(daemon, api);
  const serverId = daemon.daemon.getServerId();
  await expect(
    client.sendPeerMessage({
      senderAgentId: "unknown",
      serverId,
      recipientAgentId: recipient.id,
      text: "forged",
      clientMessageId: "unknown-sender",
    }),
  ).rejects.toMatchObject({ code: "sender_unknown" });
  await expect(
    client.deliverPeerMessage({
      originServerId: serverId,
      senderAgentId: sender.id,
      recipientAgentId: recipient.id,
      text: "forged",
      clientMessageId: "direct-delivery",
      replyTo: { serverId, agentId: sender.id, messageId: "direct-delivery" },
    }),
  ).rejects.toMatchObject({ code: "permission_denied" });
  expect(prompts).toEqual([]);
});
