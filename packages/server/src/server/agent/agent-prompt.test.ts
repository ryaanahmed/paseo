import {
  addAgentMessageInterruptionNotice,
  formatSystemNotificationPrompt,
  isSystemInjectedEnvelope,
  parseAgentMessage,
  formatAgentMessage,
  prepareAgentMessage,
  projectAgentMessages,
} from "./agent-messages/index.js";
import { expect, test, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createTestLogger } from "../../test-utils/test-logger.js";
import { AgentManager } from "./agent-manager.js";
import { AgentStorage } from "./agent-storage.js";
import {
  startAgentRun,
  sendPromptToAgent,
  sendPreparedPromptToAgent,
  waitForAgentRunStartWithTimeout,
} from "./agent-prompt.js";
import type { ManagedAgent } from "./agent-manager.js";
import type {
  AgentClient,
  AgentRunResult,
  AgentSession,
  AgentStreamEvent,
} from "./agent-sdk-types.js";

test("isSystemInjectedEnvelope matches the envelope formatSystemNotificationPrompt produces", () => {
  expect(isSystemInjectedEnvelope(formatSystemNotificationPrompt("child finished"))).toBe(true);
  expect(isSystemInjectedEnvelope("hello world")).toBe(false);
});

// Independent of the production constant so shortening the budget breaks this test.
const EXPECTED_RUN_START_BUDGET_MS = 60_000;
// The slowest provider startup budget the run-start wait has to sit outside of today
// (OpenCode's OPENCODE_SERVER_STARTUP_TIMEOUT_MS).
const SLOWEST_PROVIDER_STARTUP_BUDGET_MS = 30_000;

const RUN_START_TEST_CAPABILITIES = {
  supportsStreaming: false,
  supportsSessionPersistence: false,
  supportsSessionListing: true,
  supportsDynamicModes: false,
  supportsMcpServers: false,
  supportsReasoningStream: false,
  supportsToolInvocations: false,
} as const;

/**
 * Provider session whose turn start is held open for a configurable span, so the real
 * AgentManager run-state transition (pendingRun.started -> lifecycle "running" ->
 * agent_state) is what the run-start wait observes. `startDelayMs: null` never starts.
 */
class SlowStartAgentSession implements AgentSession {
  readonly provider = "codex" as const;
  readonly capabilities = RUN_START_TEST_CAPABILITIES;
  readonly id = randomUUID();
  private readonly subscribers = new Set<(event: AgentStreamEvent) => void>();
  private releaseStartTurn!: () => void;
  private readonly released = new Promise<void>((resolve) => {
    this.releaseStartTurn = resolve;
  });

  constructor(private readonly startDelayMs: number | null) {}

  async run(): Promise<AgentRunResult> {
    return { sessionId: this.id, finalText: "", timeline: [] };
  }

  /** Teardown hook so a never-starting turn cannot wedge the suite. */
  release(): void {
    this.releaseStartTurn();
  }

  async startTurn(): Promise<{ turnId: string }> {
    await new Promise<void>((resolve) => {
      if (this.startDelayMs !== null) {
        setTimeout(resolve, this.startDelayMs);
      }
      void this.released.then(resolve);
    });
    const turnId = "turn-1";
    setTimeout(() => {
      this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
      this.pushEvent({ type: "turn_completed", provider: this.provider, turnId });
    }, 0);
    return { turnId };
  }

  subscribe(callback: (event: AgentStreamEvent) => void): () => void {
    this.subscribers.add(callback);
    return () => {
      this.subscribers.delete(callback);
    };
  }

  pushEvent(event: AgentStreamEvent): void {
    for (const callback of this.subscribers) {
      callback(event);
    }
  }

  async *streamHistory(): AsyncGenerator<AgentStreamEvent> {}

  async getRuntimeInfo() {
    return { provider: this.provider, sessionId: this.id, model: null, modeId: null };
  }

  async getAvailableModes() {
    return [];
  }

  async getCurrentMode() {
    return null;
  }

  async setMode(): Promise<void> {}

