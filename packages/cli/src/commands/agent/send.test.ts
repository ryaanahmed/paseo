import { Command } from "commander";
import { afterEach, expect, it, vi } from "vitest";
import { AgentSnapshotPayloadSchema } from "@getpaseo/protocol/messages";
import { AgentMessageRejectedError, DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { AgentExecution } from "@getpaseo/protocol/agent-execution";
import { renderTable } from "../../output/table.js";
import { connectToDaemon } from "../../utils/client.js";
import { addSendOptions, runSendCommand } from "./send.js";

vi.mock("../../utils/client.js", () => ({ connectToDaemon: vi.fn() }));

const daemonTarget = { kind: "endpoint", host: "localhost:6768" } as const;
const localTarget = { kind: "instance", home: "/tmp/paseo-peer-test" } as const;

function recordingClient() {
  const client = new DaemonClient({ url: "ws://localhost:6768", clientId: "send-test" });
  const fetch = vi.spyOn(client, "fetchAgent").mockResolvedValue({
    agent: AgentSnapshotPayloadSchema.parse({
      id: "resolved-recipient",
      provider: "codex",
      cwd: "/repo",
      model: null,
      createdAt: "2026-10-15T00:00:00.000Z",
      updatedAt: "2026-10-15T00:00:00.000Z",
      lastUserMessageAt: null,
      status: "idle",
      currentModeId: null,
      availableModes: [],
      pendingPermissions: [],
      persistence: null,
      title: "Recipient",
      capabilities: {
        supportsStreaming: true,
        supportsSessionPersistence: true,
        supportsDynamicModes: false,
        supportsMcpServers: true,
        supportsReasoningStream: true,
        supportsToolInvocations: true,
      },
    }),
    project: null,
  });
  const send = vi.spyOn(client, "sendAgentMessage").mockResolvedValue({
    requestId: "request",
    agentId: "resolved-recipient",
    accepted: true,
    queued: true,
    error: null,
  });
  const execution = vi.spyOn(client, "getAgentExecution").mockResolvedValue(null);
  const wait = vi.spyOn(client, "waitForFinish").mockResolvedValue({
    requestId: "unrelated-turn",
    status: "idle",
    final: null,
    error: null,
    lastMessage: null,
  });
  const close = vi.spyOn(client, "close").mockResolvedValue();
  vi.mocked(connectToDaemon).mockResolvedValue(client);
  return { client, fetch, send, execution, wait, close };
}

function receipt(status: AgentExecution["status"]): AgentExecution {
  return {
    agentId: "resolved-recipient",
    executionId: "this-execution",
    provider: "codex",
    turnId: "this-turn",
    status,
    startedAt: "2026-10-15T00:00:00.000Z",
    updatedAt: "2026-10-15T00:00:00.000Z",
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

it.each(["", "   "])(
  "rejects a missing local peer sender before connecting (%j)",
  async (value) => {
    vi.stubEnv("PASEO_AGENT_ID", value);
    await expect(
      runSendCommand("recipient", "hello", { daemonTarget: localTarget }, new Command()),
    ).rejects.toMatchObject({ code: "PEER_SENDER_REQUIRED" });
    expect(connectToDaemon).not.toHaveBeenCalled();
  },
);

it("rejects a remote endpoint as the peer origin", async () => {
  vi.stubEnv("PASEO_AGENT_ID", "sender");
  await expect(
    runSendCommand("recipient", "hello", { daemonTarget }, new Command()),
  ).rejects.toMatchObject({ code: "PEER_ORIGIN_REQUIRED" });
  expect(connectToDaemon).not.toHaveBeenCalled();
});

it("rejects a sender ID that does not resolve exactly on the origin", async () => {
  vi.stubEnv("PASEO_AGENT_ID", "different-agent");
  const client = recordingClient();
  const sendPeer = vi.spyOn(client.client, "sendPeerMessage");
  await expect(
    runSendCommand("recipient", "hello", { daemonTarget: localTarget }, new Command()),
  ).rejects.toMatchObject({ code: "SEND_REJECTED" });
  expect(sendPeer).not.toHaveBeenCalled();
});

it("submits a queued peer message through the local origin with a stable ID", async () => {
  vi.stubEnv("PASEO_AGENT_ID", "resolved-recipient");
  const client = recordingClient();
  vi.spyOn(client.client, "getLastServerInfoMessage").mockReturnValue({
    status: "server_info",
    serverId: "srv_origin",
  } as ReturnType<DaemonClient["getLastServerInfoMessage"]>);
  const sendPeer = vi.spyOn(client.client, "sendPeerMessage").mockResolvedValue({
    requestId: "request",
    serverId: "srv_destination",
    recipientAgentId: "remote-recipient",
    clientMessageId: "accepted",
    queued: true,
  });
  const result = await runSendCommand(
    "remote-recipient",
    "hello",
    { daemonTarget: localTarget, server: "srv_destination", wait: false },
    new Command(),
  );
  expect(sendPeer).toHaveBeenCalledWith({
    senderAgentId: "resolved-recipient",
    serverId: "srv_destination",
    recipientAgentId: "remote-recipient",
    text: "hello",
    clientMessageId: expect.any(String),
    activeTurnBehavior: "queue",
    images: undefined,
  });
  expect(result.data).toMatchObject({ status: "queued", agentId: "remote-recipient" });
  expect(client.send).not.toHaveBeenCalled();
});

it.each([
  { sourceAgentId: "", activeTurnBehavior: "interrupt" },
  { sourceAgentId: "sender", activeTurnBehavior: "steer" },
  { sourceAgentId: " sender ", activeTurnBehavior: "steer" },
  { sourceAgentId: "   ", activeTurnBehavior: "interrupt" },
])(
  "explicit human send ignores source $sourceAgentId and reports acceptance",
  async ({ sourceAgentId }) => {
    vi.stubEnv("PASEO_AGENT_ID", sourceAgentId);
    const client = recordingClient();
    client.send.mockResolvedValue({
      requestId: "request",
      agentId: "resolved-recipient",
      accepted: true,
      error: null,
    });
    const result = await runSendCommand(
      "recipient",
      "hello",
      { daemonTarget, asUser: true, wait: false },
      new Command(),
    );
    expect(client.send).toHaveBeenCalledWith("resolved-recipient", "hello", {
      images: undefined,
      activeTurnBehavior: "interrupt",
      messageId: expect.any(String),
    });
    expect(result.data).toEqual({
      agentId: "resolved-recipient",
      status: "sent",
      messageId: client.send.mock.calls[0]?.[2]?.messageId,
      message: "Message accepted; not waiting for completion",
    });
    expect(client.wait).not.toHaveBeenCalled();
    expect(client.execution).not.toHaveBeenCalled();
    expect(client.close).toHaveBeenCalledOnce();
  },
);

it.each(["interrupt", "steer", "queue"] as const)(
  "accepts explicit %s without coupling it to --no-wait",
  async (activeTurnBehavior) => {
    const sourceAgentId = activeTurnBehavior === "steer" ? "" : "sender";
    vi.stubEnv("PASEO_AGENT_ID", sourceAgentId);
    const client = recordingClient();
    client.send.mockResolvedValue({
      requestId: "request",
      agentId: "recipient",
      accepted: true,
      error: null,
    });
    const result = await runSendCommand(
      "recipient",
      "urgent",
      { daemonTarget, asUser: true, [activeTurnBehavior]: true, wait: false },
      new Command(),
    );
    expect(client.send.mock.calls[0]?.[2]).toMatchObject({ activeTurnBehavior });
    expect(result.data.status).toBe("sent");
    expect(client.wait).not.toHaveBeenCalled();
  },
);

it.each([
  { sourceAgentId: "sender", options: {}, status: "completed" },
  { sourceAgentId: "", options: { steer: true }, status: "sent" },
  { sourceAgentId: "sender", options: { interrupt: true }, status: "completed" },
  { sourceAgentId: "", options: {}, status: "completed" },
])(
  "reports $status after waiting with source $sourceAgentId and options $options",
  async ({ sourceAgentId, options, status }) => {
    vi.stubEnv("PASEO_AGENT_ID", sourceAgentId);
    const client = recordingClient();
    const result = await runSendCommand(
      "recipient",
      "Coordination update",
      { daemonTarget, asUser: true, ...options, wait: true },
      new Command(),
    );
    expect(client.wait).toHaveBeenCalledWith("resolved-recipient", 600000);
    expect(client.execution).not.toHaveBeenCalled();
    expect(result.data).toEqual({
      agentId: "resolved-recipient",
      messageId: client.send.mock.calls[0]?.[2]?.messageId,
      status,
      message:
        status === "sent"
          ? "Message accepted; recipient is idle. Completion of this steered message was not independently verified."
          : "Agent completed processing the message",
    });
  },
);

it("waits for its own queued submission across an unrelated turn finishing", async () => {
  vi.useFakeTimers();
  const client = recordingClient();
  client.execution
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce(receipt("running"))
    .mockResolvedValueOnce(receipt("completed"));
  let finished = false;
  const pending = runSendCommand(
    "recipient",
    "next",
    { daemonTarget, asUser: true, queue: true },
    new Command(),
  ).then((result) => {
    finished = true;
    return result;
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(finished).toBe(false);
  await vi.advanceTimersByTimeAsync(1000);
  expect(finished).toBe(false);
  await vi.advanceTimersByTimeAsync(1000);
  const result = await pending;
  const messageId = client.send.mock.calls[0]?.[2]?.messageId;
  expect(client.execution.mock.calls).toEqual(
    Array.from({ length: 3 }, () => [
      "resolved-recipient",
      { kind: "submission", clientMessageId: messageId },
    ]),
  );
  expect(client.wait).not.toHaveBeenCalled();
  expect(result.data).toMatchObject({
    status: "completed",
    messageId,
    executionId: "this-execution",
  });
});

it.each(["failed", "canceled", "unknown"] as const)(
  "does not report %s execution as completed",
  async (status) => {
    const client = recordingClient();
    client.execution.mockResolvedValue(receipt(status));
    const result = await runSendCommand(
      "recipient",
      "next",
      { daemonTarget, asUser: true, queue: true },
      new Command(),
    );
    expect(result.data).toMatchObject({
      status: "error",
      executionId: "this-execution",
      message: `Message execution ${status}`,
    });
  },
);

it("times out while the exact submission remains pending instead of declaring idle success", async () => {
  vi.useFakeTimers();
  const client = recordingClient();
  const pending = runSendCommand(
    "recipient",
    "next",
    { daemonTarget, asUser: true, queue: true },
    new Command(),
  );
  await vi.advanceTimersByTimeAsync(600000);
  expect((await pending).data).toMatchObject({ status: "timeout", messageId: expect.any(String) });
  expect(client.wait).not.toHaveBeenCalled();
});

it("accepts --interrupt with --no-wait and leaves waiting mode to the sender type", () => {
  const defaultCommand = addSendOptions(new Command());
  defaultCommand.parse(["recipient", "hello"], { from: "user" });
  expect(defaultCommand.opts().wait).toBeUndefined();
  const command = addSendOptions(new Command());
  command.parse(["recipient", "hello", "--interrupt", "--no-wait"], { from: "user" });
  expect(command.opts()).toMatchObject({ interrupt: true, wait: false });
});

it("acknowledges remote peers by default and preserves an explicit message ID", async () => {
  vi.stubEnv("PASEO_AGENT_ID", "resolved-recipient");
  const client = recordingClient();
  vi.spyOn(client.client, "getLastServerInfoMessage").mockReturnValue({
    status: "server_info",
    serverId: "srv_origin",
  } as ReturnType<DaemonClient["getLastServerInfoMessage"]>);
  const sendPeer = vi.spyOn(client.client, "sendPeerMessage").mockResolvedValue({
    requestId: "request",
    serverId: "srv_destination",
    recipientAgentId: "remote-recipient",
    clientMessageId: "stable-retry-id",
    queued: true,
  });
  const result = await runSendCommand(
    "remote-recipient",
    "hello",
    {
      daemonTarget: localTarget,
      server: "srv_destination",
      messageId: "stable-retry-id",
    },
    new Command(),
  );
  expect(sendPeer).toHaveBeenCalledWith(
    expect.objectContaining({ clientMessageId: "stable-retry-id" }),
  );
  expect(result.data).toMatchObject({ status: "queued", messageId: "stable-retry-id" });
  expect(client.execution).not.toHaveBeenCalled();
});

it("rejects explicit remote waiting before submitting a peer message", async () => {
  vi.stubEnv("PASEO_AGENT_ID", "resolved-recipient");
  const client = recordingClient();
  vi.spyOn(client.client, "getLastServerInfoMessage").mockReturnValue({
    status: "server_info",
    serverId: "srv_origin",
  } as ReturnType<DaemonClient["getLastServerInfoMessage"]>);
  const sendPeer = vi.spyOn(client.client, "sendPeerMessage");
  await expect(
    runSendCommand(
      "remote-recipient",
      "hello",
      {
        daemonTarget: localTarget,
        server: "srv_destination",
        wait: true,
      },
      new Command(),
    ),
  ).rejects.toMatchObject({ code: "REMOTE_WAIT_UNAVAILABLE" });
  expect(sendPeer).not.toHaveBeenCalled();
});

it("preserves durable acceptance when the connection drops while observing execution", async () => {
  const client = recordingClient();
  client.execution.mockRejectedValue(
    Object.assign(new Error("connection closed"), { code: "ECONNRESET" }),
  );
  const result = await runSendCommand(
    "recipient",
    "next",
    { daemonTarget, asUser: true, queue: true },
    new Command(),
  );
  expect(result.data).toEqual({
    agentId: "resolved-recipient",
    messageId: client.send.mock.calls[0]?.[2]?.messageId,
    status: "unknown",
    message: "Message accepted; completion could not be observed: connection closed",
  });
  expect(client.send).toHaveBeenCalledOnce();
  expect(client.wait).not.toHaveBeenCalled();
  expect(client.close).toHaveBeenCalledOnce();
});

it("retains the exact submission identity when durable enqueue succeeds but its acknowledgement is lost", async () => {
  const client = recordingClient();
  const persisted: Array<{ agentId: string; messageId: string | undefined }> = [];
  client.send.mockImplementation(async (agentId, _text, options) => {
    persisted.push({ agentId, messageId: options?.messageId });
    throw Object.assign(new Error("acknowledgement timed out"), { code: "DAEMON_REQUEST_TIMEOUT" });
  });
  const result = await runSendCommand(
    "recipient-prefix",
    "next",
    { daemonTarget, asUser: true, queue: true },
    new Command(),
  );
  expect(client.fetch).toHaveBeenCalledWith({ agentId: "recipient-prefix" });
  expect(persisted).toEqual([{ agentId: "resolved-recipient", messageId: expect.any(String) }]);
  expect(result.data).toMatchObject({
    agentId: "resolved-recipient",
    messageId: persisted[0]?.messageId,
    status: "unknown",
  });
  expect(result.data.message).toContain("acceptance is unknown");
  const output = renderTable(result, {
    format: "table",
    quiet: false,
    noHeaders: false,
    noColor: true,
  });
  expect(output).toContain(persisted[0]?.messageId);
  expect(output).toContain("resolved-recipient");
  expect(client.send).toHaveBeenCalledOnce();
  expect(client.execution).not.toHaveBeenCalled();
  expect(client.close).toHaveBeenCalledOnce();
});

it("distinguishes explicit rejection from uncertain submission and preserves its attempted identity", async () => {
  const client = recordingClient();
  client.send.mockRejectedValue(new AgentMessageRejectedError("Update the Paseo host"));
  const pending = runSendCommand(
    "recipient",
    "next",
    { daemonTarget, asUser: true, queue: true },
    new Command(),
  );
  await expect(pending).rejects.toMatchObject({
    code: "SEND_REJECTED",
    message: "Update the Paseo host",
    details: { agentId: "resolved-recipient", messageId: expect.any(String) },
  });
  expect(client.send).toHaveBeenCalledOnce();
  expect(client.close).toHaveBeenCalledOnce();
});

it("accepts explicit queueing without waiting and refuses conflicting delivery flags", () => {
  const queued = addSendOptions(new Command());
  queued.parse(["recipient", "next", "--queue", "--no-wait"], { from: "user" });
  expect(queued.opts()).toMatchObject({ queue: true, wait: false });
  const conflicting = addSendOptions(new Command())
    .exitOverride()
    .configureOutput({ writeErr: () => {} });
  expect(() =>
    conflicting.parse(["recipient", "next", "--queue", "--interrupt"], { from: "user" }),
  ).toThrow();
});

it("accepts --steer without waiting", () => {
  const command = addSendOptions(new Command())
    .exitOverride()
    .configureOutput({ writeErr: () => {} });
  command.parse(["recipient", "hello", "--steer", "--no-wait"], { from: "user" });
  expect(command.opts()).toMatchObject({ steer: true, wait: false });
});

it.each([
  ["--steer", "--interrupt"],
  ["--interrupt", "--steer"],
  ["--steer", "--queue"],
  ["--queue", "--steer"],
])("refuses conflicting delivery flags %s %s", (first, second) => {
  const command = addSendOptions(new Command())
    .exitOverride()
    .configureOutput({ writeErr: () => {} });
  expect(() => command.parse(["recipient", "hello", first, second], { from: "user" })).toThrow(
    /cannot be used with option/,
  );
});

it("describes queue as the agent default in steering help", () => {
  const command = addSendOptions(new Command("send"));
  expect(command.helpInformation().replace(/\s+/g, " ")).toContain(
    "agent messages queue by default",
  );
  expect(command.helpInformation()).not.toContain("default for agent messages");
});

it.each(["interrupt", "steer"] as const)(
  "forwards the --behavior %s alias to human admission",
  async (behavior) => {
    const client = recordingClient();
    await runSendCommand(
      "recipient",
      "hello",
      { daemonTarget, asUser: true, behavior, wait: false },
      new Command(),
    );
    expect(client.send).toHaveBeenCalledWith(
      "resolved-recipient",
      "hello",
      expect.objectContaining({ activeTurnBehavior: behavior }),
    );
  },
);

it.each(["--interrupt", "--steer", "--queue"])("rejects --behavior combined with %s", (flag) => {
  const command = addSendOptions(new Command()).exitOverride();
  command.configureOutput({ writeErr: () => {} });
  expect(() =>
    command.parse(["recipient", "hello", "--behavior", "steer", flag], { from: "user" }),
  ).toThrow();
});

it("explains queued delivery to a busy recipient in text and additive JSON output", async () => {
  const client = recordingClient();
  const snapshot = await client.fetch({ agentId: "recipient" });
  client.fetch.mockResolvedValue({
    ...snapshot!,
    agent: { ...snapshot!.agent, status: "running" },
  });
  const result = await runSendCommand(
    "recipient",
    "next",
    { daemonTarget, asUser: true, queue: true, wait: false },
    new Command(),
  );
  expect(result.data).toMatchObject({
    agentId: "resolved-recipient",
    status: "queued",
    messageId: expect.any(String),
    message: "Message queued; not waiting for execution",
    deliveryHint:
      "If the recipient is busy, this message waits until its turn ends. Use --steer to deliver at once.",
  });
  const output = renderTable(result, {
    format: "table",
    quiet: false,
    noHeaders: false,
    noColor: true,
  });
  expect(output).toContain("waits until its turn ends");
  expect(output).toContain("--steer");
});
