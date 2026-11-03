import { admissionOwnerConfig, providerAdmissionOwner } from "./provider-admission-owner.js";
import {
  parseProviderAdmissionBinding,
  parseProviderAdmissionRequestOwner,
  ProviderAdmissionJournal,
  ProviderAdmissionJournalError,
  providerAdmissionJournalDirectory,
  type ProviderAdmissionBinding,
  type ProviderAdmissionJournalSnapshot,
  type ProviderAdmissionRegistration,
  type ProviderAdmissionReleaseStatus,
  type ProviderAdmissionRequestKind,
  type ProviderAdmissionRequestOwner,
  type ProviderAdmissionSettlementResult,
  type ProviderAdmissionUnresolvedRequest,
} from "./provider-admission-journal.js";
import { resolveProviderAdmissionRoute } from "./provider-admission-route.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { execFile, type ChildProcess, type ExecFileException } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { setTimeout as sleepFor } from "node:timers/promises";
import { z } from "zod";
import { spawnProcess, execCommand, type SpawnProcessOptions } from "../../utils/spawn.js";

export type { ProviderAdmissionRequestOwner } from "./provider-admission-journal.js";

export const PROVIDER_ADMISSION_RETRY_INTERVAL_MS = 5_000;
export const PROVIDER_ADMISSION_WAIT_TIMEOUT_MS = 15 * 60_000;

// held: a capacity hold seen by a caller that cannot wait. refused: a classified
// helper error. uncertain: no trustworthy reply. unavailable: daemon-side gate
// configuration or owner is missing. timeout/canceled end a retained wait.
export type ProviderAdmissionFailureKind =
  | "held"
  | "refused"
  | "uncertain"
  | "unavailable"
  | "timeout"
  | "canceled";

export interface ProviderAdmissionFailure {
  kind: ProviderAdmissionFailureKind;
  reasonCode?: string;
  waitedMs?: number;
  // The actual error behind the failure, such as a rejected exact-ID release.
  cause?: unknown;
}

function describeAdmissionFailure(reason: string, failure: ProviderAdmissionFailure): string {
  const code = failure.reasonCode ? ` (${failure.reasonCode})` : "";
  switch (failure.kind) {
    case "held":
      return `Provider launch is held by host admission${code}: ${reason}`;
    case "refused":
      return `Host admission refused the provider launch${code}: ${reason}`;
    case "uncertain":
      return `Provider launch admission is uncertain: ${reason}`;
    case "unavailable":
      return `Provider launch admission is unavailable: ${reason}`;
    case "timeout":
      return `Provider launch gave up after waiting ${formatWait(failure.waitedMs ?? 0)} for host admission${code}: ${reason}. The request was withdrawn; retry explicitly when capacity is available.`;
    case "canceled":
      return `Provider launch admission wait was canceled: ${reason}. The request was withdrawn.`;
  }
}

export function formatWait(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest === 0 ? `${minutes}m` : `${minutes}m ${rest}s`;
}

export class ProviderAdmissionBlocked extends Error {
  readonly kind: ProviderAdmissionFailureKind;
  readonly reasonCode: string | null;
  readonly waitedMs: number | null;

  constructor(
    readonly reason: string,
    failure: ProviderAdmissionFailure = { kind: "unavailable" },
  ) {
    super(
      describeAdmissionFailure(reason, failure),
      failure.cause === undefined ? undefined : { cause: failure.cause },
    );
    this.name = "ProviderAdmissionBlocked";
    this.kind = failure.kind;
    this.reasonCode = failure.reasonCode ?? null;
    this.waitedMs = failure.waitedMs ?? null;
  }
}

export interface ProviderAdmissionConfig {
  helper: string;
  bytes: number;
}

export interface ProviderAdmissionPorts {
  reserve(config: ProviderAdmissionConfig, runtimeId: string): Promise<string>;
  permit(config: ProviderAdmissionConfig, intentId: string): Promise<string>;
  // Exact-ID release. released: nothing remains held and the ID is tombstoned.
  // retained: launched custody remains and physical closure is not established.
  cancel(
    config: ProviderAdmissionConfig,
    requestId: string,
  ): Promise<ProviderAdmissionReleaseStatus>;
  spawn(command: string, args: string[], options?: SpawnProcessOptions): ChildProcess;
  newRuntimeId(): string;
  newWorkerIntentId(): string;
  // The validated registration of the running helper owner, or null while none.
  registration(): ProviderAdmissionRegistration | null;
}

