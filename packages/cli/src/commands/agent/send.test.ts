import { DaemonConnectionError } from "@getpaseo/client/internal/daemon-client";
import { Command } from "commander";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { addSendOptions, runSendCommand, type AgentSendOptions } from "./send.js";

const daemonTarget = { kind: "instance", home: "/isolated" } as const;
const sender = "sender-full-id";
const recipient = "recipient-full-id";

const client = {
  fetchAgent: vi.fn(async (input: { agentId: string }) => ({
    agent: { id: input.agentId === sender ? sender : recipient },
  })),
  sendAgentMessage: vi.fn(),
  sendPeerMessage: vi.fn(),
  getLastServerInfoMessage: vi.fn(() => ({ serverId: "srv_local" })),
  waitForFinish: vi.fn(),
  getAgentExecution: vi.fn(),
  close: vi.fn(async () => undefined),
};

vi.mock("../../utils/client.js", () => ({ connectToDaemon: async () => client }));

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("PASEO_AGENT_ID", sender);
  client.sendAgentMessage.mockResolvedValue({ deliveryStatus: "queued" });
  client.waitForFinish.mockResolvedValue({ status: "idle", final: { id: recipient } });
  client.sendPeerMessage.mockImplementation(async (input: Record<string, unknown>) => ({
    requestId: "destination-request",
    serverId: input.serverId,
    recipientAgentId: input.recipientAgentId,
    clientMessageId: input.clientMessageId,
    queued: input.activeTurnBehavior === "queue",
  }));
});
afterEach(() => vi.unstubAllEnvs());

async function send(...flags: string[]) {
  const command = addSendOptions(new Command("send"));
  command.parse([...flags, "recipient", "prompt"], { from: "user" });
  return runSendCommand(
    "recipient",
    "prompt",
    { ...command.opts<AgentSendOptions>(), daemonTarget },
    command,
  );
}

test("agent send returns a queued receipt with the exact destination and stable ID by default", async () => {
  const result = await send("--message-id", "stable-id");

  expect(client.sendAgentMessage).toHaveBeenCalledExactlyOnceWith(recipient, "prompt", {
    images: undefined,
    sourceAgentId: sender,
    activeTurnBehavior: "queue",
    messageId: "stable-id",
  });
  expect(result.data).toEqual({
    agentId: recipient,
    messageId: "stable-id",
    status: "queued",
    message: "Message queued; not waiting for execution",
    deliveryHint: expect.stringContaining("--steer"),
  });
  expect(client.waitForFinish).not.toHaveBeenCalled();
  expect(client.getAgentExecution).not.toHaveBeenCalled();
});

test.each(["--steer", "--interrupt"])("%s selects immediate agent delivery", async (flag) => {
  const result = await send(flag, "--message-id", "stable-id");
  expect(client.sendAgentMessage).toHaveBeenCalledWith(
    recipient,
    "prompt",
    expect.objectContaining({ activeTurnBehavior: flag.slice(2) }),
  );
  expect(result.data).toMatchObject({ status: "sent", messageId: "stable-id" });
});

test("explicit wait queries the exact queued submission outcome", async () => {
  client.getAgentExecution.mockResolvedValue({
    agentId: recipient,
    executionId: "execution-id",
    status: "completed",
  });

  const result = await send("--queue", "--wait", "--message-id", "stable-id");

  expect(client.getAgentExecution).toHaveBeenCalledExactlyOnceWith(recipient, {
    kind: "submission",
    clientMessageId: "stable-id",
  });
  expect(result.data).toMatchObject({ status: "completed", executionId: "execution-id" });
});

test("an explicit human send drops agent provenance and waits by default", async () => {
  client.sendAgentMessage.mockResolvedValue({});
  const result = await send("--as-user", "--message-id", "stable-id");

  expect(client.sendAgentMessage).toHaveBeenCalledWith(
    recipient,
    "prompt",
    expect.objectContaining({ activeTurnBehavior: "interrupt", sourceAgentId: undefined }),
  );
  expect(client.waitForFinish).toHaveBeenCalledExactlyOnceWith(recipient, 600000);
  expect(result.data).toMatchObject({ status: "completed", messageId: "stable-id" });
});

test("a lost acknowledgement preserves the submitted ID and reports an unknown outcome", async () => {
  client.sendAgentMessage.mockRejectedValue(
    new DaemonConnectionError("Connection lost", "DAEMON_CONNECTION_LOST", {
      outcome: "unknown",
    }),
  );

  await expect(send("--message-id", "stable-id")).resolves.toMatchObject({
    data: { agentId: recipient, messageId: "stable-id", status: "unknown" },
  });
  expect(client.sendAgentMessage).toHaveBeenCalledOnce();
});

test("--server sends a remote peer message through the local daemon and returns its receipt", async () => {
  const result = await send("--server", "srv_remote", "--steer", "--message-id", "stable-id");

  expect(client.sendPeerMessage).toHaveBeenCalledExactlyOnceWith({
    senderAgentId: sender,
    serverId: "srv_remote",
    recipientAgentId: "recipient",
    text: "prompt",
    clientMessageId: "stable-id",
    activeTurnBehavior: "steer",
    images: undefined,
  });
  expect(client.sendAgentMessage).not.toHaveBeenCalled();
  expect(result.data).toEqual({
    agentId: "recipient",
    messageId: "stable-id",
    status: "sent",
    message: "Message accepted; not waiting for completion",
  });
});

test("--server queues by default and refuses to wait on a remote destination", async () => {
  await expect(send("--server", "srv_remote")).resolves.toMatchObject({
    data: { status: "queued" },
  });
  await expect(send("--server", "srv_remote", "--wait")).rejects.toMatchObject({
    code: "REMOTE_WAIT_UNAVAILABLE",
  });
  expect(client.sendPeerMessage).toHaveBeenCalledOnce();
});

test("--server naming this daemon keeps the local agent send", async () => {
  await send("--server", "srv_local", "--message-id", "stable-id");
  expect(client.sendPeerMessage).not.toHaveBeenCalled();
  expect(client.sendAgentMessage).toHaveBeenCalledOnce();
});

test("--server needs an agent sender and cannot combine with --as-user", async () => {
  await expect(send("--server", "srv_remote", "--as-user")).rejects.toMatchObject({
    code: "TARGET_AMBIGUOUS",
  });
  vi.stubEnv("PASEO_AGENT_ID", "");
  await expect(send("--server", "srv_remote")).rejects.toMatchObject({
    code: "PEER_SENDER_REQUIRED",
  });
  expect(client.sendPeerMessage).not.toHaveBeenCalled();
});
