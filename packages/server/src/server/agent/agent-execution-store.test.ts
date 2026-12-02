import { mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import type { AgentExecution } from "@getpaseo/protocol/agent-execution";
import { canExpireAgent, readLegacyQueue, recordKey } from "../agent-record-retention.js";
import { AgentExecutionStore } from "./agent-execution-store.js";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true })));
});

async function fixture() {
  const directory = await mkdtemp(path.join(tmpdir(), "paseo-executions-"));
  directories.push(directory);
  return { directory, store: new AgentExecutionStore(directory) };
}

function record(executionId: string, overrides: Partial<AgentExecution> = {}): AgentExecution {
  return {
    agentId: "worker",
    executionId,
    provider: "codex",
    turnId: null,
    clientMessageId: executionId,
    status: "starting",
    startedAt: "2026-10-12T12:00:00.000Z",
    updatedAt: "2026-10-12T12:00:00.000Z",
    ...overrides,
  };
}

test.each(["completed", "failed", "canceled"] as const)(
  "exact %s execution survives store restart and late conflicting callbacks",
  async (status) => {
    const { directory, store } = await fixture();
    await store.create(record("execution"));
    await store.update("worker", "execution", {
      status: "running",
      turnId: "provider-turn",
      providerSessionId: "provider-session",
    });
    await store.update("worker", "execution", { status });
    await store.update("worker", "execution", { status: "unknown" });
    const restarted = new AgentExecutionStore(directory);
    const result = await restarted.get("worker", {
      kind: "submission",
      clientMessageId: "execution",
    });
    expect(result).toMatchObject({
      status,
      executionId: "execution",
      turnId: "provider-turn",
      providerSessionId: "provider-session",
      finishedAt: expect.any(String),
    });
  },
);

test("restart preserves uncertain acceptance without inventing a terminal timestamp", async () => {
  const { directory, store } = await fixture();
  await store.create(record("not-acknowledged"));
  await store.create(record("accepted", { status: "running", turnId: "turn" }));
  const restarted = new AgentExecutionStore(directory);
  for (const executionId of ["not-acknowledged", "accepted"]) {
    const result = await restarted.get("worker", { kind: "execution", executionId });
    expect(result).toMatchObject({ status: "unknown", errorCode: "daemon_restarted" });
    expect(result?.finishedAt).toBeUndefined();
    await restarted.update("worker", executionId, { status: "completed" });
    expect(await restarted.get("worker", { kind: "execution", executionId })).toEqual(result);
  }
});

test("agent and execution identity isolate reused provider turn IDs", async () => {
  const { store } = await fixture();
  await store.create(record("old", { turnId: "same", providerSessionId: "old-session" }));
  await store.update("worker", "old", { status: "completed" });
  await store.create(record("new", { turnId: "same", providerSessionId: "new-session" }));
  await store.create(record("new", { agentId: "other", turnId: "same" }));
  await store.update("worker", "old", { status: "failed" });
  expect(await store.get("worker", { kind: "submission", clientMessageId: "new" })).toMatchObject({
    status: "starting",
    providerSessionId: "new-session",
  });
  expect(await store.get("other", { kind: "execution", executionId: "new" })).toMatchObject({
    agentId: "other",
    status: "starting",
  });
  expect(await store.get("missing", { kind: "execution", executionId: "new" })).toBeNull();
});

test("latest execution uses the requested agent and refuses a tied start", async () => {
  const { store } = await fixture();
  const newer = "2026-10-12T12:01:00.000Z";
  await store.create(record("first"));
  await store.create(record("second", { startedAt: newer }));
  await store.create(record("other", { agentId: "other", startedAt: newer }));
  expect(await store.get("worker", { kind: "latest" })).toMatchObject({ executionId: "second" });

  await store.create(record("third", { startedAt: newer }));
  expect(await store.get("worker", { kind: "latest" })).toBeNull();
});

test("durable records exclude prompt and error prose", async () => {
  const { directory, store } = await fixture();
  const input = { ...record("metadata"), prompt: "private task", error: "private error" };
  await store.create(input);
  const files = await readdir(directory);
  expect(files).toHaveLength(1);
  const content = await readFile(path.join(directory, files[0]!), "utf8");
  expect(content).not.toContain("private");
});

test("latest execution refuses timestamp ties rather than choosing a replay predecessor", async () => {
  const { store } = await fixture();
  await store.create(record("first", { status: "completed" }));
  expect((await store.get("worker", { kind: "latest" }))?.executionId).toBe("first");
  await store.create(record("same-time", { status: "failed" }));
  expect(await store.get("worker", { kind: "latest" })).toBeNull();
  await store.create(record("newer", { status: "unknown", startedAt: "2026-10-12T12:01:00.000Z" }));
  expect(await store.get("worker", { kind: "latest" })).toMatchObject({
    executionId: "newer",
    status: "unknown",
  });
});

