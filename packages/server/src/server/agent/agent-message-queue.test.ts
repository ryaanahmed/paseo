import { mkdtemp, rm, readdir, readFile, writeFile, utimes } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AgentManager } from "./agent-manager.js";
import { AgentStorage } from "./agent-storage.js";
import { AgentExecutionStore } from "./agent-execution-store.js";
import { createTestAgentClients } from "../test-utils/fake-agent-client.js";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { AgentExecution } from "@getpaseo/protocol/agent-execution";
import {
  AgentMessageQueue,
  AGENT_MESSAGE_DISPATCH_TIMEOUT_MS,
  AGENT_MESSAGE_RETENTION_MS,
  type AgentMessageQueuePorts,
  type QueuedAgentMessage,
} from "./agent-message-queue.js";

let directory: string;
let state: "idle" | "busy" | "unavailable";
let dispatched: string[];
let executions: Map<string, AgentExecution>;
let ports: AgentMessageQueuePorts;
let queue: AgentMessageQueue;

function execution(id: string, status: AgentExecution["status"]): AgentExecution {
  return {
    agentId: "recipient",
    executionId: `execution-${id}`,
    provider: "test",
    turnId: `turn-${id}`,
    clientMessageId: id,
    status,
    startedAt: "2026-10-15T00:00:00Z",
    updatedAt: "2026-10-15T00:00:00Z",
  };
}

function enqueue(id: string, prompt = id) {
  return queue.enqueue({
    agentId: "recipient",
    prompt,
    options: { clientMessageId: id },
    metadata: { notifyOnFinish: { callerAgentId: "sender" } },
  });
}

beforeEach(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), "agent-message-queue-"));
  state = "idle";
  dispatched = [];
  executions = new Map();
  ports = {
    recipient: async () => state,
    execution: async (_agentId, id) => executions.get(id) ?? null,
    dispatch: async (record) => {
      dispatched.push(record.clientMessageId);
      executions.set(record.clientMessageId, execution(record.clientMessageId, "running"));
      state = "busy";
      return "started";
    },
  };
  queue = new AgentMessageQueue(directory, ports);
});

afterEach(async () => {
  queue.stop();
  await queue.flush();
  vi.useRealTimers();
  await rm(directory, { recursive: true, force: true });
});

test("busy recipients keep FIFO messages durable until each preceding execution settles", async () => {
  state = "busy";
  await enqueue("first");
  await enqueue("second");
  await queue.reconcile();
  expect(dispatched).toEqual([]);
  expect((await queue.get("recipient", "first"))?.state).toBe("pending");
  state = "idle";
  await queue.reconcile();
  expect(dispatched).toEqual(["first"]);
  // An idle snapshot alone does not settle the first execution.
  state = "idle";
  await queue.reconcile();
  expect(dispatched).toEqual(["first"]);
  executions.set("first", execution("first", "completed"));
  await queue.reconcile();
  expect(dispatched).toEqual(["first", "second"]);
});

test("pending messages and notification metadata survive restart in original order", async () => {
  state = "busy";
  await enqueue("one");
  await enqueue("two");
  queue.stop();
  queue = new AgentMessageQueue(directory, ports);
  state = "idle";
  await queue.reconcile();
  expect(dispatched).toEqual(["one"]);
  expect((await queue.get("recipient", "one"))?.metadata).toEqual({
    notifyOnFinish: { callerAgentId: "sender" },
  });
});

test("stable message ids deduplicate and changed content is rejected", async () => {
  await Promise.all([enqueue("one"), enqueue("one")]);
  await expect(enqueue("one", "different")).rejects.toThrow("agent_message_conflict");
  await queue.reconcile();
  await enqueue("one");
  await queue.reconcile();
  expect(dispatched).toEqual(["one"]);
});

test("a busy admission race returns the message to pending without disturbing the active run", async () => {
  ports.dispatch = async () => "busy";
  await enqueue("one");
  await queue.reconcile();
  expect((await queue.get("recipient", "one"))?.state).toBe("pending");
  expect(dispatched).toEqual([]);
});

test("archived recipients block existing messages and reject new messages", async () => {
  await enqueue("one");
  state = "unavailable";
  await expect(enqueue("two")).rejects.toThrow("agent_archived");
  await queue.reconcile();
  expect((await queue.get("recipient", "one"))?.state).toBe("blocked");
  state = "idle";
  await queue.reconcile();
  expect(dispatched).toEqual([]);
});