// Typed helper reply shared by reserve and permit-worker. Decisions use only
// status and retryable; reason is display text and is never parsed.
const HELD_REASON_CODES = [
  "MEMORY_CAPACITY",
  "ADMISSION_FIFO",
  "BL_PRIORITY",
  "BL_EMERGENCY",
  "TELEMETRY_MISSING",
  "TELEMETRY_STALE",
  "RECLAIM_PENDING",
  "ADMISSION_BUSY",
] as const;
const REFUSED_REASON_CODES = [
  "INVALID_REQUEST",
  "IDENTITY_CONFLICT",
  "RUNTIME_CLOSED",
  "CONFIGURATION_DENIED",
  "CUSTODY_UNCERTAIN",
  "STATE_UNAVAILABLE",
] as const;
// First-poll refusals that the matched helper returns without creating any new
// claim for this ID; they may name an identity this daemon does not own, so
// they are never released. Every other refusal can follow a durable enqueue
// in the helper and is withdrawn by exact ID.
const NO_RELEASE_REFUSAL_CODES: ReadonlySet<string> = new Set([
  "IDENTITY_CONFLICT",
  "RUNTIME_CLOSED",
  "CONFIGURATION_DENIED",
]);
const admissionDecisionSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("acquired"),
    id: z.string(),
    reasonCode: z.literal("GRANTED"),
    retryable: z.literal(false),
    reason: z.string(),
    bytes: z.number().int().positive().optional(),
  }),
  z.object({
    status: z.literal("blocked"),
    id: z.string(),
    reasonCode: z.enum(HELD_REASON_CODES),
    retryable: z.literal(true),
    reason: z.string(),
  }),
  z.object({
    status: z.literal("error"),
    id: z.string(),
    reasonCode: z.enum(REFUSED_REASON_CODES),
    retryable: z.literal(false),
    reason: z.string(),
  }),
]);
type AdmissionDecision = z.infer<typeof admissionDecisionSchema>;
type AdmissionGrant = Extract<AdmissionDecision, { status: "acquired" }>;

export interface ProviderAdmissionWaitPolicy {
  retryIntervalMs: number;
  timeoutMs: number;
  now(): number;
  // Rejects when the signal aborts.
  sleep(ms: number, signal: AbortSignal): Promise<void>;
}

export const defaultProviderAdmissionWaitPolicy: ProviderAdmissionWaitPolicy = {
  retryIntervalMs: PROVIDER_ADMISSION_RETRY_INTERVAL_MS,
  timeoutMs: PROVIDER_ADMISSION_WAIT_TIMEOUT_MS,
  // Monotonic, so a wall-clock step cannot extend or cut short the bound.
  now: () => performance.now(),
  sleep: async (ms, signal) => {
    await sleepFor(ms, undefined, { signal });
  },
};

export interface ProviderAdmissionHold {
  requestId: string;
  reasonCode: string;
  reason: string;
  waitedMs: number;
}

export interface ProviderAdmissionWait {
  signal: AbortSignal;
  policy: ProviderAdmissionWaitPolicy;
  onHeld(hold: ProviderAdmissionHold): void;
  onAdmitted(hold: ProviderAdmissionHold): void;
}

interface ProviderAdmissionWaitScope {
  wait: ProviderAdmissionWait | null;
}

// Launch sites sit deep inside provider adapters, so the owning agent's wait
// travels with the async call chain instead of through every adapter signature.
// The scope is closed when its operation settles: a child-process event that
// later relaunches a runtime from inside this chain does not inherit a stale
// wait and fails fast like any other caller without one.
const admissionWaitScopes = new AsyncLocalStorage<ProviderAdmissionWaitScope>();

export async function withProviderAdmissionWait<T>(
  wait: ProviderAdmissionWait,
  operation: () => Promise<T>,
): Promise<T> {
  const scope: ProviderAdmissionWaitScope = { wait };
  try {
    return await admissionWaitScopes.run(scope, operation);
  } finally {
    scope.wait = null;
  }
}

// Every journaled request belongs to the trusted operation that asked for it:
// an agent, or a named daemon operation. The owner is set by daemon code, never
// read from provider configuration or environment. Unlike the wait scope it is
// never closed, so a runtime restarted later from this chain keeps its owner.
const admissionOwnerScopes = new AsyncLocalStorage<ProviderAdmissionRequestOwner>();

export function withProviderAdmissionOwner<T>(
  owner: ProviderAdmissionRequestOwner,
  operation: () => Promise<T>,
): Promise<T> {
  return admissionOwnerScopes.run(parseProviderAdmissionRequestOwner(owner), operation);
}

function currentAdmissionOwner(): ProviderAdmissionRequestOwner | null {
  return admissionOwnerScopes.getStore() ?? null;
}

// Runs an operation with no admission wait, even inside a launch's scope.
function withoutProviderAdmissionWait<T>(operation: () => Promise<T>): Promise<T> {
  return admissionWaitScopes.run({ wait: null }, operation);
}

function currentAdmissionWait(): ProviderAdmissionWait | null {
  return admissionWaitScopes.getStore()?.wait ?? null;
}

// This is daemon configuration, never provider-supplied environment. Missing
// configuration in required mode is an admission failure, not an optional hook.
export function providerAdmissionConfig(
  environment: NodeJS.ProcessEnv = process.env,
): ProviderAdmissionConfig | null {
  const mode = environment.PASEO_PROVIDER_ADMISSION;
  if (mode === undefined || mode === "disabled") return null;
  if (mode !== "required") throw new ProviderAdmissionBlocked("invalid admission mode");
  const helper = environment.PASEO_PROVIDER_ADMISSION_HELPER;
  const bytes = Number(environment.PASEO_PROVIDER_ADMISSION_BYTES);
  if (!helper || !path.isAbsolute(helper) || !Number.isSafeInteger(bytes) || bytes <= 0) {
    throw new ProviderAdmissionBlocked("required admission helper or allowance is missing");
  }
  return { helper, bytes };
}