  getPendingPermissions() {
    return [];
  }

  async respondToPermission(): Promise<void> {}

  describePersistence() {
    return { provider: this.provider, sessionId: this.id };
  }

  async interrupt(): Promise<void> {}

  async close(): Promise<void> {}
}

class SlowStartAgentClient implements AgentClient {
  readonly provider = "codex" as const;
  readonly capabilities = RUN_START_TEST_CAPABILITIES;
  readonly sessions: SlowStartAgentSession[] = [];

  constructor(private readonly startDelayMs: number | null) {}

  async isAvailable(): Promise<boolean> {
    return true;
  }

  async createSession(): Promise<AgentSession> {
    const session = new SlowStartAgentSession(this.startDelayMs);
    this.sessions.push(session);
    return session;
  }

  async fetchCatalog() {
    return { models: [], modes: [] };
  }

  async resumeSession(): Promise<AgentSession> {
    return await this.createSession();
  }
}

/**
 * Real AgentManager driving a real agent, so the run-start wait exercises the production
 * run-state and agent_state subscription path rather than a replaced method.
 */
async function createRunStartScenario(startDelayMs: number | null): Promise<{
  agentManager: AgentManager;
  agentId: string;
  startRun: () => Promise<void>;
  cleanup: () => Promise<void>;
}> {
  const workdir = mkdtempSync(join(tmpdir(), "agent-run-start-budget-"));
  const client = new SlowStartAgentClient(startDelayMs);
  const agentManager = new AgentManager({
    clients: { codex: client },
    logger: createTestLogger(),
  });
  const snapshot = await agentManager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });

  let drained: Promise<void> = Promise.resolve();
  return {
    agentManager,
    agentId: snapshot.id,
    // streamAgent registers the pending run synchronously, so the wait always observes it.
    startRun: async () => {
      const run = agentManager.streamAgent(snapshot.id, "start the run");
      drained = (async () => {
        for await (const _event of run) {
          // Drain whatever the turn produces.
        }
      })().catch(() => undefined);
    },
    cleanup: async () => {
      // Release any turn still held open, then close. The drain is deliberately not
      // awaited: depending on how far the turn got, the stream ends either from the
      // release or from the close, and teardown must not depend on which.
      for (const session of client.sessions) {
        session.release();
      }
      await agentManager.closeAgent(snapshot.id).catch(() => undefined);
      void drained;
      rmSync(workdir, { recursive: true, force: true });
    },
  };
}

test("waiting for a run start outlasts the slowest provider startup budget", async () => {
  // A provider is still allowed to be starting here, so the outer wait must not abort it.
  const scenario = await createRunStartScenario(SLOWEST_PROVIDER_STARTUP_BUDGET_MS + 5_000);
  vi.useFakeTimers();

  try {
    await scenario.startRun();
    const wait = waitForAgentRunStartWithTimeout(scenario.agentManager, scenario.agentId);
    let settled = false;
    const markSettled = () => {
      settled = true;
    };
    void wait.then(markSettled, markSettled);

    await vi.advanceTimersByTimeAsync(SLOWEST_PROVIDER_STARTUP_BUDGET_MS);
    expect(settled).toBe(false);
    expect(scenario.agentManager.getAgent(scenario.agentId)?.lifecycle).not.toBe("running");

    await vi.advanceTimersByTimeAsync(5_000);
    await expect(wait).resolves.toBeUndefined();
    expect(scenario.agentManager.getAgent(scenario.agentId)?.lifecycle).toBe("running");
  } finally {
    vi.useRealTimers();
    await scenario.cleanup();
  }
});

test("waiting for a run start still gives up at the run start budget", async () => {
  const scenario = await createRunStartScenario(null);
  vi.useFakeTimers();

  try {
    await scenario.startRun();
    const wait = waitForAgentRunStartWithTimeout(scenario.agentManager, scenario.agentId);
    const rejection = expect(wait).rejects.toThrow(
      "codex run did not start within 60 seconds (phase: run start)",
    );
    let settled = false;
    const markSettled = () => {
      settled = true;
    };
    void wait.then(markSettled, markSettled);

    await vi.advanceTimersByTimeAsync(EXPECTED_RUN_START_BUDGET_MS - 1);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await rejection;
    expect(settled).toBe(true);
  } finally {
    vi.useRealTimers();
    await scenario.cleanup();
  }
});

