import { providerAdmissionOwner } from "./provider-admission-owner.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { execFile, type ChildProcess, type ExecFileException } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { setTimeout as sleepFor } from "node:timers/promises";
import { z } from "zod";
import { spawnProcess, execCommand, type SpawnProcessOptions } from "../../utils/spawn.js";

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
    super(describeAdmissionFailure(reason, failure));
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
  // Withdraws a queued, unstarted, or unused request; the helper tombstones its ID.
  cancel(config: ProviderAdmissionConfig, requestId: string): Promise<void>;
  spawn(command: string, args: string[], options?: SpawnProcessOptions): ChildProcess;
  newRuntimeId(): string;
  newWorkerIntentId(): string;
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

function cancel(config: ProviderAdmissionConfig, requestId: string): Promise<void> {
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
            .object({ id: z.literal(requestId), status: z.literal("released") })
            .parse(JSON.parse(stdout));
          if (response.status === "released") resolve();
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
  cancel,
  spawn: spawnProcess,
  newRuntimeId: () => `paseo-runtime-${randomUUID()}`,
  newWorkerIntentId: () => `paseo-worker-${randomUUID()}`,
};

interface RuntimeCustody {
  helper: string;
  runtimeId: string;
}
const runtimeCustody = new WeakMap<ChildProcess, RuntimeCustody>();

export class ProviderLaunch {
  private consumed = false;

  constructor(
    private readonly config: ProviderAdmissionConfig | null,
    readonly runtimeId: string | null,
    private readonly ports: ProviderAdmissionPorts,
  ) {}

  async cancelUnused(): Promise<void> {
    if (this.consumed) return;
    this.consumed = true;
    if (this.config && this.runtimeId) await this.ports.cancel(this.config, this.runtimeId);
  }

  command(command: string, args: string[]): { command: string; args: string[] } {
    if (this.consumed) throw new ProviderAdmissionBlocked("runtime launch ticket already used");
    this.consumed = true;
    if (!this.config || !this.runtimeId) return { command, args };
    // The helper owns physical process-tree custody and release. A provider turn
    // ending or the wrapper's leader exiting is never release evidence here.
    return {
      command: this.config.helper,
      args: [
        "memory",
        "launch",
        "--id",
        this.runtimeId,
        "--bytes",
        String(this.config.bytes),
        "--",
        command,
        ...args,
      ],
    };
  }

  spawn(command: string, args: string[], options?: SpawnProcessOptions): ChildProcess {
    const launch = this.command(command, args);
    const child = this.ports.spawn(launch.command, launch.args, options);
    if (this.config && this.runtimeId)
      runtimeCustody.set(child, { helper: this.config.helper, runtimeId: this.runtimeId });
    return child;
  }
}

interface AdmissionRequest {
  config: ProviderAdmissionConfig;
  ports: ProviderAdmissionPorts;
  requestId: string;
  ask(): Promise<string>;
  validateGrant(grant: AdmissionGrant): void;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// Withdrawal tombstones the request, so a reply that lands later cannot authorize
// a launch. A failed withdrawal leaves the helper's view unknown.
async function withdrawAdmission(request: AdmissionRequest, reason: string): Promise<void> {
  try {
    await request.ports.cancel(request.config, request.requestId);
  } catch {
    throw new ProviderAdmissionBlocked(
      `${reason}; no-start cancellation requires reconciliation (${request.requestId})`,
      { kind: "uncertain" },
    );
  }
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
      throw error;
    }
    // No launch ticket has escaped. The helper's cancellation tombstone fences
    // even a reply that arrives after its timeout; failure retains uncertainty.
    const reason = errorText(error);
    await withdrawAdmission(request, reason);
    throw new ProviderAdmissionBlocked(reason, { kind: "uncertain" });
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
      // A first-poll refusal leaves nothing queued and may name an ID this daemon
      // does not own. A refusal after a hold settles the request this daemon queued.
      if (lastHold) await withdrawAdmission(request, decision.reason);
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

export async function prepareProviderLaunch(
  config = providerAdmissionConfig(),
  ports: ProviderAdmissionPorts = productionPorts,
): Promise<ProviderLaunch> {
  if (!config) return new ProviderLaunch(null, null, ports);
  const runtimeId = ports.newRuntimeId();
  await admitRequest({
    config,
    ports,
    requestId: runtimeId,
    ask: () => ports.reserve(config, runtimeId),
    validateGrant: (grant) => {
      if (grant.bytes !== config.bytes) throw new Error("reservation allowance mismatch");
    },
  });
  return new ProviderLaunch(config, runtimeId, ports);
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
export async function execProviderCommand(
  command: string,
  args: string[],
  options?: Parameters<typeof execCommand>[2],
): ReturnType<typeof execCommand> {
  const ticket = await withoutProviderAdmissionWait(() => prepareProviderLaunch());
  const launch = ticket.command(command, args);
  return execCommand(launch.command, launch.args, options);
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
export async function permitNewProviderWorker(
  config = providerAdmissionConfig(),
  ports: ProviderAdmissionPorts = productionPorts,
): Promise<void> {
  if (!config) return;
  const intentId = ports.newWorkerIntentId();
  await admitRequest({
    config,
    ports,
    requestId: intentId,
    ask: () => ports.permit(config, intentId),
    validateGrant: () => undefined,
  });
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