function runHelperDecision(config: ProviderAdmissionConfig, args: string[]): Promise<string> {
  if (!providerAdmissionOwner.isReady())
    return Promise.reject(new ProviderAdmissionBlocked("required admission owner is unavailable"));
  return new Promise((resolve, reject) => {
    execFile(
      config.helper,
      args,
      { timeout: 5_000, maxBuffer: 64 * 1024, encoding: "utf8" },
      (error, stdout) => {
        // Exit 2 carries a classified refusal on stdout. Any other failure is uncertain.
        if (error && !isClassifiedRefusalExit(error)) reject(error);
        else resolve(stdout);
      },
    );
  });
}

function isClassifiedRefusalExit(error: ExecFileException): boolean {
  return error.code === 2 && !error.killed && !error.signal;
}

function reserve(config: ProviderAdmissionConfig, runtimeId: string): Promise<string> {
  return runHelperDecision(config, [
    "memory",
    "reserve",
    "--id",
    runtimeId,
    "--bytes",
    String(config.bytes),
  ]);
}

function permit(config: ProviderAdmissionConfig, intentId: string): Promise<string> {
  return runHelperDecision(config, ["memory", "permit-worker", "--id", intentId]);
}

// The supported exact-ID release. Offline tools use it only through a journal
// record whose route they have revalidated.
export function releaseProviderAdmissionRequest(
  config: ProviderAdmissionConfig,
  requestId: string,
): Promise<ProviderAdmissionReleaseStatus> {
  return new Promise((resolve, reject) => {
    execFile(
      config.helper,
      ["memory", "release", "--id", requestId],
      { timeout: 5_000, maxBuffer: 64 * 1024, encoding: "utf8" },
      (commandError, stdout) => {
        if (commandError) {
          reject(commandError);
          return;
        }
        try {
          const response = z
            .object({ id: z.literal(requestId), status: z.enum(["released", "retained"]) })
            .parse(JSON.parse(stdout));
          resolve(response.status);
        } catch (error) {
          reject(error);
        }
      },
    );
  });
}

const productionPorts: ProviderAdmissionPorts = {
  reserve,
  permit,
  cancel: releaseProviderAdmissionRequest,
  spawn: spawnProcess,
  newRuntimeId: () => `paseo-runtime-${randomUUID()}`,
  newWorkerIntentId: () => `paseo-worker-${randomUUID()}`,
  registration: () => providerAdmissionOwner.getRegistration(),
};

interface RuntimeCustody {
  helper: string;
  runtimeId: string;
}
const runtimeCustody = new WeakMap<ChildProcess, RuntimeCustody>();

interface TrackedLaunch {
  config: ProviderAdmissionConfig;
  journal: ProviderAdmissionJournal;
  // The admission wait's signal. Cancellation before use fences the launch.
  signal: AbortSignal | null;
}

export class ProviderLaunch {
  private consumed = false;
  private closed = false;

  constructor(
    private readonly tracked: TrackedLaunch | null,
    readonly runtimeId: string | null,
    private readonly ports: ProviderAdmissionPorts,
  ) {}

  // Fences command() and spawn() before any await, then withdraws the exact ID.
  async cancelUnused(): Promise<void> {
    if (this.consumed) return;
    this.consumed = true;
    if (!this.tracked || !this.runtimeId) return;
    await withdrawUnusedTicket(
      this.tracked.journal,
      this.runtimeId,
      "unused launch ticket canceled",
    );
  }

  command(command: string, args: string[]): { command: string; args: string[] } {
    if (this.consumed) throw new ProviderAdmissionBlocked("runtime launch ticket already used");
    this.consumed = true;
    if (!this.tracked || !this.runtimeId) return { command, args };
    // Cancellation of the owning wait and admission stop both fence an escaped
    // ticket here, before any process starts.
    const signal = this.tracked.signal;
    const stopping = this.tracked.journal.isStopping();
    if (signal?.aborted || stopping) {
      const reason = stopping
        ? "provider admissions are stopping"
        : String(signal?.reason ?? "canceled");
      void withdrawUnusedTicket(this.tracked.journal, this.runtimeId, reason).catch(
        () => undefined,
      );
      throw new ProviderAdmissionBlocked(reason, { kind: "canceled" });
    }
    // The helper owns physical process-tree custody and release. A provider turn
    // ending or the wrapper's leader exiting is never release evidence here.
    return {
      command: this.tracked.config.helper,
      args: [
        "memory",
        "launch",
        "--id",
        this.runtimeId,
        "--bytes",
        String(this.tracked.config.bytes),
        "--",
        command,
        ...args,
      ],
    };
  }

  spawn(command: string, args: string[], options?: SpawnProcessOptions): ChildProcess {
    const launch = this.command(command, args);
    let child: ChildProcess;
    try {
      child = this.ports.spawn(launch.command, launch.args, options);
    } catch (error) {
      this.physicalClosed();
      throw error;
    }
    if (this.tracked && this.runtimeId) {
      runtimeCustody.set(child, { helper: this.tracked.config.helper, runtimeId: this.runtimeId });
      // A failed spawn emits close without exit.
      child.once("exit", () => this.physicalClosed());
      child.once("close", () => this.physicalClosed());
    }
    return child;
  }