test.each([null, "unknown"] as const)(
  "restart does not replay uncertain admission with %s receipt",
  async (status) => {
    ports.dispatch = async (record) => {
      dispatched.push(record.clientMessageId);
      return "started";
    };
    await enqueue("one");
    await enqueue("two");
    await queue.reconcile();
    if (status) executions.set("one", execution("one", status));
    queue.stop();
    queue = new AgentMessageQueue(directory, ports);
    await queue.reconcile();
    expect((await queue.get("recipient", "one"))?.state).toBe("unknown");
    expect((await queue.get("recipient", "two"))?.state).toBe("pending");
    expect(dispatched).toEqual(["one"]);
  },
);

test("restart advances only after exact terminal evidence for the dispatched item", async () => {
  await enqueue("one");
  await enqueue("two");
  await queue.reconcile();
  executions.set("one", execution("one", "completed"));
  queue.stop();
  queue = new AgentMessageQueue(directory, ports);
  state = "idle";
  await queue.reconcile();
  expect(dispatched).toEqual(["one", "two"]);
});

test("unknown admission blocks later messages and emits actionable state", async () => {
  const changes: QueuedAgentMessage[] = [];
  ports.onState = (record) => changes.push(record);
  ports.dispatch = async () => {
    throw new Error("acknowledgement lost");
  };
  await enqueue("one");
  await enqueue("two");
  await queue.reconcile();
  await queue.reconcile();
  expect((await queue.get("recipient", "one"))?.state).toBe("unknown");
  expect((await queue.get("recipient", "two"))?.state).toBe("pending");
  expect(changes.at(-1)).toMatchObject({
    agentId: "recipient",
    clientMessageId: "one",
    state: "unknown",
  });
});

test("a busy recipient does not block a different recipient", async () => {
  ports.recipient = async (agentId) => (agentId === "recipient" ? "busy" : "idle");
  await enqueue("one");
  await queue.enqueue({
    agentId: "other",
    prompt: "other",
    options: { clientMessageId: "other-message" },
  });
  await queue.reconcile();
  expect(dispatched).toEqual(["other-message"]);
});

test("an existing exact execution cannot be submitted again by a new queue record", async () => {
  executions.set("one", execution("one", "completed"));
  await enqueue("one");
  await queue.reconcile();
  expect(dispatched).toEqual([]);
  expect((await queue.get("recipient", "one"))?.state).toBe("settled");
});

test("reconciliation requested during dispatch runs again without waiting for the timer", async () => {
  let release!: () => void;
  const admission = new Promise<void>((resolve) => {
    release = resolve;
  });
  ports.dispatch = async (record) => {
    dispatched.push(record.clientMessageId);
    if (record.clientMessageId === "one") await admission;
    executions.set(record.clientMessageId, execution(record.clientMessageId, "completed"));
    return "started";
  };
  await enqueue("one");
  const draining = queue.reconcile();
  await expect.poll(() => dispatched.length).toBe(1);
  await enqueue("two");
  const rerun = queue.reconcile();
  release();
  await Promise.all([draining, rerun]);
  expect(dispatched).toEqual(["one", "two"]);
});

test("late conclusive receipt settles uncertain admission without replay and releases FIFO", async () => {
  ports.dispatch = async () => {
    throw new Error("acknowledgement lost");
  };
  await enqueue("one");
  await enqueue("two");
  await queue.reconcile();
  expect((await queue.get("recipient", "one"))?.state).toBe("unknown");
  executions.set("one", execution("one", "completed"));
  ports.dispatch = async (record) => {
    dispatched.push(record.clientMessageId);
    return "started";
  };
  await queue.reconcile();
  expect((await queue.get("recipient", "one"))?.state).toBe("settled");
  expect(dispatched).toEqual(["two"]);
});

test("deduplication ignores object property order and undefined after restart", async () => {
  const first = {
    agentId: "recipient",
    prompt: "body",
    options: {
      clientMessageId: "one",
      outputSchema: { type: "object", required: ["result"] },
      maxThinkingTokens: undefined,
    },
  };
  await queue.enqueue(first);
  queue.stop();
  queue = new AgentMessageQueue(directory, ports);
  await expect(
    queue.enqueue({
      ...first,
      options: { outputSchema: { required: ["result"], type: "object" }, clientMessageId: "one" },
    }),
  ).resolves.toBeUndefined();
  await queue.reconcile();
  expect(dispatched).toEqual(["one"]);
});