test("expiry removes old cold evidence and protects unsettled pairs, keyed submissions and live agents", async () => {
  const { directory, store } = await fixture();
  const cutoff = Date.parse("2026-11-25T00:00:00Z");
  const settled = { status: "completed", finishedAt: "2026-10-12T12:00:00.000Z" } as const;
  for (const [agentId, executionId, overrides] of [
    ["gone", "expire", {}],
    ["resumable", "keep", {}],
    ["queued", "keep", {}],
    ["recent", "keep", { updatedAt: "2026-12-01T12:00:00.000Z" }],
    ["restart", "original", { status: "unknown", finishedAt: undefined }],
    ["restart", "later", {}],
    ["keyed", "submission", { clientMessageId: "queued-message" }],
    ["keyed", "old", { startedAt: "2026-10-12T11:00:00.000Z" }],
    ["keyed", "latest", { startedAt: "2026-10-12T12:01:00.000Z" }],
    ["no-outcome", "missing-finish", { finishedAt: undefined }],
    ["no-outcome", "later", {}],
  ] satisfies [string, string, Partial<AgentExecution>][]) {
    await store.create(
      record(executionId, { ...settled, agentId, clientMessageId: undefined, ...overrides }),
    );
  }

  const removed = await store.expire(cutoff, new Set(["queued"]), async (agentId, remove) => {
    if (agentId !== "resumable") await remove();
  });
  expect(removed).toBe(2);
  for (const reader of [store, new AgentExecutionStore(directory)]) {
    expect(await reader.get("gone", { kind: "execution", executionId: "expire" })).toBeNull();
    expect(await reader.get("gone", { kind: "latest" })).toBeNull();
    expect(await reader.get("resumable", { kind: "latest" })).toMatchObject({
      executionId: "keep",
    });
    expect(await reader.get("queued", { kind: "latest" })).toMatchObject({ executionId: "keep" });
    expect(await reader.get("recent", { kind: "latest" })).toMatchObject({ executionId: "keep" });
    expect(await reader.get("restart", { kind: "execution", executionId: "later" })).not.toBeNull();
    expect(
      await reader.get("no-outcome", { kind: "execution", executionId: "later" }),
    ).not.toBeNull();
    expect(
      await reader.get("keyed", { kind: "submission", clientMessageId: "queued-message" }),
    ).toMatchObject({ executionId: "submission" });
    expect(await reader.get("keyed", { kind: "execution", executionId: "old" })).toBeNull();
    expect(await reader.get("keyed", { kind: "latest" })).toMatchObject({ executionId: "latest" });
  }
});

test("legacy queue selects only old settled entries and protects unfinished recipients", async () => {
  const { directory } = await fixture();
  const past = new Date("2026-10-12T12:00:00.000Z");
  const now = new Date("2026-12-02T12:00:00.000Z");
  const cutoff = Date.parse("2026-11-25T00:00:00Z");
  for (const state of ["settled", "pending", "dispatching", "unknown", "blocked", "recent"]) {
    const file = path.join(directory, `${recordKey(state, "message")}.json`);
    await writeFile(
      file,
      JSON.stringify({
        agentId: state,
        clientMessageId: "message",
        state: state === "recent" ? "settled" : state,
      }),
    );
    const mtime = state === "recent" ? now : past;
    await utimes(file, mtime, mtime);
  }
  const result = await readLegacyQueue(directory, cutoff);
  expect(result.settled.map(({ agentId }) => agentId)).toEqual(["settled"]);
  expect(result.protectedAgents).toEqual(new Set(["pending", "dispatching", "unknown", "blocked"]));
});

test("only old cold archives without persistence or preservation labels can expire", () => {
  const old = "2026-10-12T12:00:00.000Z";
  const cutoff = Date.parse("2026-11-25T00:00:00Z");
  const cold = { archivedAt: old, updatedAt: old, lastStatus: "closed", labels: {} };
  expect(canExpireAgent(null, cutoff)).toBe(true);
  expect(canExpireAgent(cold, cutoff)).toBe(true);
  expect(canExpireAgent({ ...cold, archivedAt: null }, cutoff)).toBe(false);
  expect(canExpireAgent({ ...cold, persistence: { sessionId: "resumable" } }, cutoff)).toBe(false);
  expect(canExpireAgent({ ...cold, labels: { custom: "keep" } }, cutoff)).toBe(false);
  expect(canExpireAgent({ ...cold, lastStatus: "running" }, cutoff)).toBe(false);
});
