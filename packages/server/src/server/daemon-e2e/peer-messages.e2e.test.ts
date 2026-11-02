import { afterEach, expect, test } from "vitest";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { HostDirectory } from "@getpaseo/protocol/hosts";
import { createPaseoApi } from "@getpaseo/client";
import { createHostClient, createHostChannelTransport } from "@getpaseo/client/node";
import { createTestPaseoDaemon, type TestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import { createTestAgentClients } from "../test-utils/fake-agent-client.js";

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).toReversed()) await close();
}, 30000);

async function localDaemon(onPrompt: (prompt: string) => void) {
  const daemon = await createTestPaseoDaemon({
    agentClients: createTestAgentClients({
      onStartTurn: (prompt, config) => {
        if (config.title === "Recipient" || config.title === "Sender")
          onPrompt(JSON.stringify(prompt));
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
  // A stock 0.11.2 client must be able to parse the ordinary owner's handshake.
  expect(
    z
      .array(
        z.enum([
          "daemon.read",
          "daemon.manage",
          "tunnel.manage",
          "access.manage",
          "workspace.read",
          "workspace.write",
          "workspace.manage",
          "automation.manage",
          "hub.execute",
        ]),
      )
      .parse(client.getLastServerInfoMessage()?.permissions),
  ).toHaveLength(9);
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
  ).rejects.toMatchObject({ code: "access_denied" });
  expect(prompts).toEqual([]);
});

test("peer-only grants route a queued message and reply, then revoke active authority", async () => {
  const aPrompts: string[] = [];
  const bPrompts: string[] = [];
  const a = await localDaemon((prompt) => aPrompts.push(prompt));
  const b = await localDaemon((prompt) => bPrompts.push(prompt));
  const aAgents = await agents(a.daemon, a.api);
  const bAgents = await agents(b.daemon, b.api);
  const aId = a.daemon.daemon.getServerId();
  const bId = b.daemon.daemon.getServerId();

  const bGrant = await b.client.issueHostLink(aId);
  const restricted = createHostClient(`tcp://127.0.0.1:${b.daemon.port}`, {
    clientId: "peer-only-probe",
    hostLinkCredential: () => bGrant.token,
    reconnect: { enabled: false },
  });
  await restricted.connect();
  cleanup.push(() => restricted.close());
  expect(restricted.getLastServerInfoMessage()?.permissions).toEqual(["host.link"]);
  await expect(restricted.listHosts()).rejects.toMatchObject({ code: "permission_denied" });
  const bTokenFile = join(a.daemon.staticDir, "b-host-link-token");
  await writeFile(bTokenFile, `${bGrant.token}\n`, { mode: 0o600 });
  const discovery = a.api.hosts.observe();
  const publicSnapshots: HostDirectory[] = [];
  discovery.subscribe({
    snapshot: (directory) => publicSnapshots.push(directory),
    update: (message) => {
      if (message.type === "hosts.changed") publicSnapshots.push(message.payload.directory);
    },
  });
  expect((await discovery.ready).hosts).toEqual([]);
  const management = a.api.hosts.observe({ includePeerHosts: true });
  const managementSnapshots: HostDirectory[] = [];
  management.subscribe({
    snapshot: (directory) => managementSnapshots.push(directory),
    update: (message) => {
      if (message.type === "hosts.changed") managementSnapshots.push(message.payload.directory);
    },
  });
  expect((await management.ready).hosts).toEqual([]);
  const savedPeer = await a.api.hosts.add({
    connection: `tcp://127.0.0.1:${b.daemon.port}`,
    credentialFile: bTokenFile,
  });
  await expect
    .poll(async () => (await a.api.hosts.list({ includePeerHosts: true })).hosts[0]?.status, {
      timeout: 15000,
    })
    .toBe("online");

  expect((await a.api.hosts.list()).hosts).toEqual([]);
  const viewer = createHostClient(`127.0.0.1:${a.daemon.port}`, {
    clientId: "peer-directory-viewer",
    sessionPermissions: ["daemon.read", "workspace.read"],
    reconnect: { enabled: false },
  });
  cleanup.push(() => viewer.close());
  await viewer.connect();
  expect((await viewer.listHosts()).hosts).toEqual([]);
  await expect(viewer.listHosts({ includePeerHosts: true })).rejects.toMatchObject({
    code: "permission_denied",
  });
  const deniedObservation = viewer.observeHosts({ includePeerHosts: true });
  await expect(deniedObservation.ready).rejects.toMatchObject({ code: "permission_denied" });
  await deniedObservation.release();

  await expect.poll(() => managementSnapshots.at(-1)?.hosts[0]?.status).toBe("online");
  await a.api.hosts.update(savedPeer.registrationId, { label: "Peer management update" });
  await expect
    .poll(() => managementSnapshots.at(-1)?.hosts[0]?.label)
    .toBe("Peer management update");
  await expect.poll(() => publicSnapshots.length).toBeGreaterThan(1);
  expect(publicSnapshots.every((directory) => directory.hosts.length === 0)).toBe(true);
  await discovery.release();
  await management.release();

  const cli = fileURLToPath(new URL("../../../../cli/src/index.ts", import.meta.url));
  const cliArgs = [
    "--conditions=source",
    "--import",
    "tsx",
    cli,
    "--host",
    `127.0.0.1:${a.daemon.port}`,
    "host",
  ];
  const listed = await promisify(execFile)(process.execPath, [...cliArgs, "ls", "--json"]);
  expect(JSON.parse(listed.stdout)).toContainEqual(
    expect.objectContaining({ registrationId: savedPeer.registrationId, serverId: bId }),
  );
  const inspected = await promisify(execFile)(process.execPath, [
    ...cliArgs,
    "inspect",
    savedPeer.registrationId,
    "--json",
  ]);
  expect(JSON.parse(inspected.stdout)).toMatchObject({ registrationId: savedPeer.registrationId });

  // A saved routed app connection must fail before it receives any hello response.
  let viewingFrames = 0;
  const stopViewingFrames = a.client.subscribeRawMessages((message) => {
    if (message.type === "hosts.route.frame") viewingFrames++;
  });
  await expect(a.client.openHostRoute(bId, "cached-app-route")).rejects.toMatchObject({
    code: "permission_denied",
  });
  expect(viewingFrames).toBe(0);
  stopViewingFrames();
  await expect(a.api.hosts.client(bId)).rejects.toMatchObject({ code: "permission_denied" });

  // The authenticated physical peer link still creates only restricted logical sessions.
  const peerSession = new DaemonClient({
    url: "ws://peer-only/ws",
    clientId: "peer-logical-probe",
    transportFactory: createHostChannelTransport(restricted, bId, "peer-probe", null, true),
    reconnect: { enabled: false },
  });
  cleanup.push(() => peerSession.close());
  await peerSession.connect();
  expect(peerSession.getLastServerInfoMessage()?.permissions).toEqual(["peer.deliver"]);
  await expect(peerSession.fetchAgentTimeline(bAgents.recipient.id)).rejects.toMatchObject({
    code: "permission_denied",
  });
  await expect(peerSession.readFile(b.daemon.staticDir, "private.txt")).rejects.toMatchObject({
    code: "permission_denied",
  });
  await expect(peerSession.listTerminals()).rejects.toMatchObject({ code: "permission_denied" });

  const aGrant = await a.client.issueHostLink(bId);
  const aTokenFile = join(b.daemon.staticDir, "a-host-link-token");
  await writeFile(aTokenFile, `${aGrant.token}\n`, { mode: 0o600 });
  await b.api.hosts.add({
    connection: `tcp://127.0.0.1:${a.daemon.port}`,
    credentialFile: aTokenFile,
  });
  await expect
    .poll(async () => (await b.api.hosts.list({ includePeerHosts: true })).hosts[0]?.status, {
      timeout: 15000,
    })
    .toBe("online");

  const sent = await a.client.sendPeerMessage({
    senderAgentId: aAgents.sender.id,
    serverId: bId,
    recipientAgentId: bAgents.recipient.id,
    text: "A_TO_B",
    clientMessageId: "a-to-b",
  });
  expect(sent).toMatchObject({ serverId: bId, queued: true });
  await expect.poll(() => bPrompts.length, { timeout: 10000 }).toBe(1);
  expect(bPrompts[0]).toContain(`source-agent-server-id=\\"${aId}\\"`);
  expect(bPrompts[0]).toContain(`reply-agent-id=\\"${aAgents.sender.id}\\"`);

  const replied = await b.client.sendPeerMessage({
    senderAgentId: bAgents.recipient.id,
    serverId: aId,
    recipientAgentId: aAgents.sender.id,
    text: "B_TO_A",
    clientMessageId: "b-to-a",
  });
  expect(replied).toMatchObject({ serverId: aId, queued: true });
  await expect.poll(() => aPrompts.length, { timeout: 10000 }).toBe(1);
  expect(aPrompts[0]).toContain(`source-agent-server-id=\\"${bId}\\"`);

  expect((await b.client.listHostLinks()).grants).toContainEqual({
    id: bGrant.grantId,
    expectedOriginServerId: aId,
  });
  expect((await b.client.revokeHostLink(bGrant.grantId)).revoked).toBe(true);
  await expect
    .poll(async () => (await a.api.hosts.list({ includePeerHosts: true })).hosts[0]?.status)
    .not.toBe("online");
  await expect(
    a.client.sendPeerMessage({
      senderAgentId: aAgents.sender.id,
      serverId: bId,
      recipientAgentId: bAgents.recipient.id,
      text: "REVOKED",
      clientMessageId: "after-revoke",
    }),
  ).rejects.toBeDefined();
  expect(bPrompts).toHaveLength(1);
}, 30000);