  // The launched wrapper process has ended, or a launch never started. Asks the
  // helper to settle the exact ID; retained keeps the journal obligation.
  physicalClosed(): void {
    this.consumed = true;
    if (this.closed || !this.tracked || !this.runtimeId) return;
    this.closed = true;
    void this.tracked.journal.closePhysical(this.runtimeId);
  }
}

async function withdrawUnusedTicket(
  journal: ProviderAdmissionJournal,
  runtimeId: string,
  reason: string,
): Promise<void> {
  const result = await journal.withdraw(runtimeId, reason);
  journal.releaseLive(runtimeId);
  if (result.outcome !== "settled") throw unsettledWithdrawal(reason, runtimeId, result);
}

function unsettledWithdrawal(
  reason: string,
  requestId: string,
  result: Exclude<ProviderAdmissionSettlementResult, { outcome: "settled" }>,
): ProviderAdmissionBlocked {
  return new ProviderAdmissionBlocked(
    `${reason}; no-start cancellation requires reconciliation (${requestId})`,
    {
      kind: "uncertain",
      cause: result.outcome === "failed" ? result.error : new Error(result.message),
    },
  );
}

interface AdmissionRequest {
  config: ProviderAdmissionConfig;
  ports: ProviderAdmissionPorts;
  journal: ProviderAdmissionJournal;
  requestId: string;
  ask(): Promise<string>;
  validateGrant(grant: AdmissionGrant): void;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// Withdrawal tombstones the request, so a reply that lands later cannot authorize
// a launch. A failed withdrawal leaves the helper's view unknown; the journal
// keeps the exact ID, the actual error and the owner fence until settlement.
async function withdrawAdmission(
  request: Pick<AdmissionRequest, "journal" | "requestId">,
  reason: string,
): Promise<void> {
  const result = await request.journal.withdraw(request.requestId, reason);
  if (result.outcome !== "settled") throw unsettledWithdrawal(reason, request.requestId, result);
}

// Terminal without a release, written with one retry. If neither synced write
// lands, the record stays admitting and pinned for this run, so nothing here
// releases it. A restart cannot know the reply that was lost: it withdraws the
// admitting record by exact ID like any other unanswered intent.
async function settleWithoutRelease(
  request: Pick<AdmissionRequest, "journal" | "requestId">,
  outcome: "refused" | "not-sent",
  detail: string,
): Promise<void> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await request.journal.settleWithoutRelease(request.requestId, outcome, detail);
      return;
    } catch {
      // Retried once; the record keeps its fence either way.
    }
  }
  request.journal.keepLive(request.requestId);
}

// held: an earlier poll of this exact request was authoritatively held, so the
// helper has it queued even when the current poll never reached the helper.
async function askForAdmission(
  request: AdmissionRequest,
  held: boolean,
): Promise<AdmissionDecision> {
  try {
    const decision = admissionDecisionSchema.parse(JSON.parse(await request.ask()));
    if (decision.id !== request.requestId) throw new Error("reservation identity mismatch");
    if (decision.status === "acquired") request.validateGrant(decision);
    return decision;
  } catch (error) {
    if (error instanceof ProviderAdmissionBlocked) {
      // An unready owner on the first poll never reached the helper. After a hold,
      // the queued request must still be withdrawn.
      if (held) await withdrawAdmission(request, error.reason);
      else await settleWithoutRelease(request, "not-sent", error.reason);
      throw error;
    }
    // No launch ticket has escaped. The helper's cancellation tombstone fences
    // even a reply that arrives after its timeout; failure retains uncertainty.
    const reason = errorText(error);
    await withdrawAdmission(request, reason);
    throw new ProviderAdmissionBlocked(reason, { kind: "uncertain", cause: error });
  }
}

function cancellationReason(wait: ProviderAdmissionWait): string {
  return String(wait.signal.reason ?? "canceled");
}

interface HeldPoll {
  request: AdmissionRequest;
  wait: ProviderAdmissionWait;
  decision: Extract<AdmissionDecision, { status: "blocked" }>;
  lastHold: ProviderAdmissionHold | null;
  startedAt: number;
}

// Reports the hold, then ends the wait on cancellation or timeout, or sleeps
// until the next poll. Every exit that abandons the request withdraws it first.
async function holdUntilNextPoll(poll: HeldPoll): Promise<ProviderAdmissionHold> {
  const { request, wait, decision, lastHold, startedAt } = poll;
  const waitedMs = wait.policy.now() - startedAt;
  const hold: ProviderAdmissionHold = {
    requestId: request.requestId,
    reasonCode: decision.reasonCode,
    reason: decision.reason,
    waitedMs,
  };
  if (lastHold?.reasonCode !== hold.reasonCode) wait.onHeld(hold);

  if (wait.signal.aborted) {
    await withdrawAdmission(request, cancellationReason(wait));
    throw new ProviderAdmissionBlocked(cancellationReason(wait), { kind: "canceled", waitedMs });
  }
  if (waitedMs >= wait.policy.timeoutMs) {
    await withdrawAdmission(request, decision.reason);
    throw new ProviderAdmissionBlocked(decision.reason, {
      kind: "timeout",
      reasonCode: decision.reasonCode,
      waitedMs,
    });
  }

  try {
    await wait.policy.sleep(
      Math.min(wait.policy.retryIntervalMs, wait.policy.timeoutMs - waitedMs),
      wait.signal,
    );
  } catch {
    await withdrawAdmission(request, cancellationReason(wait));
    throw new ProviderAdmissionBlocked(cancellationReason(wait), {
      kind: "canceled",
      waitedMs: wait.policy.now() - startedAt,
    });
  }
  return hold;
}

