import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { prepareProviderLaunch, type ProviderAdmissionPorts } from "./provider-admission.js";
import { ProviderAdmissionJournal } from "./provider-admission-journal.js";
import {
  fixtureBinding,
  fixtureRegistration,
  scriptedRoute,
  noRetryPolicy,
} from "./provider-admission-journal.fixture.js";

import { createTestLogger } from "../../test-utils/test-logger.js";
import { AgentManager } from "./agent-manager.js";
import { ensureAgentLoaded } from "./agent-loading.js";
import { startAgentRun } from "./agent-prompt.js";
import { AgentStorage } from "./agent-storage.js";
import type {
  AgentClient,
  AgentLaunchContext,
  AgentPersistenceHandle,
  AgentResumeSessionOptions,
  AgentSession,
  AgentSessionConfig,
} from "./agent-sdk-types.js";
import { createTestAgentClients } from "../test-utils/fake-agent-client.js";

// Keep disposable loader tests independent of the host service admission settings.
beforeEach(() => vi.stubEnv("PASEO_PROVIDER_ADMISSION", "disabled"));
afterEach(() => vi.unstubAllEnvs());

test("a failed metadata withdrawal survives loader eviction and fences another admission ID", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "agent-loading-admission-"));
  const logger = createTestLogger();
  const storage = new AgentStorage(path.join(root, "agents"), logger);
  const agentId = "00000000-0000-4000-8000-000000000411";
  let allocated = 0;
  const reserves: string[] = [];
  const releases: string[] = [];
  const release = async (id: string): Promise<"released"> => {
    releases.push(id);
    throw new Error("scripted withdrawal unavailable");
  };
  const journal = await ProviderAdmissionJournal.open({
    directory: path.join(root, "journal"),
    binding: fixtureBinding,
    create: true,
    cleanupPolicy: noRetryPolicy,
    resolveRoute: scriptedRoute(),
    release: (record) => release(record.requestId),
  });
  const ports: ProviderAdmissionPorts = {
    registration: () => fixtureRegistration,
    newRuntimeId: () => `metadata-request-${++allocated}`,
    newWorkerIntentId: () => {
      throw new Error("Stored metadata must not request a worker permit");
    },
    reserve: async (_config, id) => {
      reserves.push(id);
      return JSON.stringify({
        status: "blocked",
        id,
        retryable: true,
        reasonCode: "TELEMETRY_MISSING",
        reason: "scripted missing sample",
      });
    },
    permit: async () => {
      throw new Error("Unexpected worker permit");
    },
    cancel: (_config, id) => release(id),
    spawn: () => {
      throw new Error("Metadata fixture must never spawn a provider");
    },
  };
  const client = createTestAgentClients().codex;
  client.resumeSession = async () => {
    await prepareProviderLaunch(
      { helper: fixtureBinding.helper, bytes: fixtureBinding.bytes },
      ports,
      journal,
    );
    throw new Error("Missing telemetry must prevent a grant");
  };
  const manager = new AgentManager({
    clients: { codex: client },
    registry: storage,
    logger,
    providerAdmissionWaitPolicy: {
      timeoutMs: 0,
      retryIntervalMs: 5_000,
      now: () => 0,
      sleep: async () => undefined,
    },
  });
  try {
    await storage.upsert({
      id: agentId,
      provider: "codex",
      cwd: root,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      labels: {},
      lastStatus: "closed",
      config: {},
      persistence: { provider: "codex", sessionId: "scripted-metadata-session" },
    });
    vi.stubEnv("PASEO_PROVIDER_ADMISSION", "required");
    vi.stubEnv("PASEO_PROVIDER_ADMISSION_HELPER", fixtureBinding.helper);
    vi.stubEnv("PASEO_PROVIDER_ADMISSION_BYTES", String(fixtureBinding.bytes));
    const load = () =>
      ensureAgentLoaded(agentId, { agentManager: manager, agentStorage: storage, logger });
    await expect(load()).rejects.toThrow("reconciliation");
    await expect(load()).rejects.toThrow("unsettled");
    expect(allocated).toBe(1);
    expect(reserves).toEqual(["metadata-request-1"]);
    expect(releases).toEqual(["metadata-request-1", "metadata-request-1"]);
    expect(journal.status().unresolved).toEqual([
      expect.objectContaining({
        requestId: "metadata-request-1",
        owner: { kind: "agent", id: agentId },
        state: "withdrawing",
      }),
    ]);
    expect(manager.getAgent(agentId)).toBeNull();
  } finally {
    vi.unstubAllEnvs();
    await manager.flush();
    await storage.flush();
    await rm(root, { recursive: true, force: true });
  }
});