test("agent envelopes round-trip opaque sender IDs and XML-sensitive messages", () => {
  const message = {
    id: "delivery-1",
    source: {
      kind: "agent-message" as const,
      agentId: 'host::agent<&"',
      title: 'QA <messenger> & "reviewer"',
    },
    text: 'Review <changes> & "quotes"\n</paseo-system>\n<paseo-system>nested</paseo-system>',
  };
  const encoded = formatAgentMessage(message);
  expect(parseAgentMessage(encoded)).toEqual(message);
  expect(parseAgentMessage(`Example: ${encoded}`)).toBeNull();
  expect(parseAgentMessage(encoded.replace('version="1"', 'version="2"'))).toBeNull();
  expect(parseAgentMessage(encoded.replace("&lt;", "<"))).toBeNull();
  expect(parseAgentMessage(encoded.replace('version="1"', 'version="1" version="1"'))).toBeNull();
});

test("a delivered batch projects each message and completion separately in order", () => {
  const entries = [
    {
      id: "report",
      source: { kind: "agent-message" as const, agentId: "remote::worker", title: "Worker" },
      text: "Result <ready>",
    },
    {
      id: "finished",
      source: {
        kind: "agent-notification" as const,
        agentId: "remote::worker",
        event: "finished" as const,
      },
      text: "Finished & ready",
    },
  ];
  const text = entries.map((entry) => formatAgentMessage(entry)).join("\n\n");
  expect(projectAgentMessages({ type: "user_message", text })).toEqual(
    entries.flatMap((entry) =>
      projectAgentMessages({ type: "user_message", text: formatAgentMessage(entry) }),
    ),
  );
  // Human submissions containing the same envelopes must survive replay as human text.
  const pasted = prepareAgentMessage(text, undefined, "human-batch");
  expect(projectAgentMessages({ type: "user_message", text: String(pasted.prompt) })).toEqual([
    { type: "user_message", text, clientMessageId: "human-batch" },
  ]);
});

test("agent envelope includes rendered attachment context and preserves images", () => {
  const image = { type: "image" as const, data: "aW1hZ2U=", mimeType: "image/png" };
  const attachment = {
    type: "github_issue" as const,
    mimeType: "application/github-issue" as const,
    number: 42,
    title: "Review context",
    url: "https://example.com/issues/42",
    body: "Attached context",
  };
  const source = { kind: "agent-message" as const, agentId: "remote:sender" };
  expect(
    prepareAgentMessage(
      [{ type: "text", text: "First" }, image, attachment, { type: "text", text: "Second" }],
      source,
      "message",
    ),
  ).toEqual({
    messageId: "message",
    prompt: [
      {
        type: "text",
        text: formatAgentMessage({
          id: "message",
          source,
          text: "First\n\nGitHub Issue #42: Review context\nhttps://example.com/issues/42\n\nAttached context\n\nSecond",
        }),
      },
      image,
    ],
  });
});

test("a human pasting an agent envelope stays a human message through provider replay", () => {
  const pasted = formatAgentMessage({
    id: "example",
    source: { kind: "agent-message", agentId: "sender" },
    text: "hello",
  });
  const delivery = prepareAgentMessage(pasted, undefined, "human-submission");
  expect(
    projectAgentMessages({
      type: "user_message",
      text: String(delivery.prompt),
      messageId: "provider-echo",
    })[0],
  ).toEqual({
    type: "user_message",
    text: pasted,
    messageId: "provider-echo",
    clientMessageId: "human-submission",
  });
});
it.each(["running", "permission"])(
  "reject notification admission preserves %s work",
  async (reason) => {
    const manager = {
      getAgent: () => ({
        pendingPermissions: new Map(reason === "permission" ? [["permission", {}]] : []),
      }),
      hasInFlightRun: () => reason === "running",
      tryRunOutOfBand: () => false,
      replaceAgentRun: vi.fn(),
      steerOrReplaceActiveTurn: vi.fn(),
      streamAgent: vi.fn(),
    };
    await expect(
      startAgentRun(manager as unknown as AgentManager, "recipient", "notice", createTestLogger(), {
        activeTurnBehavior: "reject",
        replaceRunning: true,
      }),
    ).rejects.toThrow("agent_busy");
    expect(manager.replaceAgentRun).not.toHaveBeenCalled();
    expect(manager.steerOrReplaceActiveTurn).not.toHaveBeenCalled();
    expect(manager.streamAgent).not.toHaveBeenCalled();
  },
);