// One request identity is polled until it is granted, refused, withdrawn, or the
// caller's wait ends. Polling the same ID keeps its place in the helper's FIFO.
// A caller outside a wait scope gets a single attempt and never blocks.
async function admitRequest(request: AdmissionRequest): Promise<void> {
  const wait = currentAdmissionWait();
  const startedAt = wait?.policy.now() ?? 0;
  let lastHold: ProviderAdmissionHold | null = null;
  for (;;) {
    const decision = await askForAdmission(request, lastHold !== null);

    if (decision.status === "error") {
      // A refusal never retries admission. A refusal after a hold, or one the
      // helper can return after durably enqueuing, is withdrawn by exact ID; a
      // failed withdrawal keeps the fence. Only an identity or configuration
      // refusal on the first poll is retired without a release.
      if (lastHold && decision.reasonCode === "IDENTITY_CONFLICT") {
        // The held ID now names other custody. Releasing it could release a
        // foreign request, so the conflict is latched and fences the owner.
        await request.journal
          .markIdentityConflict(request.requestId, `IDENTITY_CONFLICT: ${decision.reason}`)
          .catch(() => undefined);
      } else if (lastHold || !NO_RELEASE_REFUSAL_CODES.has(decision.reasonCode))
        await withdrawAdmission(request, decision.reason);
      else
        await settleWithoutRelease(
          request,
          "refused",
          `${decision.reasonCode}: ${decision.reason}`,
        );
      throw new ProviderAdmissionBlocked(decision.reason, {
        kind: "refused",
        reasonCode: decision.reasonCode,
      });
    }

    if (decision.status === "acquired") {
      // A grant that lands after cancellation is returned unused.
      if (wait?.signal.aborted) {
        await withdrawAdmission(request, cancellationReason(wait));
        throw new ProviderAdmissionBlocked(cancellationReason(wait), { kind: "canceled" });
      }
      if (wait && lastHold) {
        wait.onAdmitted({ ...lastHold, waitedMs: wait.policy.now() - startedAt });
      }
      return;
    }

    if (!wait) {
      await withdrawAdmission(request, decision.reason);
      throw new ProviderAdmissionBlocked(decision.reason, {
        kind: "held",
        reasonCode: decision.reasonCode,
      });
    }
    lastHold = await holdUntilNextPoll({ request, wait, decision, lastHold, startedAt });
  }
}

// Persists intent before the first helper call and launchable before the ticket
// escapes. A daemon without required admission launches unchanged, unless the
// journal still holds unresolved requests from a gated run.
export async function prepareProviderLaunch(
  config = providerAdmissionConfig(),
  ports: ProviderAdmissionPorts = productionPorts,
  journal: ProviderAdmissionJournal | null = null,
): Promise<ProviderLaunch> {
  if (!config) {
    await assertUngatedLaunchAllowed(journal);
    return new ProviderLaunch(null, null, ports);
  }
  const wait = currentAdmissionWait();
  const request = await beginAdmission(config, ports, journal, "runtime", () =>
    ports.newRuntimeId(),
  );
  const runtimeId = request.requestId;
  try {
    await admitRequest({
      ...request,
      ask: () => ports.reserve(config, runtimeId),
      validateGrant: (grant) => {
        if (grant.bytes !== config.bytes) throw new Error("reservation allowance mismatch");
      },
    });
    try {
      await request.journal.markLaunchable(runtimeId);
    } catch (error) {
      await withdrawAdmission(request, `launch record failed: ${errorText(error)}`);
      throw new ProviderAdmissionBlocked("launch record could not be persisted", {
        kind: "unavailable",
        cause: error,
      });
    }
    // Cancellation or stop that arrived during the durable write wins before escape.
    if (wait?.signal.aborted) {
      await withdrawAdmission(request, cancellationReason(wait));
      throw new ProviderAdmissionBlocked(cancellationReason(wait), { kind: "canceled" });
    }
    if (request.journal.isStopping()) {
      await withdrawAdmission(request, "provider admissions are stopping");
      throw new ProviderAdmissionBlocked("provider admissions are stopping");
    }
  } catch (error) {
    request.journal.releaseLive(runtimeId);
    throw error;
  }
  return new ProviderLaunch(
    { config, journal: request.journal, signal: wait?.signal ?? null },
    runtimeId,
    ports,
  );
}

export async function spawnProviderProcess(
  command: string,
  args: string[],
  options?: SpawnProcessOptions,
): Promise<ChildProcess> {
  const launch = await prepareProviderLaunch();
  return launch.spawn(command, args, options);
}

// Run-to-completion probes (version, auth, diagnostics) never wait on admission.
// Providers cache some probe promises client-wide, so a probe first started by a
// waiting launch would otherwise hold every catalog or diagnostic caller sharing it.
// For the same reason a probe owns its own lane, named by its internal command.
export async function execProviderCommand(
  command: string,
  args: string[],
  options?: Parameters<typeof execCommand>[2],
): ReturnType<typeof execCommand> {
  const ticket = await withProviderAdmissionOwner(providerProbeOwner(command, args), () =>
    withoutProviderAdmissionWait(() => prepareProviderLaunch()),
  );
  const launch = ticket.command(command, args);
  try {
    return await execCommand(launch.command, launch.args, options);
  } finally {
    ticket.physicalClosed();
  }
}