test("loads archived records for history and active records with the interactive default", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "agent-loading-purpose-"));
  const logger = createTestLogger();
  const storage = new AgentStorage(path.join(root, "agents"), logger);
  const baseClient = createTestAgentClients().codex;
  if (!baseClient) {
    throw new Error("expected Codex test client");
  }

  const resumeOptions: Array<AgentResumeSessionOptions | undefined> = [];
  const client: AgentClient = {
    provider: baseClient.provider,
    capabilities: baseClient.capabilities,
    createSession: async (
      config: AgentSessionConfig,
      launchContext?: AgentLaunchContext,
    ): Promise<AgentSession> => await baseClient.createSession(config, launchContext),
    resumeSession: async (
      handle: AgentPersistenceHandle,
      overrides?: Partial<AgentSessionConfig>,
      launchContext?: AgentLaunchContext,
      options?: AgentResumeSessionOptions,
    ): Promise<AgentSession> => {
      resumeOptions.push(options);
      return await baseClient.resumeSession(handle, overrides, launchContext);
    },
    fetchCatalog: async (options) => await baseClient.fetchCatalog(options),
    isAvailable: async () => await baseClient.isAvailable(),
  };
  const manager = new AgentManager({
    clients: { codex: client },
    registry: storage,
    logger,
  });

  const archivedId = "00000000-0000-4000-8000-000000000301";
  const activeId = "00000000-0000-4000-8000-000000000302";

  try {
    const archived = await manager.createAgent({ provider: "codex", cwd: root }, archivedId, {
      workspaceId: "workspace-archived",
    });
    await manager.archiveAgent(archived.id);

    const active = await manager.createAgent({ provider: "codex", cwd: root }, activeId, {
      workspaceId: "workspace-active",
    });
    await manager.closeAgent(active.id);

    await ensureAgentLoaded(archived.id, { agentManager: manager, agentStorage: storage, logger });
    await ensureAgentLoaded(active.id, { agentManager: manager, agentStorage: storage, logger });

    expect(resumeOptions).toEqual([{ purpose: "history" }, { purpose: "interactive" }]);
  } finally {
    await Promise.all([
      manager.closeAgent(archivedId).catch(() => undefined),
      manager.closeAgent(activeId).catch(() => undefined),
    ]);
    await manager.flush().catch(() => undefined);
    await storage.flush().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test("resuming a stored agent keeps its unread flag and its last-activity time", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "agent-loading-resume-"));
  const logger = createTestLogger();
  const storage = new AgentStorage(path.join(root, "agents"), logger);
  const manager = new AgentManager({
    clients: createTestAgentClients(),
    registry: storage,
    logger,
  });

  const agentId = "00000000-0000-4000-8000-000000000401";
  const lastActive = "2026-01-02T03:04:05.000Z";
  const markedUnread = "2026-01-09T03:04:05.000Z";

  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: root }, agentId, {
      workspaceId: "workspace-a",
    });
    await manager.closeAgent(agent.id);
    await manager.flush();
    await storage.flush();

    const stored = await storage.get(agentId);
    if (!stored) {
      throw new Error("expected a stored agent");
    }
    // The agent finished days ago, and was marked unread later without being opened, which
    // moves `updatedAt` on its own. Clients already hold that newer time, and
    // `acceptAgentDirectoryUpdate` drops anything older, so the resumed agent must not come
    // back carrying only `lastActivityAt`.
    await storage.upsert({
      ...stored,
      updatedAt: markedUnread,
      lastActivityAt: lastActive,
      requiresAttention: true,
      attentionReason: "finished",
      attentionTimestamp: lastActive,
    });

    await ensureAgentLoaded(agentId, { agentManager: manager, agentStorage: storage, logger });
    await manager.flush();
    await storage.flush();

    // Loading the runtime is neither the agent working nor the user reading the chat.
    // Forging either rewrites the workspace's "last used" and drops it out of Ready to review.
    const resumed = await storage.get(agentId);
    expect(resumed?.requiresAttention).toBe(true);
    expect(resumed?.attentionReason).toBe("finished");
    expect(resumed?.updatedAt).toBe(markedUnread);
    expect(resumed?.lastActivityAt).toBe(markedUnread);
    expect(manager.getAgent(agentId)?.attention.requiresAttention).toBe(true);
    expect(manager.getAgent(agentId)?.updatedAt.toISOString()).toBe(markedUnread);
  } finally {
    await manager.closeAgent(agentId).catch(() => undefined);
    await manager.flush().catch(() => undefined);
    await storage.flush().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test("loads an archived agent's history after its working directory is removed", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "agent-loading-missing-cwd-"));
  const worktree = path.join(root, "managed-worktree");
  await mkdir(worktree, { recursive: true });
  const logger = createTestLogger();
  const storage = new AgentStorage(path.join(root, "agents"), logger);
  const manager = new AgentManager({
    clients: createTestAgentClients(),
    registry: storage,
    logger,
  });

  const agentId = "00000000-0000-4000-8000-000000000501";

  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: worktree }, agentId, {
      workspaceId: "workspace-worktree",
    });
    await startAgentRun(manager, agent.id, "what did you change", logger, {});
    // Dispatching a run does not finish it: the provider appends the reply to its
    // history afterwards, and the turn is finalized only once that append lands.
    // Archive after the turn is finalized so the transcript this test reads back is
    // already on disk when the worktree goes away.
    await vi.waitFor(() => expect(manager.getAgent(agent.id)?.lifecycle).toBe("idle"));
    await manager.archiveAgent(agent.id);
    await manager.closeAgent(agent.id);
    await manager.flush();
    await storage.flush();

    // Archiving the workspace removes the worktree it owned. The agent's history is
    // persisted and reading it must not depend on that directory still being there.
    await rm(worktree, { recursive: true, force: true });

    const loaded = await ensureAgentLoaded(agentId, {
      agentManager: manager,
      agentStorage: storage,
      logger,
    });

    expect(loaded.id).toBe(agentId);
    // The transcript is replayed from the provider's persisted history, so the reply the
    // agent gave before the worktree went away is still readable.
    const replies = manager
      .getTimeline(agentId)
      .filter((item) => item.type === "assistant_message");
    expect(replies.length).toBeGreaterThan(0);
    expect(replies.every((item) => item.type === "assistant_message" && item.text.length > 0)).toBe(
      true,
    );
  } finally {
    await manager.closeAgent(agentId).catch(() => undefined);
    await manager.flush().catch(() => undefined);
    await storage.flush().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});
