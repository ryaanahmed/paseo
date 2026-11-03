import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { AgentExecutionStore } from "./agent-execution-store.js";
import { ensureUnarchivedAgentLoaded } from "./agent-loading.js";
import { AgentManager } from "./agent-manager.js";
import type {
  AgentClient,
  AgentPersistenceHandle,
  AgentRunResult,
  AgentSession,
  AgentSessionConfig,
  AgentStreamEvent,
} from "./agent-sdk-types.js";
import { AgentStorage } from "./agent-storage.js";
import { resolveProviderAdmissionRoute } from "./provider-admission-route.js";
import { fixtureRegistration } from "./provider-admission-journal.fixture.js";
import { providerAdmissionOwner } from "./provider-admission-owner.js";
import {
  execProviderCommand,
  initializeProviderAdmissionJournal,
  reconcileProviderAdmissions,
  stopProviderAdmissions,
  finalizeProviderAdmissions,
  prepareProviderLaunch,
  ProviderAdmissionBlocked,
  withProviderAdmissionWait,
  type ProviderAdmissionWaitPolicy,
  type ProviderLaunch,
} from "./provider-admission.js";

const logger = createTestLogger();
const CAPABILITIES = {
  supportsStreaming: false,
  supportsSessionPersistence: true,
  supportsDynamicModes: false,
  supportsMcpServers: false,
  supportsReasoningStream: false,
  supportsToolInvocations: false,
} as const;

// A real helper executable driven by reply files. Each reserve or permit call
// consumes the next scripted line; the last line repeats. Refusals exit 2 with a
// classified JSON reply, as the helper contract requires.
const HELPER_SOURCE = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const dir = __dirname;
const args = process.argv.slice(2);
const op = args[1];
const id = args[args.indexOf("--id") + 1];
fs.appendFileSync(path.join(dir, "calls.log"), op + " " + id + "\\n");
if (op === "release") {
  process.stdout.write(JSON.stringify({ id, status: "released" }));
  process.exit(0);
}
const file = path.join(dir, op + ".replies");
const lines = fs.readFileSync(file, "utf8").split("\\n").filter(Boolean);
if (lines.length > 1) fs.writeFileSync(file, lines.slice(1).join("\\n") + "\\n");
const [status, code] = lines[0].split(":");
const bytes = args.includes("--bytes") ? Number(args[args.indexOf("--bytes") + 1]) : undefined;
const reply =
  status === "granted"
    ? { status: "acquired", id, reasonCode: "GRANTED", retryable: false, reason: "granted", bytes }
    : status === "held"
      ? { status: "blocked", id, reasonCode: code, retryable: true, reason: "Windows build is using host memory" }
      : { status: "error", id, reasonCode: code, retryable: false, reason: "launch denied by host policy" };