function providerProbeOwner(command: string, args: string[]): ProviderAdmissionRequestOwner {
  const identity = createHash("sha256")
    .update(JSON.stringify([command, ...args]))
    .digest("hex");
  return { kind: "daemon-operation", id: `provider-probe:${identity}` };
}

// ACP asks the daemon to spawn terminal siblings. They belong to the admitted
// runtime scope, so an active agent can finish while new runtime grants wait.
export function spawnProviderChild(
  parent: ChildProcess | null,
  command: string,
  args: string[],
  options?: SpawnProcessOptions,
): ChildProcess {
  const custody = parent ? runtimeCustody.get(parent) : undefined;
  if (custody) {
    return spawnProcess(
      custody.helper,
      ["memory", "child", "--id", custody.runtimeId, "--", command, ...args],
      options,
    );
  }
  if (providerAdmissionConfig())
    throw new ProviderAdmissionBlocked("runtime child has no admitted physical parent");
  return spawnProcess(command, args, options);
}

export function getProviderRuntimeId(child: ChildProcess | null): string | null {
  if (!child || child.exitCode !== null || child.signalCode !== null) return null;
  return runtimeCustody.get(child)?.runtimeId ?? null;
}

// A fresh worker intent per logical creation attempt keeps a canceled intent from
// poisoning the agent ID. The permit gates creation only; it charges no memory.
// An acquired permit is the helper's terminal record for that intent, so the
// journal settles it at once in a lane separate from the owner's runtimes.
export async function permitNewProviderWorker(
  config = providerAdmissionConfig(),
  ports: ProviderAdmissionPorts = productionPorts,
  journal: ProviderAdmissionJournal | null = null,
): Promise<void> {
  if (!config) {
    await assertUngatedLaunchAllowed(journal);
    return;
  }
  const request = await beginAdmission(config, ports, journal, "worker-permit", () =>
    ports.newWorkerIntentId(),
  );
  const intentId = request.requestId;
  try {
    await admitRequest({
      ...request,
      ask: () => ports.permit(config, intentId),
      validateGrant: () => undefined,
    });
    try {
      await request.journal.settleWithoutRelease(intentId, "permit-acquired", "worker permit");
    } catch (error) {
      await withdrawAdmission(request, `permit record failed: ${errorText(error)}`);
      throw new ProviderAdmissionBlocked("worker permit record could not be persisted", {
        kind: "unavailable",
        cause: error,
      });
    }
  } finally {
    request.journal.releaseLive(intentId);
  }
}

interface JournaledRequest {
  config: ProviderAdmissionConfig;
  ports: ProviderAdmissionPorts;
  journal: ProviderAdmissionJournal;
  requestId: string;
}

// Requires a trusted owner, a registered helper owner, a loaded journal whose
// helper route is unchanged, and an owner lane with no unsettled predecessor.
// The intent, with the owner registration, is durable before any helper call;
// a write failure means no helper call at all.
async function beginAdmission(
  config: ProviderAdmissionConfig,
  ports: ProviderAdmissionPorts,
  explicitJournal: ProviderAdmissionJournal | null,
  requestKind: ProviderAdmissionRequestKind,
  newRequestId: () => string,
): Promise<JournaledRequest> {
  const owner = currentAdmissionOwner();
  if (!owner) throw new ProviderAdmissionBlocked("provider admission owner is missing");
  const journal = explicitJournal ?? (await loadedProductionJournal());
  if (journal.isStopping()) throw new ProviderAdmissionBlocked("provider admissions are stopping");
  const binding = journal.binding;
  if (!binding)
    throw new ProviderAdmissionBlocked("provider admission helper binding is unresolved");
  if (binding.helper !== config.helper || binding.bytes !== config.bytes)
    throw new ProviderAdmissionBlocked("admission configuration differs from the journal binding");
  const registration = ports.registration();
  if (!registration) throw new ProviderAdmissionBlocked("required admission owner is unavailable");

  const signal = currentAdmissionWait()?.signal ?? null;
  try {
    const requestId = await journal.admit({
      owner,
      requestKind,
      registration,
      newRequestId,
      signal,
    });
    return { config, ports, journal, requestId };
  } catch (error) {
    throw admissionRefusal(error, requestKind, signal);
  }
}