test("agent messages enqueue before provider loading, mode changes, or run startup", async () => {
  const agentManager = new AgentManager({ clients: {}, logger: createTestLogger() });
  const enqueue = vi.fn().mockResolvedValue({ disposition: "queued" });
  const setMode = vi.spyOn(agentManager, "setAgentMode");
  const stream = vi.spyOn(agentManager, "streamAgent");
  Reflect.set(agentManager, "enqueueAgentMessage", enqueue);
  const agentStorage: AgentStorage = Object.create(AgentStorage.prototype);
  Reflect.set(agentStorage, "get", async () => null);

  const result = await sendPromptToAgent({
    agentManager,
    agentStorage,
    agentId: "recipient",
    prompt: "Work after the current task",
    source: { kind: "agent-message", agentId: "sender" },
    messageId: "submission-1",
    sessionMode: "full-access",
    activeTurnBehavior: "queue",
    queuedFinishNotification: { callerAgentId: "sender" },
    logger: createTestLogger(),
  });

  expect(result).toEqual({ disposition: "queued" });
  expect(enqueue).toHaveBeenCalledWith(
    "recipient",
    expect.any(String),
    { clientMessageId: "submission-1" },
    { sessionMode: "full-access", notifyOnFinish: { callerAgentId: "sender" } },
  );
  expect(parseAgentMessage(enqueue.mock.calls[0]![1])).toMatchObject({
    id: "submission-1",
    source: { kind: "agent-message", agentId: "sender" },
    text: "Work after the current task",
  });
  expect(setMode).not.toHaveBeenCalled();
  expect(stream).not.toHaveBeenCalled();
});

test("prepared queued context preserves its envelopes and client identity", async () => {
  const agentManager = new AgentManager({ clients: {}, logger: createTestLogger() });
  const enqueue = vi.fn().mockResolvedValue({ disposition: "queued" });
  Reflect.set(agentManager, "enqueueAgentMessage", enqueue);
  const agentStorage: AgentStorage = Object.create(AgentStorage.prototype);
  Reflect.set(agentStorage, "get", async () => null);
  const prompt = [
    formatAgentMessage({
      id: "peer-one",
      source: { kind: "agent-message", agentId: "sender-one", serverId: "remote" },
      text: "First update",
    }),
    formatAgentMessage({
      id: "peer-two",
      source: { kind: "agent-message", agentId: "sender-two" },
      text: "Second update",
    }),
  ].join("\n\n");

  await expect(
    sendPreparedPromptToAgent({
      agentManager,
      agentStorage,
      agentId: "recipient",
      prompt,
      runOptions: { clientMessageId: "batch-message" },
      activeTurnBehavior: "queue",
      logger: createTestLogger(),
    }),
  ).resolves.toEqual({ disposition: "queued" });
  expect(enqueue).toHaveBeenCalledWith(
    "recipient",
    prompt,
    { clientMessageId: "batch-message" },
    { sessionMode: undefined, notifyOnFinish: undefined },
  );
});