process.stdout.write(JSON.stringify(reply));
process.exit(status === "refused" ? 2 : 0);
`;

// Provider sessions take one admitted launch ticket when their runtime starts.
// Eager sessions start it on create/resume; lazy ones on prepareRuntime or a turn.
class LaunchingSession implements AgentSession {
  readonly provider = "codex" as const;
  readonly capabilities = CAPABILITIES;
  readonly id = randomUUID();
  ticket: ProviderLaunch | null = null;
  private subscribers = new Set<(event: AgentStreamEvent) => void>();
  private turns = 0;

  constructor(private readonly launches: ProviderLaunch[]) {}

  async prepareRuntime(): Promise<void> {
    if (this.ticket) return;
    const ticket = await prepareProviderLaunch();
    this.ticket = ticket;
    this.launches.push(ticket);
  }

  async run(): Promise<AgentRunResult> {
    return { sessionId: this.id, finalText: "", timeline: [] };
  }

  async startTurn(): Promise<{ turnId: string }> {
    await this.prepareRuntime();
    const turnId = `turn-${++this.turns}`;
    setTimeout(() => {
      this.push({ type: "turn_started", provider: this.provider, turnId });
      this.push({ type: "turn_completed", provider: this.provider, turnId });
    }, 0);
    return { turnId };
  }

  subscribe(callback: (event: AgentStreamEvent) => void): () => void {
    this.subscribers.add(callback);
    return () => this.subscribers.delete(callback);
  }

  private push(event: AgentStreamEvent): void {
    for (const callback of this.subscribers) callback(event);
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
  async close(): Promise<void> {
    await this.ticket?.cancelUnused();
  }
}

class LaunchingClient implements AgentClient {
  readonly provider = "codex" as const;
  readonly capabilities = CAPABILITIES;
  readonly launches: ProviderLaunch[] = [];
  readonly sessions: LaunchingSession[] = [];
  eager = false;

  async isAvailable(): Promise<boolean> {
    return true;
  }

  async fetchCatalog() {
    return { models: [], modes: [] };
  }

  async createSession(_config: AgentSessionConfig): Promise<AgentSession> {
    return this.open();
  }

  async resumeSession(
    _handle: AgentPersistenceHandle,
    _config?: Partial<AgentSessionConfig>,
  ): Promise<AgentSession> {
    return this.open();
  }

  private async open(): Promise<AgentSession> {
    const session = new LaunchingSession(this.launches);
    if (this.eager) await session.prepareRuntime();
    this.sessions.push(session);
    return session;
  }
}

// Manual admission clock. Each sleep advances time by its interval. A parked
// sleep waits until the test wakes it or the wait is aborted.
function admissionClock() {
  let now = 0;
  let parked = false;
  const sleeps: number[] = [];
  let wake: (() => void) | null = null;
  let sleeping: (() => void) | null = null;
  const policy: ProviderAdmissionWaitPolicy = {
    retryIntervalMs: 5_000,
    timeoutMs: 60_000,
    now: () => now,
    sleep: (ms, signal) =>
      new Promise<void>((resolve, reject) => {
        sleeps.push(ms);
        const advance = () => {
          now += ms;
          resolve();
        };
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        if (parked) {
          wake = advance;
          sleeping?.();
        } else setImmediate(advance);
      }),
  };
  return {
    policy,
    sleeps,
    park() {
      parked = true;
      return new Promise<void>((resolve) => {
        sleeping = resolve;
      });
    },
    resume() {
      parked = false;
      wake?.();
    },
  };
}

let directory: string;
let helperDirectory: string;

function script(op: "reserve" | "permit-worker", replies: string[]): void {
  writeFileSync(join(helperDirectory, `${op}.replies`), `${replies.join("\n")}\n`);
}

function helperCalls(): string[] {
  try {
    return readFileSync(join(helperDirectory, "calls.log"), "utf8").split("\n").filter(Boolean);
  } catch {
    return [];
  }
}

function fixture(policy: ProviderAdmissionWaitPolicy) {
  const registry = new AgentStorage(join(directory, "agents"), logger);
  const executionStore = new AgentExecutionStore(join(directory, "executions"));
  const client = new LaunchingClient();
  const manager = new AgentManager({
    clients: { codex: client },
    registry,
    executionStore,
    messageQueueDirectory: join(directory, "queue"),
    providerAdmissionWaitPolicy: policy,
    logger,
  });
  return { manager, registry, client };
}

async function notices(manager: AgentManager, agentId: string) {
  const rows = await manager.getTimelineRows(agentId);
  return rows.flatMap((row) =>
    row.item.type === "notification" ? [{ level: row.item.level, message: row.item.message }] : [],
  );
}

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), "paseo-admission-wait-"));
  execFileSync("git", ["init", "-q", directory]);
  helperDirectory = join(directory, "build");
  mkdirSync(helperDirectory);
  const helper = join(helperDirectory, "worker");
  writeFileSync(helper, HELPER_SOURCE);
  chmodSync(helper, 0o755);
  script("permit-worker", ["granted"]);
  script("reserve", ["granted"]);
  vi.stubEnv("PASEO_PROVIDER_ADMISSION", "required");
  vi.stubEnv("PASEO_PROVIDER_ADMISSION_HELPER", helper);
  vi.stubEnv("PASEO_PROVIDER_ADMISSION_BYTES", "1024");
  const executionRoot = join(directory, "runtime", "agent-executions");
  vi.stubEnv("PASEO_PROVIDER_ADMISSION_REGISTRATION", join(directory, "owner.json"));
  vi.stubEnv("PASEO_PROVIDER_ADMISSION_EPOCH", fixtureRegistration.consumerEpoch);
  vi.stubEnv("PASEO_PROVIDER_ADMISSION_MANIFEST", fixtureRegistration.coverageManifestDigest);
  const route = await resolveProviderAdmissionRoute(helper);
  vi.spyOn(providerAdmissionOwner, "isReady").mockReturnValue(true);
  vi.spyOn(providerAdmissionOwner, "getRegistration").mockReturnValue({
    ...fixtureRegistration,
    executionRoot,
    linuxBootId: route.linuxBootId,
    owner: { ...fixtureRegistration.owner, executablePath: helper, sha256: route.helperSha256 },
  });
  await initializeProviderAdmissionJournal({ paseoHome: directory, executionRoot });
});

afterEach(async () => {
  await stopProviderAdmissions();
  await reconcileProviderAdmissions();
  await finalizeProviderAdmissions();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

test("a held cold launch waits on one runtime identity and starts once", async () => {
  const clock = admissionClock();
  const f = fixture(clock.policy);
  f.client.eager = true;
  script("reserve", ["held:ADMISSION_FIFO", "held:MEMORY_CAPACITY", "granted"]);
  const agent = await f.manager.createAgent({ provider: "codex", cwd: directory }, undefined, {
    workspaceId: undefined,
  });
  expect(f.client.sessions).toHaveLength(1);
  expect(f.client.launches).toHaveLength(1);
  const runtimeId = f.client.launches[0]!.runtimeId;
  expect(helperCalls()).toEqual([
    expect.stringMatching(/^permit-worker paseo-worker-/),
    `reserve ${runtimeId}`,
    `reserve ${runtimeId}`,
    `reserve ${runtimeId}`,
  ]);
  expect(clock.sleeps).toEqual([5_000, 5_000]);
  // The agent was not resident while it waited; its notices land once it registers.
  expect(await notices(f.manager, agent.id)).toEqual([
    { level: "warning", message: expect.stringContaining("(ADMISSION_FIFO)") },
    { level: "warning", message: expect.stringContaining("(MEMORY_CAPACITY)") },
    { level: "info", message: "Host admission granted after waiting 10s (MEMORY_CAPACITY)." },
  ]);
  await f.manager.closeAgent(agent.id);
});

test("a held turn on a resident agent shows its wait and recovery on the timeline", async () => {
  const clock = admissionClock();
  const f = fixture(clock.policy);
  const agent = await f.manager.createAgent({ provider: "codex", cwd: directory }, undefined, {
    workspaceId: undefined,
  });
  script("reserve", ["held:BL_PRIORITY", "granted"]);
  const result = await f.manager.runAgent(agent.id, "hello");
  expect(result.canceled).toBe(false);
  expect(f.client.launches).toHaveLength(1);
  expect(await notices(f.manager, agent.id)).toEqual([
    {
      level: "warning",
      message: expect.stringMatching(
        /^Waiting for host admission to launch the provider \(BL_PRIORITY\): Windows build is using host memory\. Retrying every 5s for up to 1m;/,
      ),
    },
    { level: "info", message: "Host admission granted after waiting 5s (BL_PRIORITY)." },
  ]);
  await f.manager.closeAgent(agent.id);
});

test("archiving during a held resume cancels the wait and never launches", async () => {
  const clock = admissionClock();
  const f = fixture(clock.policy);
  const agent = await f.manager.createAgent({ provider: "codex", cwd: directory }, undefined, {
    workspaceId: undefined,
  });
  await f.manager.closeAgent(agent.id);
  f.client.eager = true;
  script("reserve", ["held:MEMORY_CAPACITY", "granted"]);
  const sleeping = clock.park();
  const resume = ensureUnarchivedAgentLoaded(agent.id, {
    agentManager: f.manager,
    agentStorage: f.registry,
    logger,
  });
  const resumeFailure = resume.catch((error: unknown) => error);
  await sleeping;
  // Archive queues behind the resume's lifecycle lane; it must abort the wait first.
  await f.manager.archiveSnapshot(agent.id, new Date().toISOString());
  const failure = await resumeFailure;
  expect(failure).toBeInstanceOf(ProviderAdmissionBlocked);
  expect(failure).toMatchObject({ kind: "canceled" });
  expect((failure as Error).message).toContain("agent archived");
  expect(f.client.launches).toHaveLength(0);
  const reserves = helperCalls().filter((call) => call.startsWith("reserve "));
  expect(reserves).toHaveLength(1);
  expect(helperCalls().at(-1)).toBe(reserves[0]!.replace("reserve", "release"));
  // Waking the old sleep cannot produce a late retry.
  clock.resume();
  await new Promise((resolve) => setImmediate(resolve));
  expect(helperCalls().filter((call) => call.startsWith("reserve "))).toHaveLength(1);
  expect((await f.registry.get(agent.id))?.archivedAt).toBeTruthy();
});

test("closing an agent while its queued message waits retains the message undelivered", async () => {
  const clock = admissionClock();
  const f = fixture(clock.policy);
  const agent = await f.manager.createAgent({ provider: "codex", cwd: directory }, undefined, {
    workspaceId: undefined,
  });
  script("reserve", ["held:TELEMETRY_STALE", "granted"]);
  const sleeping = clock.park();
  await f.manager.enqueueAgentMessage(agent.id, "queued work", { clientMessageId: "queued-1" });
  await sleeping;
  await f.manager.closeAgent(agent.id);
  // Close waited for the aborted preparation, which withdrew its held request.
  expect(helperCalls().at(-1)).toMatch(/^release paseo-runtime-/);
  // Waking the old sleep and later queue ticks neither reopen the agent nor send the prompt.
  clock.resume();
  await new Promise((resolve) => setTimeout(resolve, 1_200));
  expect(f.manager.getAgent(agent.id)).toBeNull();
  expect(f.client.launches).toHaveLength(0);
  expect(helperCalls().filter((call) => call.startsWith("reserve "))).toHaveLength(1);
  expect(
    await f.manager.getExecution(agent.id, { kind: "submission", clientMessageId: "queued-1" }),
  ).toBeNull();
  f.manager.prepareForShutdown();
});

test("a queued message whose wait times out is retained with a visible reason", async () => {
  const clock = admissionClock();
  const f = fixture({ ...clock.policy, timeoutMs: 10_000 });
  const agent = await f.manager.createAgent({ provider: "codex", cwd: directory }, undefined, {
    workspaceId: undefined,
  });
  script("reserve", ["held:RECLAIM_PENDING"]);
  await f.manager.enqueueAgentMessage(agent.id, "queued work", { clientMessageId: "queued-1" });
  await vi.waitFor(async () => {
    expect(await notices(f.manager, agent.id)).toContainEqual({
      level: "error",
      message: expect.stringContaining(
        "Provider launch gave up after waiting 10s for host admission (RECLAIM_PENDING): Windows build is using host memory",
      ),
    });
  });
  expect(clock.sleeps).toEqual([5_000, 5_000]);
  expect(helperCalls().filter((call) => call.startsWith("release "))).toHaveLength(1);
  expect(f.client.launches).toHaveLength(0);
  expect(
    await f.manager.getExecution(agent.id, { kind: "submission", clientMessageId: "queued-1" }),
  ).toBeNull();

  // Resubmitting the same message ID is the explicit retry.
  script("reserve", ["granted"]);
  await f.manager.enqueueAgentMessage(agent.id, "queued work", { clientMessageId: "queued-1" });
  await vi.waitFor(async () => {
    expect(
      await f.manager.getExecution(agent.id, { kind: "submission", clientMessageId: "queued-1" }),
    ).toMatchObject({ status: "completed" });
  });
  expect(f.client.launches).toHaveLength(1);
  f.manager.prepareForShutdown();
  await f.manager.closeAgent(agent.id);
});

test("a classified refusal fails creation explicitly without waiting", async () => {
  const clock = admissionClock();
  const f = fixture(clock.policy);
  script("permit-worker", ["refused:CONFIGURATION_DENIED"]);
  const failure = await f.manager
    .createAgent({ provider: "codex", cwd: directory }, undefined, { workspaceId: undefined })
    .catch((error: unknown) => error);
  expect(failure).toMatchObject({ kind: "refused", reasonCode: "CONFIGURATION_DENIED" });
  expect((failure as Error).message).toBe(
    "Host admission refused the provider launch (CONFIGURATION_DENIED): launch denied by host policy",
  );
  expect(clock.sleeps).toEqual([]);
  expect(f.client.sessions).toHaveLength(0);
  expect(helperCalls()).toEqual([expect.stringMatching(/^permit-worker paseo-worker-/)]);
});

test("an uncertain helper reply fails without retrying as capacity", async () => {
  const clock = admissionClock();
  const f = fixture(clock.policy);
  f.client.eager = true;
  script("reserve", ["held:NOT_A_CONTRACT_CODE"]);
  const failure = await f.manager
    .createAgent({ provider: "codex", cwd: directory }, undefined, { workspaceId: undefined })
    .catch((error: unknown) => error);
  expect(failure).toMatchObject({ kind: "uncertain" });
  expect(clock.sleeps).toEqual([]);
  const calls = helperCalls();
  expect(calls.filter((call) => call.startsWith("reserve "))).toHaveLength(1);
  expect(calls.at(-1)).toMatch(/^release paseo-runtime-/);
  expect(f.client.launches).toHaveLength(0);
});

test("a utility probe reached from inside a launch wait still fails fast", async () => {
  const clock = admissionClock();
  const controller = new AbortController();
  const holds: string[] = [];
  script("reserve", ["held:MEMORY_CAPACITY", "granted"]);
  // A provider's cached version probe can first start inside an agent's launch.
  const failure = await withProviderAdmissionWait(
    {
      signal: controller.signal,
      policy: clock.policy,
      onHeld: (hold) => holds.push(hold.reasonCode),
      onAdmitted: () => undefined,
    },
    () => execProviderCommand(process.execPath, ["--version"]),
  ).catch((error: unknown) => error);
  expect(failure).toMatchObject({ kind: "held", reasonCode: "MEMORY_CAPACITY" });
  expect(clock.sleeps).toEqual([]);
  expect(holds).toEqual([]);
  const calls = helperCalls();
  expect(calls).toHaveLength(2);
  expect(calls[1]).toBe(calls[0]!.replace("reserve", "release"));
});