function admissionRefusal(
  error: unknown,
  requestKind: ProviderAdmissionRequestKind,
  signal: AbortSignal | null,
): ProviderAdmissionBlocked {
  if (signal?.aborted) {
    return new ProviderAdmissionBlocked(String(signal.reason ?? "canceled"), { kind: "canceled" });
  }
  if (error instanceof ProviderAdmissionJournalError && error.code === "predecessor_unsettled") {
    const predecessor = error.record!;
    const failure = predecessor.lastFailure ? `: ${predecessor.lastFailure.message}` : "";
    return new ProviderAdmissionBlocked(
      `earlier ${requestKind} request ${predecessor.requestId} for this owner is unsettled (${predecessor.state}${failure}); it must settle before a new request`,
      { kind: "uncertain" },
    );
  }
  if (error instanceof ProviderAdmissionJournalError && error.code === "stopping") {
    return new ProviderAdmissionBlocked("provider admissions are stopping", {
      kind: "unavailable",
      cause: error,
    });
  }
  if (error instanceof ProviderAdmissionJournalError && error.code === "route_changed") {
    return new ProviderAdmissionBlocked(
      "admission helper route changed since the journal bound it",
      {
        kind: "unavailable",
        cause: error,
      },
    );
  }
  return new ProviderAdmissionBlocked(
    "admission intent could not be recorded; nothing was requested",
    { kind: "unavailable", cause: error },
  );
}

async function assertUngatedLaunchAllowed(explicitJournal: ProviderAdmissionJournal | null) {
  let journal = explicitJournal;
  if (!journal && productionJournal) {
    try {
      journal = await productionJournal.loaded;
    } catch (error) {
      throw new ProviderAdmissionBlocked("provider admission journal is unavailable", {
        kind: "unavailable",
        cause: error,
      });
    }
  }
  if (journal?.hasUnresolved())
    throw new ProviderAdmissionBlocked(
      "provider admission journal has unresolved requests from a gated run",
    );
}

interface ProductionJournal {
  loaded: Promise<ProviderAdmissionJournal>;
  journal: ProviderAdmissionJournal | null;
  error: unknown;
  stopping: boolean;
}

let productionJournal: ProductionJournal | null = null;

// For new admissions only; cleanup still reaches the journal while stopping.
async function loadedProductionJournal(): Promise<ProviderAdmissionJournal> {
  if (!productionJournal)
    throw new ProviderAdmissionBlocked("provider admission journal is not initialized");
  if (productionJournal.stopping)
    throw new ProviderAdmissionBlocked("provider admissions are stopping");
  try {
    return await productionJournal.loaded;
  } catch (error) {
    throw new ProviderAdmissionBlocked("provider admission journal is unavailable", {
      kind: "unavailable",
      cause: error,
    });
  }
}

// Loads the journal before any provider can launch, also with admission
// disabled, so a daemon without the gate cannot bypass unresolved requests.
// Admissions wait for the load. With admission required, records left by an
// earlier daemon get one exact-ID release attempt here, before discovery; they
// are never reserved or launched again. This runs before the helper owner
// registers: release needs no owner, and new intents snapshot the registration
// when they begin. Rejects, and keeps every later admission refused, on a
// corrupt journal, an unresolved required binding, or unresolved records under
// a configuration without admission.
export async function initializeProviderAdmissionJournal(options: {
  paseoHome: string;
  executionRoot: string;
}): Promise<void> {
  if (productionJournal) throw new Error("Provider admission journal is already initialized");
  const state: ProductionJournal = {
    loaded: openProductionJournal(options).then(({ journal, bindingError }) => {
      state.journal = journal;
      if (bindingError) throw bindingError;
      if (!journal.binding && journal.hasUnresolved()) {
        throw new ProviderAdmissionBlocked(
          "provider admission journal has unresolved requests while admission is not configured",
        );
      }
      return journal;
    }),
    journal: null,
    error: null,
    stopping: false,
  };
  productionJournal = state;
  let journal: ProviderAdmissionJournal;
  try {
    journal = await state.loaded;
  } catch (error) {
    state.error = error;
    throw error;
  }
  if (journal.binding) await journal.reconcile();
}

async function openProductionJournal(options: {
  paseoHome: string;
  executionRoot: string;
}): Promise<{ journal: ProviderAdmissionJournal; bindingError: unknown }> {
  let config: ProviderAdmissionConfig | null = null;
  let binding: ProviderAdmissionBinding | null = null;
  let bindingError: unknown = null;
  try {
    config = providerAdmissionConfig();
    if (config) binding = await resolveProviderAdmissionBinding(config, options.executionRoot);
  } catch (error) {
    bindingError = error;
  }
  // Each release goes to the record's own helper after its route revalidates.
  const journal = await ProviderAdmissionJournal.open({
    directory: providerAdmissionJournalDirectory(options.paseoHome),
    binding,
    create: config !== null,
    release: (record) =>
      releaseProviderAdmissionRequest(
        { helper: record.binding.helper, bytes: record.binding.bytes },
        record.requestId,
      ),
  });
  return { journal, bindingError };
}

// The route names the helper binary, its primary Git common workspace and its
// heavy lock on this host. Registration settings and the boot are evidence; an
// epoch change never authorizes reuse.
async function resolveProviderAdmissionBinding(
  config: ProviderAdmissionConfig,
  executionRoot: string,
): Promise<ProviderAdmissionBinding> {
  const owner = admissionOwnerConfig(config, executionRoot);
  const route = await resolveProviderAdmissionRoute(config.helper);
  return parseProviderAdmissionBinding({
    helper: config.helper,
    ...route,
    bytes: config.bytes,
    executionRoot,
    registrationPath: owner.registrationPath,
    epoch: owner.epoch,
    coverageManifestDigest: owner.manifest,
  });
}