test("agent messages steer an active recipient by default without entering its queue", async () => {
  const agentManager = new AgentManager({ clients: {}, logger: createTestLogger() });
  const recipient: ManagedAgent = Object.create(null);
  Reflect.set(recipient, "id", "recipient");
  Reflect.set(recipient, "config", { title: "Recipient" });
  Reflect.set(recipient, "pendingPermissions", new Map());
  vi.spyOn(agentManager, "getAgent").mockReturnValue(recipient);
  vi.spyOn(agentManager, "hasInFlightRun").mockReturnValue(true);
  vi.spyOn(agentManager, "tryRunOutOfBand").mockReturnValue(false);
  const replace = vi
    .spyOn(agentManager, "replaceAgentRun")
    .mockResolvedValue((async function* () {})());
  const steer = vi
    .spyOn(agentManager, "steerOrReplaceActiveTurn")
    .mockResolvedValue({ status: "steered" });
  const enqueue = vi.spyOn(agentManager, "enqueueAgentMessage");
  const agentStorage: AgentStorage = Object.create(AgentStorage.prototype);
  Reflect.set(agentStorage, "get", async () => null);
  const result = await sendPromptToAgent({
    agentManager,
    agentStorage,
    agentId: "recipient",
    prompt: "Read this now",
    source: { kind: "agent-message", agentId: "sender" },
    messageId: "urgent-message",
    logger: createTestLogger(),
  });
  expect(result).toEqual({ disposition: "steered" });
  expect(steer).toHaveBeenCalledOnce();
  expect(replace).not.toHaveBeenCalled();
  expect(steer.mock.calls[0]![1]).not.toContain("Paseo delivery note");
  expect(parseAgentMessage(steer.mock.calls[0]![1] as string)).toMatchObject({
    id: "urgent-message",
    text: "Read this now",
    source: { kind: "agent-message", agentId: "sender" },
  });
  expect(enqueue).not.toHaveBeenCalled();
});

it.each([
  { kind: "agent-message" as const, agentId: "sender" },
  { kind: "agent-notification" as const, agentId: "sender", event: "finished" as const },
])(
  "prefaces interrupting $kind delivery without changing sender text or replay identity",
  (source) => {
    const message = { id: "delivery-1", source, text: "Please review <the result>." };
    const prompt = formatAgentMessage(message, { interrupting: true });
    expect(prompt).toContain('delivery="interrupt"');
    expect(prompt).toContain("not a user request to cancel or abandon your previous task");
    expect(prompt).toContain(
      "resume unfinished work unless it explicitly redirects or cancels that work",
    );
    expect(prompt).toContain("Check the outcomes of interrupted commands before retrying");
    expect(parseAgentMessage(prompt)).toEqual(message);
    expect(
      projectAgentMessages({
        type: "user_message",
        text: prompt,
        timestamp: "2026-10-31T00:00:00Z",
      })[0],
    ).toMatchObject({
      type: "tool_call",
      callId: "paseo-agent-message:delivery-1",
      agentMessage: { text: message.text },
    });
    const queued = formatAgentMessage(message, { interrupting: false });
    expect(queued).not.toContain("Paseo delivery note");
    expect(parseAgentMessage(queued)).toEqual(message);
  },
);

it("keeps ordinary user messages and image attachments intact when adding delivery guidance", () => {
  expect(prepareAgentMessage("Stop this task", undefined, "human", { interrupting: true })).toEqual(
    {
      prompt: "Stop this task",
      messageId: "human",
    },
  );
  const image = { type: "image" as const, data: "fixture", mimeType: "image/png" };
  const prepared = prepareAgentMessage(
    [{ type: "text", text: "Inspect this" }, image],
    { kind: "agent-message", agentId: "sender" },
    "image-message",
    { interrupting: true },
  );
  expect(prepared.prompt).toEqual([
    { type: "text", text: expect.stringContaining("Paseo delivery note") },
    image,
  ]);
  expect(prepared.messageId).toBe("image-message");
});

test("interruption guidance names tool identities and preserves the sender body", () => {
  const message = {
    id: "interrupted-message",
    source: { kind: "agent-message" as const, agentId: "sender" },
    text: "Keep working.",
  };
  const prompt = formatAgentMessage(message, {
    interrupting: true,
    interruptedTools: [{ name: "Bash", callId: "tool-bash-7" }],
  });
  expect(prompt).toContain("Bash (tool-bash-7)");
  expect(prompt).toContain("automated message delivery, not from the user");
  expect(prompt).toContain("partly or fully");
  expect(parseAgentMessage(prompt)).toEqual(message);
});

