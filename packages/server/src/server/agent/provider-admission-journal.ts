import { createHash, randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import { link, lstat, mkdir, open, readdir, readFile, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleepFor } from "node:timers/promises";
import { z } from "zod";
import { providerAdmissionRegistrationSchema } from "./provider-admission-owner.js";
import {
  resolveProviderAdmissionRoute,
  type ProviderAdmissionRoute,
} from "./provider-admission-route.js";

// One private record per helper request this daemon asked for. A record exists
// before the first helper call and stays unsettled until the helper's exact-ID
// release reply, a terminal first-poll refusal, or an acquired worker permit
// proves nothing remains held. Settled records move to settled/ as evidence.
//
// admitting:   intent persisted; no launch ticket has escaped.
// launchable:  a ticket may have escaped, so a launch may have happened.
// withdrawing: the request is being released; no ticket may escape.
// settled:     terminal; the owner fence no longer counts it.
//
// A lastFailure with operation "admit" is the identity-conflict latch: after
// this daemon's request was held, the helper reported that its ID belongs to
// other custody. Nothing here releases a latched record, at runtime, on restart
// or offline; it fences its owner lane until an owned authority resolves it.

export type ProviderAdmissionRequestKind = "runtime" | "worker-permit";
export type ProviderAdmissionRecordState = "admitting" | "launchable" | "withdrawing" | "settled";
export type ProviderAdmissionRegistration = z.infer<typeof providerAdmissionRegistrationSchema>;

const requestIdSchema = z.string().regex(/^[A-Za-z0-9._-]{1,128}$/);
const ownerSchema = z
  .object({
    kind: z.enum(["agent", "daemon-operation"]),
    id: z
      .string()
      .min(1)
      .max(256)
      .refine((id) => [...id].every((char) => char >= " " && char !== "\u007f"), {
        message: "owner identity must not contain control characters",
      }),
  })
  .strict();
export type ProviderAdmissionRequestOwner = z.infer<typeof ownerSchema>;

// The helper derives its ledger from its real path and its primary Git common
// directory. Release routing requires the same binary, workspace, lock and host;
// the boot, execution root and registration settings are evidence.
const bindingSchema = z
  .object({
    helper: z.string().startsWith("/"),
    helperRealPath: z.string().startsWith("/"),
    helperSha256: z.string().regex(/^[0-9a-f]{64}$/),
    helperWorkspace: z.string().startsWith("/"),
    lockPath: z.string().startsWith("/"),
    linuxBootId: z.string().uuid(),
    hostId: z.string().regex(/^[0-9a-f]{32}$/),
    bytes: z.number().int().positive(),
    executionRoot: z.string().startsWith("/"),
    registrationPath: z.string().startsWith("/"),
    epoch: z.string().regex(/^[0-9a-f]{32}$/),
    coverageManifestDigest: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();
export type ProviderAdmissionBinding = z.infer<typeof bindingSchema>;

const failureSchema = z
  .object({
    at: z.string().datetime(),
    operation: z.enum(["admit", "launchable", "withdraw", "settle", "release", "route", "write"]),
    message: z.string().max(4096),
  })
  .strict();
export type ProviderAdmissionFailureEvidence = z.infer<typeof failureSchema>;

const settlementSchema = z
  .object({
    at: z.string().datetime(),
    outcome: z.enum(["released", "refused", "not-sent", "permit-acquired"]),
    detail: z.string().max(4096),
  })
  .strict();

const recordSchema = z
  .object({
    schema: z.literal(1),
    requestId: requestIdSchema,
    requestKind: z.enum(["runtime", "worker-permit"]),
    owner: ownerSchema,
    binding: bindingSchema,
    // The owner registration this daemon held when it asked, retained before
    // the first helper call.
    registration: providerAdmissionRegistrationSchema,
    state: z.enum(["admitting", "launchable", "withdrawing", "settled"]),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
    lastFailure: failureSchema.nullable(),
    settlement: settlementSchema.nullable(),
  })
  .strict()
  .refine((record) => (record.state === "settled") === (record.settlement !== null), {
    message: "settlement evidence must match the settled state",
  });
export type ProviderAdmissionRecord = z.infer<typeof recordSchema>;

export type ProviderAdmissionReleaseStatus = "released" | "retained";

// Exact-ID release through the record's own helper. Rejects when the helper
// gives no trustworthy reply.
export type ProviderAdmissionReleaser = (
  record: ProviderAdmissionRecord,
) => Promise<ProviderAdmissionReleaseStatus>;

export type ProviderAdmissionRouteResolver = (helper: string) => Promise<ProviderAdmissionRoute>;

export interface ProviderAdmissionCleanupPolicy {
  // Attempts per failed release, including the first.
  attempts: number;
  backoffMs: number;
  // A new admission retries a blocking record no more often than this.
  minAdmissionRetryMs: number;
  now(): number;
  // Rejects when the signal aborts.
  sleep(ms: number, signal: AbortSignal): Promise<void>;
}

export const defaultProviderAdmissionCleanupPolicy: ProviderAdmissionCleanupPolicy = {
  attempts: 4,
  backoffMs: 5_000,
  minAdmissionRetryMs: 5_000,
  now: () => performance.now(),
  sleep: async (ms, signal) => {
    await sleepFor(ms, undefined, { signal });
  },
};

export type ProviderAdmissionSettlementResult =
  | { outcome: "settled" }
  | { outcome: "retained"; message: string }
  | { outcome: "failed"; message: string; error: unknown }
  | { outcome: "unroutable"; message: string };

export interface ProviderAdmissionUnresolvedRequest {
  requestId: string;
  requestKind: ProviderAdmissionRequestKind;
  owner: ProviderAdmissionRequestOwner;
  state: ProviderAdmissionRecordState;
  createdAt: string;
  updatedAt: string;
  lastFailure: ProviderAdmissionFailureEvidence | null;
  // Owned by an operation or launched runtime still running in this daemon.
  live: boolean;
  // Bounded retries ended without settlement; only an explicit trigger retries.
  recoveryRequired: boolean;
}

export interface ProviderAdmissionJournalSnapshot {
  directory: string;
  error: string | null;
  unresolved: ProviderAdmissionUnresolvedRequest[];
}

export class ProviderAdmissionJournalError extends Error {
  constructor(
    readonly code: string,
    detail: string,
    options?: { cause?: unknown; record?: ProviderAdmissionRecord },
  ) {
    super(`Provider admission journal ${code}: ${detail}`, options);
    this.name = "ProviderAdmissionJournalError";
    this.record = options?.record ?? null;
  }

  readonly record: ProviderAdmissionRecord | null;
}

export function providerAdmissionJournalDirectory(paseoHome: string): string {
  return path.join(paseoHome, "runtime", "provider-admissions");
}

export interface OpenProviderAdmissionJournal {
  directory: string;
  // Null when this daemon has no routed helper. Nothing new is admitted;
  // existing records still settle through their own validated route.
  binding: ProviderAdmissionBinding | null;
  release: ProviderAdmissionReleaser;
  resolveRoute?: ProviderAdmissionRouteResolver;
  cleanupPolicy?: ProviderAdmissionCleanupPolicy;
  // Without creation a missing directory is an empty journal.
  create: boolean;
}

export interface AdmitProviderRequest {
  owner: ProviderAdmissionRequestOwner;
  requestKind: ProviderAdmissionRequestKind;
  registration: ProviderAdmissionRegistration;
  newRequestId(): string;
  // The caller's admission wait; it bounds waiting behind a sibling admission.
  signal: AbortSignal | null;
}

const RECORD_NAME = /^[0-9a-f]{64}\.json$/;
const TEMPORARY_NAME = /^[0-9a-f]{64}\.[0-9a-f-]{36}\.tmp$/;
const SETTLED_DIRECTORY = "settled";
const MAX_RECORD_BYTES = 64 * 1024;

export class ProviderAdmissionJournal {
  // Unsettled records only; settled ones leave the index after their durable write.
  private readonly records = new Map<string, ProviderAdmissionRecord>();
  private readonly lanes = new Map<string, Set<string>>();
  // Owned by a running operation or a launched runtime of this daemon.
  private readonly live = new Set<string>();
  // Admissions still deciding; a sibling in the same lane waits for them.
  private readonly inFlight = new Map<string, { done: Promise<void>; finish(): void }>();
  // A terminal reply this daemon could not record; never released in this run.
  private readonly pinned = new Set<string>();
  // Identity conflicts latched in this run, including ones whose write failed.
  private readonly conflicted = new Set<string>();
  // Every settled request ID, loaded once and extended by each settlement.
  private readonly terminal = new Set<string>();
  // An intent write whose outcome could not be established. Until a restart
  // loads the directory, no new request is admitted.
  private uncertainWrite: string | null = null;
  private readonly laneLocks = new Map<string, Promise<void>>();
  private readonly attempts = new Map<string, Promise<ProviderAdmissionSettlementResult>>();
  private readonly lastAdmissionAttempt = new Map<string, number>();
  private readonly retries = new Map<string, Promise<void>>();
  private readonly recoveryRequired = new Set<string>();
  private readonly stopController = new AbortController();
  private mutation: Promise<void> = Promise.resolve();
  private pendingMutations = 0;
  private stopping = false;

  private constructor(
    readonly directory: string,
    readonly binding: ProviderAdmissionBinding | null,
    private readonly release: ProviderAdmissionReleaser,
    private readonly resolveRoute: ProviderAdmissionRouteResolver,
    private readonly cleanupPolicy: ProviderAdmissionCleanupPolicy,
  ) {}

  static async open(options: OpenProviderAdmissionJournal): Promise<ProviderAdmissionJournal> {
    const journal = new ProviderAdmissionJournal(
      path.resolve(options.directory),
      options.binding ? bindingSchema.parse(options.binding) : null,
      options.release,
      options.resolveRoute ?? resolveProviderAdmissionRoute,
      options.cleanupPolicy ?? defaultProviderAdmissionCleanupPolicy,
    );
    if (options.create) {
      await ensurePrivateDirectory(journal.directory);
      await ensurePrivateDirectory(path.join(journal.directory, SETTLED_DIRECTORY));
    }
    const loaded = await loadRecords(journal.directory, "repair");
    for (const record of loaded.records) journal.index(record);
    for (const requestId of loaded.terminal) journal.terminal.add(requestId);
    return journal;
  }

  // Read-only view for offline tools. Nothing is created or repaired. The
  // inventory and every file identity are pinned before and after the read, so
  // a concurrent writer yields an error instead of a false clear. Separate
  // reads are still not one atomic snapshot; a clear result is only meaningful
  // while no daemon or tool can write the journal.
  static async inspect(directory: string): Promise<ProviderAdmissionJournalSnapshot> {
    const resolved = path.resolve(directory);
    try {
      const before = await inventory(resolved);
      const { records } = await loadRecords(resolved, "read-only");
      const after = await inventory(resolved);
      if (before !== after)
        throw new ProviderAdmissionJournalError("changed", "journal changed during inspection");
      return {
        directory: resolved,
        error: null,
        unresolved: records.map((record) => summarize(record, false, false)),
      };
    } catch (error) {
      return { directory: resolved, error: errorText(error), unresolved: [] };
    }
  }

  status(): ProviderAdmissionJournalSnapshot {
    return {
      directory: this.directory,
      error: this.uncertainWrite,
      unresolved: [...this.records.values()].map((record) =>
        summarize(
          record,
          this.live.has(record.requestId),
          this.recoveryRequired.has(record.requestId),
        ),
      ),
    };
  }

  isStopping(): boolean {
    return this.stopping;
  }

  hasUnresolved(): boolean {
    return this.records.size > 0;
  }

  // No record, admission, settlement attempt or retry remains in this process.
  isQuiescent(): boolean {
    return (
      this.records.size === 0 &&
      this.laneLocks.size === 0 &&
      this.pendingMutations === 0 &&
      this.inFlight.size === 0 &&
      this.attempts.size === 0 &&
      this.retries.size === 0
    );
  }

  // Latches an identity conflict reported after this daemon's request was held.
  // A failed write still latches in memory and pins the record for this run; a
  // restart then sees only the admitting intent if the reply was not persisted.
  async markIdentityConflict(requestId: string, detail: string): Promise<void> {
    this.conflicted.add(requestId);
    this.pinned.add(requestId);
    this.finishDeciding(requestId);
    await this.transition(requestId, ["admitting"], (current) => ({
      ...current,
      lastFailure: failure("admit", detail),
    }));
    this.pinned.delete(requestId);
  }

  get(requestId: string): ProviderAdmissionRecord | null {
    return this.records.get(requestId) ?? null;
  }

  // Refuses new requests synchronously. Cleanup continues.
  fence(): void {
    this.stopping = true;
    this.stopController.abort("provider admissions stopping");
  }

  // Checks the owner lane and persists the new intent as one step per lane, so
  // no concurrent request can slip between the check and the write.
  //
  // A sibling admission still deciding is waited for. Afterwards only a live
  // launchable record (a launched component this daemon still owns) may stay
  // beside the new request: every admitting, withdrawing or closed-but-unsettled
  // predecessor gets one rate-limited settlement attempt and otherwise refuses.
  admit(input: AdmitProviderRequest): Promise<string> {
    const owner = ownerSchema.parse(input.owner);
    const registration = providerAdmissionRegistrationSchema.parse(input.registration);
    return this.withLane(laneKey(owner, input.requestKind), async () => {
      const binding = this.requireAccepting();
      const route = await this.currentRoute(binding.helper);
      if (route.mismatch) throw new ProviderAdmissionJournalError("route_changed", route.mismatch);
      if (
        registration.executionRoot !== binding.executionRoot ||
        registration.consumerEpoch !== binding.epoch ||
        registration.coverageManifestDigest !== binding.coverageManifestDigest ||
        registration.linuxBootId !== binding.linuxBootId
      ) {
        throw new ProviderAdmissionJournalError("registration_mismatch", "owner registration");
      }

      for (;;) {
        const deciding = this.laneRecords(owner, input.requestKind)
          .map((record) => this.inFlight.get(record.requestId)?.done)
          .filter((done): done is Promise<void> => done !== undefined);
        if (deciding.length === 0) break;
        await waitFor(Promise.all(deciding), input.signal);
      }
      for (const record of this.blockingRecords(owner, input.requestKind)) {
        if (await this.retryForAdmission(record.requestId)) continue;
        throw new ProviderAdmissionJournalError("predecessor_unsettled", record.requestId, {
          record: this.records.get(record.requestId) ?? record,
        });
      }

      this.requireAccepting();
      const requestId = input.newRequestId();
      await this.begin({ requestId, requestKind: input.requestKind, owner, registration });
      return requestId;
    });
  }

  // Durable before a launch ticket escapes; afterwards a launch may have happened.
  async markLaunchable(requestId: string): Promise<void> {
    await this.transition(requestId, ["admitting"], (record) => ({
      ...record,
      state: "launchable",
    }));
    this.finishDeciding(requestId);
  }

  // Terminal without a release: a first-poll refusal, a request that never
  // reached the helper, or an acquired worker permit.
  settleWithoutRelease(
    requestId: string,
    outcome: "refused" | "not-sent" | "permit-acquired",
    detail: string,
  ): Promise<void> {
    return this.mutate(async () => {
      const record = this.records.get(requestId);
      if (!record || record.state !== "admitting")
        throw new ProviderAdmissionJournalError("transition_refused", requestId);
      await this.persistSettled(record, outcome, detail);
    });
  }

  // The owning operation ended. Its record, if unsettled, now fences the lane.
  releaseLive(requestId: string): void {
    this.finishDeciding(requestId);
    if (!this.pinned.has(requestId)) this.live.delete(requestId);
  }

  // A terminal reply this daemon could not record. Releasing the ID could touch
  // a foreign request, so nothing in this run settles it, and it fences its
  // lane. The reply is lost with this daemon: a restart sees only an admitting
  // intent and withdraws it by exact ID, which is not proven safe if the helper
  // had named a foreign holder of that ID.
  keepLive(requestId: string): void {
    this.finishDeciding(requestId);
    if (!this.records.has(requestId)) return;
    this.pinned.add(requestId);
  }

  // Abandons a request that no ticket may use: persists withdrawing, then asks
  // for an exact release. A failed release schedules bounded retries.
  async withdraw(requestId: string, reason: string): Promise<ProviderAdmissionSettlementResult> {
    const record = this.records.get(requestId);
    if (!record) return { outcome: "settled" };
    if (this.isConflicted(record)) return identityConflict();
    if (record.state !== "withdrawing") {
      try {
        await this.transition(requestId, ["admitting", "launchable"], (current) => ({
          ...current,
          state: "withdrawing",
          lastFailure: failure("withdraw", reason),
        }));
      } catch (error) {
        // Without durable withdrawal intent the release waits for reconciliation.
        this.finishDeciding(requestId);
        return { outcome: "failed", message: errorText(error), error };
      }
    }
    this.finishDeciding(requestId);
    return this.attemptSettlement(requestId);
  }

  // One exact-ID settlement attempt for a request no operation owns. Offline
  // tools call this under the daemon's PID lock; an admitting record is
  // withdrawn, a launchable one is only asked about and stays launchable unless
  // the helper releases it.
  settleExact(requestId: string): Promise<ProviderAdmissionSettlementResult> {
    if (this.live.has(requestId))
      return Promise.resolve({ outcome: "retained", message: "request is live in this daemon" });
    return this.attemptSettlement(requestId);
  }

  // Physical closure of a launched runtime: ask the helper to settle the exact
  // ID. retained means closure is not established and the record stays.
  closePhysical(requestId: string): Promise<ProviderAdmissionSettlementResult> {
    if (this.pinned.has(requestId)) return this.attemptSettlement(requestId);
    this.live.delete(requestId);
    return this.attemptSettlement(requestId);
  }

  // Settles every unsettled record no running operation owns, one bounded
  // attempt each, and returns what remains in scope. Live requests are never
  // withdrawn here.
  async reconcile(
    owner?: ProviderAdmissionRequestOwner,
  ): Promise<ProviderAdmissionUnresolvedRequest[]> {
    const inScope = (record: ProviderAdmissionRecord) =>
      !owner || (record.owner.kind === owner.kind && record.owner.id === owner.id);
    const pending = [...this.records.values()].filter(
      (record) => inScope(record) && !this.live.has(record.requestId),
    );
    await Promise.all(pending.map((record) => this.attemptSettlement(record.requestId)));
    return this.status().unresolved.filter((request) =>
      inScope(this.records.get(request.requestId)!),
    );
  }

  // Fences new requests at once, then waits a bounded time for cleanup already
  // running. Unresolved records stay on disk for the next start.
  async stop(deadlineMs: number): Promise<void> {
    this.fence();
    const timer = new AbortController();
    const expired = sleepFor(deadlineMs, "expired" as const, { signal: timer.signal }).catch(
      () => "expired" as const,
    );
    try {
      // Cleanup started while draining, such as a runtime closing, is awaited too.
      while (this.attempts.size > 0 || this.retries.size > 0) {
        const pending = [...this.attempts.values(), ...this.retries.values()];
        const drained = Promise.allSettled(pending).then(() => "drained" as const);
        if ((await Promise.race([drained, expired])) === "expired") return;
      }
    } finally {
      timer.abort();
    }
  }

  private isConflicted(record: ProviderAdmissionRecord): boolean {
    return this.conflicted.has(record.requestId) || record.lastFailure?.operation === "admit";
  }

  private requireAccepting(): ProviderAdmissionBinding {
    if (this.stopping) throw new ProviderAdmissionJournalError("stopping", "no new requests");
    if (this.uncertainWrite)
      throw new ProviderAdmissionJournalError("write_uncertain", this.uncertainWrite);
    if (!this.binding) throw new ProviderAdmissionJournalError("unbound", "helper unresolved");
    return this.binding;
  }

  private async begin(input: {
    requestId: string;
    requestKind: ProviderAdmissionRequestKind;
    owner: ProviderAdmissionRequestOwner;
    registration: ProviderAdmissionRegistration;
  }): Promise<void> {
    await this.mutate(async () => {
      if (this.records.has(input.requestId))
        throw new ProviderAdmissionJournalError("duplicate", input.requestId);
      // Terminal evidence for the same ID, under any owner, is never reused.
      if (this.terminal.has(input.requestId))
        throw new ProviderAdmissionJournalError("duplicate", `${input.requestId} is settled`);
      const now = new Date().toISOString();
      const record = recordSchema.parse({
        schema: 1,
        requestId: input.requestId,
        requestKind: input.requestKind,
        owner: input.owner,
        binding: this.binding,
        registration: input.registration,
        state: "admitting",
        createdAt: now,
        updatedAt: now,
        lastFailure: null,
        settlement: null,
      });
      try {
        await writeRecord(this.directory, record, true);
      } catch (error) {
        await this.fenceUncertainIntent(record, error);
        throw error;
      }
      this.index(record);
      this.live.add(record.requestId);
      let finish = (): void => undefined;
      const done = new Promise<void>((resolve) => {
        finish = () => resolve();
      });
      this.inFlight.set(record.requestId, { done, finish });
    });
  }

  // The link may have committed before a later step failed. A committed intent
  // is kept as an unowned admitting record, which fences its lane until an
  // exact-ID withdrawal settles it; no helper call has happened for it. When
  // even its presence is unknown, the whole journal refuses new requests.
  private async fenceUncertainIntent(record: ProviderAdmissionRecord, error: unknown) {
    try {
      if (!(await exists(path.join(this.directory, recordName(record))))) return;
      this.index({ ...record, lastFailure: failure("write", errorText(error)) });
    } catch (checkError) {
      this.uncertainWrite = `intent ${record.requestId} may be committed: ${errorText(checkError)}`;
    }
  }

  private laneRecords(
    owner: ProviderAdmissionRequestOwner,
    requestKind: ProviderAdmissionRequestKind,
  ): ProviderAdmissionRecord[] {
    const ids = this.lanes.get(laneKey(owner, requestKind)) ?? new Set<string>();
    return [...ids]
      .map((id) => this.records.get(id))
      .filter((record): record is ProviderAdmissionRecord => record !== undefined);
  }

  private blockingRecords(
    owner: ProviderAdmissionRequestOwner,
    requestKind: ProviderAdmissionRequestKind,
  ): ProviderAdmissionRecord[] {
    return this.laneRecords(owner, requestKind).filter(
      (record) =>
        !(record.state === "launchable" && this.live.has(record.requestId)) ||
        this.pinned.has(record.requestId),
    );
  }

  // Joins a running attempt, or starts one when the rate limit allows.
  private async retryForAdmission(requestId: string): Promise<boolean> {
    const lastAttempt = this.lastAdmissionAttempt.get(requestId);
    const now = this.cleanupPolicy.now();
    if (
      !this.attempts.has(requestId) &&
      lastAttempt !== undefined &&
      now - lastAttempt < this.cleanupPolicy.minAdmissionRetryMs
    ) {
      return false;
    }
    this.lastAdmissionAttempt.set(requestId, now);
    const result = this.live.has(requestId)
      ? (this.attempts.get(requestId) ?? Promise.resolve(null))
      : this.attemptSettlement(requestId);
    return (await result)?.outcome === "settled";
  }

  private finishDeciding(requestId: string): void {
    this.inFlight.get(requestId)?.finish();
    this.inFlight.delete(requestId);
  }

  // One release in flight per request; later triggers join it. Every outcome
  // except an exact released reply leaves the record and its fence in place.
  private attemptSettlement(requestId: string): Promise<ProviderAdmissionSettlementResult> {
    const existing = this.attempts.get(requestId);
    if (existing) return existing;
    const attempt = this.settleOnce(requestId).then((result) => {
      if (this.attempts.get(requestId) === attempt) this.attempts.delete(requestId);
      // A helper or write failure may be transient; retained and unroutable are not.
      if (result.outcome === "failed") this.scheduleRetries(requestId);
      return result;
    });
    this.attempts.set(requestId, attempt);
    return attempt;
  }

  private async settleOnce(requestId: string): Promise<ProviderAdmissionSettlementResult> {
    const record = this.records.get(requestId);
    if (!record) return { outcome: "settled" };
    if (this.isConflicted(record)) return identityConflict();
    if (this.pinned.has(requestId))
      return { outcome: "unroutable", message: "terminal reply was not recorded; restart settles" };

    let route: { mismatch: string | null };
    try {
      route = await this.currentRoute(record.binding.helper, record.binding);
    } catch (error) {
      const message = `helper route unavailable: ${errorText(error)}`;
      await this.recordFailure(requestId, "route", message);
      return { outcome: "failed", message, error };
    }
    if (route.mismatch) {
      await this.recordFailure(requestId, "route", route.mismatch);
      return { outcome: "unroutable", message: route.mismatch };
    }

    let status: ProviderAdmissionReleaseStatus;
    try {
      // An admitting record no operation owns is withdrawn, never resumed.
      if (record.state === "admitting") {
        await this.transition(requestId, ["admitting"], (current) => ({
          ...current,
          state: "withdrawing",
        }));
      }
      status = await this.release(this.records.get(requestId) ?? record);
    } catch (error) {
      const message = errorText(error);
      await this.recordFailure(requestId, "release", message);
      return { outcome: "failed", message, error };
    }
    if (status === "retained") {
      const message = "helper retained the request: physical runtime closure is not established";
      await this.recordFailure(requestId, "release", message);
      return { outcome: "retained", message };
    }
    try {
      await this.mutate(async () => {
        const current = this.records.get(requestId);
        if (current) await this.persistSettled(current, "released", "exact-ID release");
      });
    } catch (error) {
      // The helper settled the request but this daemon could not record it; a
      // later release of the same ID repeats safely.
      return { outcome: "failed", message: errorText(error), error };
    }
    return { outcome: "settled" };
  }

  // Resolves the helper's route now and compares it with the expected binding.
  private async currentRoute(
    helper: string,
    expected: ProviderAdmissionBinding | null = this.binding,
  ): Promise<{ mismatch: string | null }> {
    const route = await this.resolveRoute(helper);
    if (!expected) return { mismatch: "no expected helper binding" };
    const changed = (
      ["helperRealPath", "helperSha256", "helperWorkspace", "lockPath", "hostId"] as const
    ).filter((field) => route[field] !== expected[field]);
    return {
      mismatch: changed.length === 0 ? null : `helper route changed: ${changed.join(", ")}`,
    };
  }

  private scheduleRetries(requestId: string): void {
    if (this.retries.has(requestId) || this.stopping) return;
    const retry = (async () => {
      for (let attempt = 1; attempt < this.cleanupPolicy.attempts; attempt++) {
        try {
          await this.cleanupPolicy.sleep(
            this.cleanupPolicy.backoffMs * 2 ** (attempt - 1),
            this.stopController.signal,
          );
        } catch {
          return;
        }
        if (!this.records.has(requestId)) return;
        const result = await this.attemptSettlement(requestId);
        if (result.outcome !== "failed") return;
      }
      if (this.records.has(requestId)) this.recoveryRequired.add(requestId);
    })();
    this.retries.set(requestId, retry);
    void retry.finally(() => this.retries.delete(requestId));
  }

  private async recordFailure(
    requestId: string,
    operation: ProviderAdmissionFailureEvidence["operation"],
    message: string,
  ): Promise<void> {
    try {
      await this.transition(requestId, ["admitting", "launchable", "withdrawing"], (current) => ({
        ...current,
        lastFailure: failure(operation, message),
      }));
    } catch {
      // transition() already kept the failure in memory; the record still fences.
    }
  }

  // A failed write leaves the state unchanged and the failure visible in memory,
  // so the record keeps fencing even when disk evidence could not be updated.
  private transition(
    requestId: string,
    from: ProviderAdmissionRecordState[],
    update: (record: ProviderAdmissionRecord) => ProviderAdmissionRecord,
  ): Promise<void> {
    return this.mutate(async () => {
      const record = this.records.get(requestId);
      // Late callbacks touch only their exact request in an expected state.
      if (!record || !from.includes(record.state))
        throw new ProviderAdmissionJournalError("transition_refused", requestId);
      const next = recordSchema.parse({ ...update(record), updatedAt: new Date().toISOString() });
      try {
        await writeRecord(this.directory, next, false);
      } catch (error) {
        this.records.set(requestId, { ...record, lastFailure: failure("write", errorText(error)) });
        throw error;
      }
      this.records.set(requestId, next);
    });
  }

  // The settled write is the authority; the owner fence clears only after it.
  // Moving into settled/ keeps the active directory small and never replaces
  // earlier evidence.
  private async persistSettled(
    record: ProviderAdmissionRecord,
    outcome: z.infer<typeof settlementSchema>["outcome"],
    detail: string,
  ): Promise<void> {
    const now = new Date().toISOString();
    const settled = recordSchema.parse({
      ...record,
      state: "settled",
      updatedAt: now,
      settlement: { at: now, outcome, detail: detail.slice(0, 4096) },
    });
    try {
      await writeRecord(this.directory, settled, false);
    } catch (error) {
      this.records.set(record.requestId, {
        ...record,
        lastFailure: failure("write", errorText(error)),
      });
      throw error;
    }
    this.unindex(settled);
    this.terminal.add(settled.requestId);
    try {
      await moveSettled(this.directory, recordName(settled));
    } catch {
      // The next load completes the move; the settled write already decided it.
    }
  }

  private index(record: ProviderAdmissionRecord): void {
    if (this.records.has(record.requestId))
      throw new ProviderAdmissionJournalError("ambiguous", `duplicate ${record.requestId}`);
    this.records.set(record.requestId, record);
    const key = laneKey(record.owner, record.requestKind);
    const lane = this.lanes.get(key) ?? new Set<string>();
    lane.add(record.requestId);
    this.lanes.set(key, lane);
  }

  private unindex(record: ProviderAdmissionRecord): void {
    this.finishDeciding(record.requestId);
    this.records.delete(record.requestId);
    this.live.delete(record.requestId);
    this.pinned.delete(record.requestId);
    this.recoveryRequired.delete(record.requestId);
    this.lastAdmissionAttempt.delete(record.requestId);
    const key = laneKey(record.owner, record.requestKind);
    const lane = this.lanes.get(key);
    lane?.delete(record.requestId);
    if (lane?.size === 0) this.lanes.delete(key);
  }

  private withLane<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const next = (this.laneLocks.get(key) ?? Promise.resolve()).then(operation);
    const settled = next.then(
      () => undefined,
      () => undefined,
    );
    this.laneLocks.set(key, settled);
    void settled.then(() => {
      if (this.laneLocks.get(key) === settled) this.laneLocks.delete(key);
      return undefined;
    });
    return next;
  }

  private mutate<T>(operation: () => Promise<T>): Promise<T> {
    // Count queued and running writes, including the interval before indexing
    // an intent and the terminal move after its record leaves the active index.
    this.pendingMutations++;
    const next = this.mutation.then(operation).finally(() => {
      this.pendingMutations--;
    });
    this.mutation = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }
}

export function parseProviderAdmissionRequestOwner(owner: unknown): ProviderAdmissionRequestOwner {
  return ownerSchema.parse(owner);
}

export function parseProviderAdmissionBinding(binding: unknown): ProviderAdmissionBinding {
  return bindingSchema.parse(binding);
}

async function waitFor(promise: Promise<unknown>, signal: AbortSignal | null): Promise<void> {
  if (!signal) {
    await promise;
    return;
  }
  signal.throwIfAborted();
  let onAbort = () => undefined as void;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason ?? new Error("canceled"));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    await Promise.race([promise, aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

function identityConflict(): ProviderAdmissionSettlementResult {
  return {
    outcome: "unroutable",
    message: "helper reported an identity conflict; release needs an owned authority",
  };
}

function summarize(
  record: ProviderAdmissionRecord,
  live: boolean,
  recoveryRequired: boolean,
): ProviderAdmissionUnresolvedRequest {
  return {
    requestId: record.requestId,
    requestKind: record.requestKind,
    owner: { ...record.owner },
    state: record.state,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    lastFailure: record.lastFailure ? { ...record.lastFailure } : null,
    live,
    recoveryRequired,
  };
}

function laneKey(owner: ProviderAdmissionRequestOwner, kind: ProviderAdmissionRequestKind): string {
  return JSON.stringify([owner.kind, owner.id, kind]);
}

function recordName(record: ProviderAdmissionRecord): string {
  const identity = JSON.stringify([
    record.owner.kind,
    record.owner.id,
    record.requestKind,
    record.requestId,
  ]);
  return `${createHash("sha256").update(identity).digest("hex")}.json`;
}

function failure(
  operation: ProviderAdmissionFailureEvidence["operation"],
  message: string,
): ProviderAdmissionFailureEvidence {
  return { at: new Date().toISOString(), operation, message: message.slice(0, 4096) };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorCode(error: unknown): string | undefined {
  return error instanceof Error && "code" in error ? String(error.code) : undefined;
}

async function exists(file: string): Promise<boolean> {
  try {
    await lstat(file);
    return true;
  } catch (error) {
    if (errorCode(error) === "ENOENT") return false;
    throw error;
  }
}

function isPosix(): boolean {
  return process.platform !== "win32";
}

function isPrivate(metadata: { mode: number; uid: number }): boolean {
  return !isPosix() || ((metadata.mode & 0o077) === 0 && metadata.uid === process.getuid?.());
}

async function syncDirectory(directory: string): Promise<void> {
  if (!isPosix()) return;
  const handle = await open(directory, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

// Creates each missing level privately and syncs it and its parent, so a new
// directory entry survives an OS crash before the first record does.
async function ensurePrivateDirectory(directory: string): Promise<void> {
  const missing: string[] = [];
  let current = directory;
  while (!(await exists(current))) {
    missing.unshift(current);
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  for (const level of missing) {
    try {
      await mkdir(level, { mode: 0o700 });
    } catch (error) {
      if (errorCode(error) !== "EEXIST") throw error;
    }
    await syncDirectory(level);
    await syncDirectory(path.dirname(level));
  }
  await checkPrivateDirectory(directory);
}

async function checkPrivateDirectory(directory: string): Promise<void> {
  const metadata = await lstat(directory);
  if (!metadata.isDirectory() || !isPrivate(metadata))
    throw new ProviderAdmissionJournalError("not_private", directory);
}

// Temporary file, file sync, then an exclusive link for a new record or an
// atomic rename for an update, then a directory sync.
async function writeRecord(
  directory: string,
  record: ProviderAdmissionRecord,
  exclusive: boolean,
): Promise<void> {
  const name = recordName(record);
  const destination = path.join(directory, name);
  const temporary = path.join(directory, `${name.slice(0, 64)}.${randomUUID()}.tmp`);
  try {
    const file = await open(temporary, "wx", 0o600);
    try {
      await file.writeFile(JSON.stringify(record));
      await file.sync();
    } finally {
      await file.close();
    }
    if (exclusive) {
      await link(temporary, destination);
      await unlink(temporary);
    } else {
      await rename(temporary, destination);
    }
    await syncDirectory(directory);
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw new ProviderAdmissionJournalError("write_failed", record.requestId, { cause: error });
  }
}

// Link into settled/ (refusing an existing entry), then unlink the active name.
// A crash between the two leaves one inode under both names; load completes it.
async function moveSettled(directory: string, name: string): Promise<void> {
  const settled = path.join(directory, SETTLED_DIRECTORY);
  await link(path.join(directory, name), path.join(settled, name));
  await syncDirectory(settled);
  await unlink(path.join(directory, name));
  await syncDirectory(directory);
}

// Names and identities of every entry, including settled/, as one string.
async function inventory(directory: string): Promise<string> {
  const describe = async (folder: string) => {
    let names: string[];
    try {
      names = (await readdir(folder)).sort();
    } catch (error) {
      if (errorCode(error) === "ENOENT") return [];
      throw error;
    }
    return Promise.all(
      names.map(async (name) => {
        const metadata = await lstat(path.join(folder, name), { bigint: true });
        return [name, `${metadata.ino}:${metadata.size}:${metadata.mtimeNs}:${metadata.ctimeNs}`];
      }),
    );
  };
  return JSON.stringify([
    await describe(directory),
    await describe(path.join(directory, SETTLED_DIRECTORY)),
  ]);
}

// Every active entry must be a private, single-link, schema-valid record under
// its own deterministic name or a private temporary file; settled/ may hold
// only private record files. Anything else fails the whole load closed.
interface LoadedJournal {
  // Unsettled records, indexed by the journal.
  records: ProviderAdmissionRecord[];
  // Every settled request ID, whatever its owner. An ID is never admitted twice.
  terminal: Set<string>;
}

// Every entry must be a private, schema-valid record under its own
// deterministic name, or a private temporary file. settled/ holds only settled
// records. A file may have a second link only to its exact twin from an
// interrupted write or move. Anything else, including a request ID that appears
// twice anywhere in active or terminal history, fails the whole load closed.
async function loadRecords(
  directory: string,
  mode: "repair" | "read-only",
): Promise<LoadedJournal> {
  let entries: string[];
  try {
    await checkPrivateDirectory(directory);
    entries = (await readdir(directory)).sort();
  } catch (error) {
    if (errorCode(error) === "ENOENT") return { records: [], terminal: new Set() };
    throw error;
  }
  if (!entries.includes(SETTLED_DIRECTORY) && mode === "repair" && entries.length > 0)
    throw new ProviderAdmissionJournalError("unexpected_entry", "settled directory is missing");

  const temporaryLinks = await temporaryEntries(directory, entries, mode);
  const active = await activeEntries(directory, entries);
  const terminal = entries.includes(SETTLED_DIRECTORY)
    ? await terminalHistory(path.join(directory, SETTLED_DIRECTORY), active)
    : new Map<string, string>();
  const terminalIds = new Set(terminal.values());

  let repaired = temporaryLinks.size > 0 && mode === "repair";
  const records: ProviderAdmissionRecord[] = [];
  const seen = new Set<string>();
  for (const [entry, metadata] of active) {
    const file = path.join(directory, entry);
    // A crash inside moveSettled leaves the same inode under both names.
    if (terminal.has(entry)) {
      if (mode === "repair") await unlink(file);
      repaired ||= mode === "repair";
      continue;
    }
    const twin = mode === "read-only" && temporaryLinks.has(`${metadata.dev}:${metadata.ino}`);
    const record = await readNamedRecord(file, entry, twin ? 2 : 1);
    if (seen.has(record.requestId) || terminalIds.has(record.requestId))
      throw new ProviderAdmissionJournalError("ambiguous", `duplicate ${record.requestId}`);
    seen.add(record.requestId);
    // A crash after the settled write but before the move leaves it here.
    if (record.state === "settled") {
      if (mode === "repair") await moveSettled(directory, entry);
      terminalIds.add(record.requestId);
      continue;
    }
    records.push(record);
  }
  if (repaired) await syncDirectory(directory);
  return { records, terminal: terminalIds };
}

// Active record names and their file identities; any other name fails closed.
async function activeEntries(directory: string, entries: string[]): Promise<Map<string, Stats>> {
  const active = new Map<string, Stats>();
  for (const entry of entries) {
    if (entry === SETTLED_DIRECTORY || TEMPORARY_NAME.test(entry)) continue;
    if (!RECORD_NAME.test(entry))
      throw new ProviderAdmissionJournalError("unexpected_entry", entry);
    active.set(entry, await lstat(path.join(directory, entry)));
  }
  return active;
}

// A temporary file never became a record; the committed file is authoritative.
// Returns the identities of the temporary files a committed record may share
// after a crash between its link and the temporary unlink.
async function temporaryEntries(
  directory: string,
  entries: string[],
  mode: "repair" | "read-only",
): Promise<Set<string>> {
  const links = new Set<string>();
  for (const entry of entries.filter((name) => TEMPORARY_NAME.test(name))) {
    const file = path.join(directory, entry);
    const metadata = await lstat(file);
    if (!metadata.isFile() || !isPrivate(metadata))
      throw new ProviderAdmissionJournalError("unexpected_entry", entry);
    links.add(`${metadata.dev}:${metadata.ino}`);
    if (mode === "repair") await unlink(file);
  }
  return links;
}

// Validates every settled record and maps each file name to its request ID.
async function terminalHistory(
  settledDirectory: string,
  active: Map<string, Stats>,
): Promise<Map<string, string>> {
  await checkPrivateDirectory(settledDirectory);
  const terminal = new Map<string, string>();
  const ids = new Set<string>();
  for (const name of (await readdir(settledDirectory)).sort()) {
    if (!RECORD_NAME.test(name))
      throw new ProviderAdmissionJournalError("unexpected_entry", `settled/${name}`);
    const file = path.join(settledDirectory, name);
    const metadata = await lstat(file);
    const twin = active.get(name);
    const sameInode = twin !== undefined && twin.ino === metadata.ino && twin.dev === metadata.dev;
    if (twin && !sameInode)
      throw new ProviderAdmissionJournalError("ambiguous", `${name} is active and settled`);
    const record = await readNamedRecord(file, name, sameInode ? 2 : 1);
    if (record.state !== "settled")
      throw new ProviderAdmissionJournalError("invalid", `settled/${name} is not settled`);
    if (ids.has(record.requestId))
      throw new ProviderAdmissionJournalError("ambiguous", `duplicate ${record.requestId}`);
    ids.add(record.requestId);
    terminal.set(name, record.requestId);
  }
  return terminal;
}

// A record must sit under the deterministic name of its own identity.
async function readNamedRecord(
  file: string,
  name: string,
  links: 1 | 2,
): Promise<ProviderAdmissionRecord> {
  const record = await readRecord(file, links);
  if (recordName(record) !== name) throw new ProviderAdmissionJournalError("name_mismatch", name);
  return record;
}

async function readRecord(file: string, links: 1 | 2): Promise<ProviderAdmissionRecord> {
  const metadata = await lstat(file);
  if (!metadata.isFile() || metadata.nlink !== links || !isPrivate(metadata))
    throw new ProviderAdmissionJournalError("not_private", file);
  if (metadata.size > MAX_RECORD_BYTES) throw new ProviderAdmissionJournalError("too_large", file);
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    throw new ProviderAdmissionJournalError("corrupt", file, { cause: error });
  }
  const record = recordSchema.safeParse(parsed);
  if (!record.success) throw new ProviderAdmissionJournalError("invalid", file);
  return record.data;
}