// Unsettled requests that no running operation owns remain after reconciliation.
export class ProviderAdmissionUnresolved extends Error {
  constructor(readonly unresolved: ProviderAdmissionUnresolvedRequest[]) {
    super(
      `Provider admission requests remain unsettled: ${unresolved
        .map(
          (request) =>
            `${request.requestId} (${request.state}${request.lastFailure ? `: ${request.lastFailure.message}` : ""})`,
        )
        .join(", ")}`,
    );
    this.name = "ProviderAdmissionUnresolved";
  }
}

// Releases unsettled requests that no running operation owns: records left by
// an earlier daemon, failed withdrawals and closed runtimes. One bounded attempt
// each, also while stopping. Resolves with the scope's remaining live requests;
// rejects with ProviderAdmissionUnresolved when any request no operation owns
// stays unsettled, so a lifecycle caller never mistakes it for closure. Without
// an initialized journal there is nothing to reconcile.
export async function reconcileProviderAdmissions(
  owner?: ProviderAdmissionRequestOwner,
): Promise<ProviderAdmissionUnresolvedRequest[]> {
  const state = productionJournal;
  if (!state) return [];
  const journal = state.journal ?? (await state.loaded.catch(() => state.journal));
  if (!journal) {
    throw new ProviderAdmissionBlocked("provider admission journal is unavailable", {
      kind: "unavailable",
      cause: state.error,
    });
  }
  const journalError = journal.status().error;
  if (journalError) throw new ProviderAdmissionBlocked(journalError);
  const remaining = await journal.reconcile(
    owner ? parseProviderAdmissionRequestOwner(owner) : undefined,
  );
  const unowned = remaining.filter((request) => !request.live);
  if (unowned.length > 0) throw new ProviderAdmissionUnresolved(unowned);
  return remaining;
}

export const PROVIDER_ADMISSION_STOP_DEADLINE_MS = 15_000;

// Refuses new admissions and fences unused tickets synchronously, then waits a
// bounded time for cleanup already running. Reconciliation remains available
// afterwards; unresolved records stay for the next start.
export async function stopProviderAdmissions(): Promise<void> {
  const state = productionJournal;
  if (!state) return;
  state.stopping = true;
  state.journal?.fence();
  const journal = await state.loaded.catch(() => state.journal);
  await journal?.stop(PROVIDER_ADMISSION_STOP_DEADLINE_MS);
}

// Ends this process's journal after the daemon has fully shut down, so a later
// daemon in the same process can initialize again. Refuses, and keeps the
// journal and its fences, unless admissions were stopped and nothing remains:
// no unresolved or live request, admission, settlement attempt or retry. A
// journal that never loaded holds no obligation in this process.
export async function finalizeProviderAdmissions(): Promise<void> {
  const state = productionJournal;
  if (!state) return;
  if (!state.stopping) throw new Error("Provider admissions must be stopped before finalization");
  const journal = await state.loaded.catch(() => state.journal);
  const journalError = journal?.status().error;
  if (journalError) throw new ProviderAdmissionBlocked(journalError);
  if (journal?.hasUnresolved()) {
    throw new ProviderAdmissionUnresolved(journal.status().unresolved);
  }
  if (journal && !journal.isQuiescent()) {
    throw new Error("Provider admission cleanup is still running");
  }
  if (productionJournal === state) productionJournal = null;
}

export interface ProviderAdmissionJournalStatus extends ProviderAdmissionJournalSnapshot {
  initialized: boolean;
  // Loaded, routed when admission is required, and not stopping.
  ready: boolean;
  stopping: boolean;
}

export function getProviderAdmissionJournalStatus(): ProviderAdmissionJournalStatus {
  const state = productionJournal;
  const journal = state?.journal ?? null;
  const snapshot = journal?.status() ?? { directory: "", error: null, unresolved: [] };
  const error = state?.error ? errorText(state.error) : snapshot.error;
  return {
    ...snapshot,
    error,
    initialized: state !== null,
    ready: journal !== null && error === null && !state!.stopping,
    stopping: state?.stopping ?? false,
  };
}

const executionUpdates = new Map<string, Promise<void>>();

export async function recordProviderExecution(
  operation: "execution-start" | "execution-end",
  agentId: string,
  executionId: string,
  runtimeId: string,
): Promise<void> {
  const config = providerAdmissionConfig();
  if (!config) return;
  const ownerRegistrationPath = process.env.PASEO_PROVIDER_ADMISSION_REGISTRATION;
  if (!ownerRegistrationPath || !path.isAbsolute(ownerRegistrationPath))
    throw new Error("Missing execution owner registration");
  const predecessor = executionUpdates.get(executionId) ?? Promise.resolve();
  const update = predecessor
    .catch(() => undefined)
    .then(
      () =>
        new Promise<void>((resolve, reject) => {
          const child = execFile(
            config.helper,
            ["finishing", operation],
            { timeout: 5_000, maxBuffer: 64 * 1024, encoding: "utf8" },
            (error) => {
              if (error) reject(error);
              else resolve();
            },
          );
          child.stdin?.on("error", () => undefined);
          child.stdin?.end(
            JSON.stringify({ schema: 1, agentId, executionId, runtimeId, ownerRegistrationPath }),
          );
        }),
    );
  executionUpdates.set(executionId, update);
  try {
    await update;
  } finally {
    if (executionUpdates.get(executionId) === update) executionUpdates.delete(executionId);
  }
}