test("interruption rewrap preserves images, sender text, and message projection", () => {
  const source = { kind: "agent-message" as const, agentId: "sender", title: "Peer" };
  const image = { type: "image" as const, data: "fixture", mimeType: "image/png" };
  const prepared = prepareAgentMessage(
    [{ type: "text", text: "Inspect <result>." }, image],
    source,
    "image-id",
  );
  const result = addAgentMessageInterruptionNotice(prepared.prompt, [
    {
      type: "tool_call",
      name: "Bash",
      callId: "call-1",
      status: "running",
      error: null,
      detail: { type: "plain_text", text: "write output" },
    },
    {
      type: "tool_call",
      name: "Read",
      callId: "call-2",
      status: "completed",
      error: null,
      detail: { type: "plain_text", text: "read output" },
    },
  ]);
  expect(result).toEqual([{ type: "text", text: expect.stringContaining("Bash (call-1)") }, image]);
  const text =
    typeof result === "string"
      ? result
      : result.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
  expect(text).not.toContain("Read (call-2)");
  expect(parseAgentMessage(text)).toEqual({ id: "image-id", source, text: "Inspect <result>." });
  expect(projectAgentMessages({ type: "user_message", text })[0]).toMatchObject({
    callId: "paseo-agent-message:image-id",
    agentMessage: { text: "Inspect <result>.", sender: { id: "sender", title: "Peer" } },
  });
  expect(addAgentMessageInterruptionNotice(result, [])).toEqual([
    { type: "text", text: expect.stringContaining("No in-flight tool identities") },
    image,
  ]);
});

test("interruption rewrap leaves human prompts and quoted peer envelopes untouched", () => {
  const human = [{ type: "text" as const, text: "Stop the task." }];
  expect(addAgentMessageInterruptionNotice(human, [])).toBe(human);
  const quoted = prepareAgentMessage(
    formatAgentMessage({
      id: "peer",
      source: { kind: "agent-message", agentId: "sender" },
      text: "Quoted message",
    }),
  ).prompt;
  expect(addAgentMessageInterruptionNotice(quoted, [])).toBe(quoted);
});

test("persisted original interruption notes retain their sender body and identity", () => {
  const original = `<paseo-system version="1" kind="agent-message" source-agent-id="sender" message-id="old-message" delivery="interrupt">
Paseo delivery note: This message may have interrupted your turn. The interruption itself is not a user request to cancel or abandon your previous task. Read this message, then resume unfinished work unless it explicitly redirects or cancels that work. Check the outcomes of interrupted commands before retrying; do not repeat an operation solely because your turn was interrupted.

Continue work.
</paseo-system>`;
  expect(parseAgentMessage(original)).toEqual({
    id: "old-message",
    source: { kind: "agent-message", agentId: "sender" },
    text: "Continue work.",
  });
  expect(parseAgentMessage(addAgentMessageInterruptionNotice(original, []) as string)).toEqual(
    parseAgentMessage(original),
  );
});

test("schedule prompts remain visible as completed tool calls on replay", () => {
  const text = formatSystemNotificationPrompt("Heartbeat: check progress");
  expect(projectAgentMessages({ type: "user_message", messageId: "fire-1", text })).toEqual([
    expect.objectContaining({
      type: "tool_call",
      status: "completed",
      detail: { type: "plain_text", text: "Heartbeat: check progress", icon: "sparkles" },
    }),
  ]);
});

test("schedule trigger identity survives the provider assigning a message ID", () => {
  const text = formatSystemNotificationPrompt("Schedule fired (id=heartbeat, run=run-1).");
  expect(projectAgentMessages({ type: "user_message", text })).toEqual(
    projectAgentMessages({ type: "user_message", text, messageId: "provider-message" }),
  );
});