test("runtime retirement permits unsubmitted native packets but refuses uncertain admission", async () => {
  expect(queue.hasUncertainAdmission("recipient")).toBe(false);
  state = "busy";
  await enqueue("pending");
  expect(queue.hasUncertainAdmission("recipient")).toBe(false);
  expect(queue.hasUncertainAdmission("unrelated")).toBe(false);
  state = "idle";
  await queue.reconcile();
  expect(queue.hasUncertainAdmission("recipient")).toBe(true);
  executions.set("pending", execution("pending", "completed"));
  await queue.reconcile();
  expect(queue.hasUncertainAdmission("recipient")).toBe(false);
});

test("a hung dispatch does not prevent later reconciliation for another recipient", async () => {
  let release!: () => void;
  const hung = new Promise<void>((resolve) => {
    release = resolve;
  });
  ports.dispatch = async (record) => {
    dispatched.push(record.clientMessageId);
    if (record.agentId === "recipient") await hung;
    return "started";
  };
  await enqueue("hung");
  const first = queue.reconcile();
  await expect.poll(() => dispatched).toEqual(["hung"]);
  await queue.enqueue({
    agentId: "other",
    prompt: "next",
    options: { clientMessageId: "next" },
  });
  const second = queue.reconcile();
  try {
    await expect.poll(() => dispatched).toEqual(["hung", "next"]);
  } finally {
    release();
    await Promise.all([first, second]);
  }
});

test.each(["started", "busy", "reject"] as const)(
  "timed-out dispatch is terminal across restart and late %s cannot replay it",
  async (lateResult) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let started!: () => void;
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    let release!: () => void;
    const hung = new Promise<void>((resolve) => {
      release = resolve;
    });
    let signal!: AbortSignal;
    ports.dispatch = async (record, dispatchSignal) => {
      dispatched.push(record.clientMessageId);
      if (record.clientMessageId === "hung") {
        signal = dispatchSignal;
        started();
        await hung;
        if (lateResult === "reject") throw new Error("late failure");
        return lateResult;
      }
      return "started";
    };
    await enqueue("hung");
    await enqueue("next");
    const draining = queue.reconcile();
    await entered;
    await vi.advanceTimersByTimeAsync(AGENT_MESSAGE_DISPATCH_TIMEOUT_MS);
    await draining;
    expect(signal.aborted).toBe(true);
    expect(dispatched).toEqual(["hung", "next"]);
    expect(await queue.get("recipient", "hung")).toMatchObject({
      state: "settled",
      errorCode: "dispatch_timeout",
    });
    release();
    await queue.reconcile();
    queue.stop();
    queue = new AgentMessageQueue(directory, ports);
    await enqueue("hung");
    await queue.reconcile();
    expect(await queue.get("recipient", "hung")).toMatchObject({
      state: "settled",
      errorCode: "dispatch_timeout",
    });
    expect(dispatched).toEqual(["hung", "next"]);
  },
);

test("retention prunes old terminal records but preserves pending and uncertain legacy records", async () => {
  for (const id of ["delivered", "failed", "blocked", "pending", "unknown", "recent"]) {
    await enqueue(id);
  }
  queue.stop();
  const old = Date.now() - AGENT_MESSAGE_RETENTION_MS - 1000;
  for (const name of await readdir(directory)) {
    const file = path.join(directory, name);
    const record = JSON.parse(await readFile(file, "utf8"));
    const id = record.clientMessageId;
    if (id === "delivered" || id === "failed" || id === "recent") record.state = "settled";
    if (id === "failed") record.errorCode = "dispatch_timeout";
    if (id === "blocked") record.state = "blocked";
    if (id === "unknown") record.state = "unknown";
    await writeFile(file, JSON.stringify(record));
    const written = new Date(id === "recent" ? Date.now() : old);
    await utimes(file, written, written);
  }
  queue = new AgentMessageQueue(directory, ports);
  state = "busy";
  await queue.reconcile();
  expect(await queue.get("recipient", "delivered")).toBeNull();
  expect(await queue.get("recipient", "failed")).toBeNull();
  expect(await queue.get("recipient", "blocked")).toBeNull();
  expect(await queue.get("recipient", "pending")).toMatchObject({ state: "pending" });
  expect(await queue.get("recipient", "unknown")).toMatchObject({ state: "unknown" });
  expect(await queue.get("recipient", "recent")).toMatchObject({ state: "settled" });
  expect(await readdir(directory)).toHaveLength(3);
  // The old pending record still delivers normally after pruning and another restart.
  queue.stop();
  queue = new AgentMessageQueue(directory, ports);
  state = "idle";
  await queue.reconcile();
  expect(dispatched).toEqual(["pending"]);
});

test("newly settled records retain their settlement time across restart", async () => {
  await enqueue("one");
  executions.set("one", execution("one", "completed"));
  await queue.reconcile();
  const settled = await queue.get("recipient", "one");
  expect(settled?.settledAt).toEqual(expect.any(Number));
  queue.stop();
  queue = new AgentMessageQueue(directory, ports);
  await queue.reconcile();
  expect((await queue.get("recipient", "one"))?.settledAt).toBe(settled?.settledAt);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(settled!.settledAt! + AGENT_MESSAGE_RETENTION_MS);
  await queue.reconcile();
  expect(await readdir(directory)).toHaveLength(1);
  vi.setSystemTime(settled!.settledAt! + AGENT_MESSAGE_RETENTION_MS + 1);
  await queue.reconcile();
  expect(await queue.get("recipient", "one")).toBeNull();
  expect(await readdir(directory)).toEqual([]);
});

test("a cold resume returning after timeout cannot admit the expired prompt", async () => {
  const logger = createTestLogger();
  const storage = new AgentStorage(path.join(directory, "agents"), logger);
  const executionStore = new AgentExecutionStore(path.join(directory, "executions"));
  let entered!: () => void;
  const resuming = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const manager = new AgentManager({
    logger,
    registry: storage,
    executionStore,
    messageQueueDirectory: path.join(directory, "queue"),
    clients: createTestAgentClients({
      beforeResumeSession: async () => {
        entered();
        await held;
      },
    }),
  });
  const stream = vi.spyOn(manager, "streamAgent");
  try {
    const agent = await manager.createAgent(
      { provider: "codex", cwd: directory },
      "00000000-0000-4000-8000-000000000901",
      { workspaceId: "queue-workspace" },
    );
    await manager.closeAgent(agent.id);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await manager.enqueueAgentMessage(agent.id, "expired", { clientMessageId: "expired" });
    await resuming;
    await vi.advanceTimersByTimeAsync(AGENT_MESSAGE_DISPATCH_TIMEOUT_MS);
    vi.useRealTimers();
    const queueDirectory = path.join(directory, "queue");
    await expect
      .poll(async () => {
        const [name] = await readdir(queueDirectory);
        return JSON.parse(await readFile(path.join(queueDirectory, name!), "utf8")).errorCode;
      })
      .toBe("dispatch_timeout");
    release();
    await expect.poll(() => manager.getAgent(agent.id)?.lifecycle).toBe("idle");
    await manager.flush();
    expect(stream).not.toHaveBeenCalled();
    await manager.enqueueAgentMessage(agent.id, "next", { clientMessageId: "next" });
    await expect.poll(() => stream.mock.calls.length).toBe(1);
    expect(stream).toHaveBeenCalledWith(agent.id, "next", { clientMessageId: "next" });
    manager.prepareForShutdown();
    await manager.closeAgent(agent.id);
  } finally {
    release();
    vi.useRealTimers();
    manager.prepareForShutdown();
    await manager.flushForShutdown();
    await storage.flush();
    vi.restoreAllMocks();
  }
});

test("a rejected dispatch does not delay another recipient's later message", async () => {
  ports.dispatch = async (record) => {
    if (record.agentId === "recipient") throw new Error("provider failed");
    dispatched.push(record.clientMessageId);
    return "started";
  };
  await enqueue("failed");
  await queue.reconcile();
  await queue.enqueue({ agentId: "other", prompt: "next", options: { clientMessageId: "next" } });
  await queue.reconcile();
  expect(dispatched).toEqual(["next"]);
  expect((await queue.get("recipient", "failed"))?.state).toBe("unknown");
});
