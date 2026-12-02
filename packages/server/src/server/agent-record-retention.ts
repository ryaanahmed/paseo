import { createHash } from "node:crypto";
import { lstat, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { AgentExecution } from "@getpaseo/protocol/agent-execution";
import { PARENT_AGENT_ID_LABEL, PARENT_SERVER_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import { z } from "zod";

export const DURABLE_COMPLETION_PLUGIN_ID = "durable-completion";
export const COMPLETION_WATCH_RPC = "completion.watch";

// The worker can reconcile a restart hours later, and the plugin revisits
// recent failures for a day. Leave a week for delayed observation.
export const AGENT_RECORD_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export function recordKey(agentId: string, id: string): string {
  return createHash("sha256")
    .update(JSON.stringify([agentId, id]))
    .digest("hex");
}

function isOld(timestamp: string | undefined | null, cutoff: number): boolean {
  return Boolean(timestamp && Date.parse(timestamp) <= cutoff);
}

export function hasAgentPreservationLabels(labels: Record<string, string>): boolean {
  return Object.keys(labels).some(
    (label) => label !== PARENT_AGENT_ID_LABEL && label !== PARENT_SERVER_ID_LABEL,
  );
}

export function canExpireAgent(
  agent: {
    archivedAt?: string | null;
    updatedAt: string;
    persistence?: unknown;
    resumeOnStartup?: boolean;
    lastStatus: string;
    labels: Record<string, string>;
  } | null,
  cutoff: number,
): boolean {
  if (!agent) return true;
  return (
    isOld(agent.archivedAt, cutoff) &&
    isOld(agent.updatedAt, cutoff) &&
    !agent.persistence &&
    !agent.resumeOnStartup &&
    ["idle", "closed", "error"].includes(agent.lastStatus) &&
    !hasAgentPreservationLabels(agent.labels)
  );
}

function hasOutcome(execution: AgentExecution): boolean {
  return (
    ["completed", "canceled", "failed"].includes(execution.status) &&
    Number.isFinite(Date.parse(execution.finishedAt ?? ""))
  );
}

export function selectExpiredExecutions(
  records: Iterable<AgentExecution>,
  cutoff: number,
  pendingSubmissions: ReadonlySet<string> | null,
): Set<AgentExecution> {
  const unresolved = new Set<string>();
  const retained = new Set<string>();
  const submissions = new Set<string>();
  const ambiguous = new Set<string>();
  const latestStarts = new Map<string, string>();
  const candidates: { record: AgentExecution; submission: string | undefined }[] = [];
  for (const record of records) {
    // The historical restart reader can need the later turn until the return is persisted.
    if (!hasOutcome(record)) unresolved.add(record.agentId);
    const submission =
      record.clientMessageId === undefined
        ? undefined
        : recordKey(record.agentId, record.clientMessageId);
    if (submission) {
      if (submissions.has(submission)) ambiguous.add(submission);
      submissions.add(submission);
    }
    const latest = latestStarts.get(record.agentId);
    if (latest === undefined || latest.localeCompare(record.startedAt) < 0) {
      latestStarts.set(record.agentId, record.startedAt);
    }
    if (
      (!submission || (pendingSubmissions && !pendingSubmissions.has(submission))) &&
      hasOutcome(record) &&
      isOld(record.finishedAt, cutoff) &&
      isOld(record.updatedAt, cutoff) &&
      isOld(record.startedAt, cutoff)
    ) {
      candidates.push({ record, submission });
    } else {
      retained.add(record.agentId);
    }
  }
  // Age must never turn a conflicting submission or latest query into a different answer.
  for (const { record, submission } of candidates) {
    if (submission && ambiguous.has(submission)) retained.add(record.agentId);
  }
  return new Set(
    candidates
      .filter(
        ({ record, submission }) =>
          !unresolved.has(record.agentId) &&
          (!submission || !ambiguous.has(submission)) &&
          (!retained.has(record.agentId) || latestStarts.get(record.agentId) !== record.startedAt),
      )
      .map(({ record }) => record),
  );
}

// Read the durable-completion store's persisted identity and delivery state.
// This path also serves offline maintenance, when the plugin cannot answer RPCs.
export const CompletionSubmission = z.object({
  agentId: z.string().min(1).max(200),
  clientMessageId: z.string().min(1).max(200),
});

const CompletionWatch = CompletionSubmission.extend({
  id: z.string().regex(/^[a-zA-Z0-9._-]{1,128}$/),
  state: z.enum(["pending", "delivering", "delivered", "unknown", "blocked", "canceled"]),
});

export async function readPendingCompletionSubmissions(home: string): Promise<Set<string>> {
  const directory = path.join(home, "plugin-data", DURABLE_COMPLETION_PLUGIN_ID);
  const names = await readdir(directory, { withFileTypes: true }).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  });
  const files = names.filter(({ name }) => name.endsWith(".json"));
  const pending = new Set<string>();
  for (let start = 0; start < files.length; start += 32) {
    const watches = await Promise.all(
      files.slice(start, start + 32).map(async (entry) => {
        if (!entry.isFile()) throw new Error("Unexpected completion watch entry");
        const contents = await readFile(path.join(directory, entry.name), "utf8");
        const watch = CompletionWatch.parse(JSON.parse(contents));
        const hash = createHash("sha256").update(watch.id).digest("hex");
        if (entry.name !== `${hash}.json`) throw new Error("Completion watch identity mismatch");
        return watch;
      }),
    );
    for (const watch of watches) {
      if (watch.state === "pending" || watch.state === "delivering") {
        pending.add(recordKey(watch.agentId, watch.clientMessageId));
      }
    }
  }
  return pending;
}

const LegacyQueueRecord = z.object({
  agentId: z.string().min(1),
  clientMessageId: z.string().min(1),
  state: z.enum(["pending", "dispatching", "settled", "unknown", "blocked"]),
});

export async function readLegacyQueue(directory: string, cutoff: number) {
  const names = await readdir(directory, { withFileTypes: true }).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  });
  const files = names.filter(({ name }) => name.endsWith(".json"));
  const settled: { agentId: string; name: string; contents: string; mtimeMs: number }[] = [];
  const protectedAgents = new Set<string>();
  for (let start = 0; start < files.length; start += 32) {
    const batch = files.slice(start, start + 32);
    const reads = await Promise.all(
      batch.map(async (entry) => {
        if (!entry.isFile()) throw new Error("Unexpected legacy message queue entry");
        const file = path.join(directory, entry.name);
        const contents = await readFile(file, "utf8");
        const record = LegacyQueueRecord.parse(JSON.parse(contents));
        if (entry.name !== `${recordKey(record.agentId, record.clientMessageId)}.json`) {
          throw new Error("Legacy message queue record identity mismatch");
        }
        // The former queue schema did not store a settlement timestamp.
        const mtimeMs = record.state === "settled" ? (await lstat(file)).mtimeMs : undefined;
        return { record, name: entry.name, contents, mtimeMs };
      }),
    );
    for (const { record, name, contents, mtimeMs } of reads) {
      if (mtimeMs === undefined) {
        protectedAgents.add(record.agentId);
      } else if (mtimeMs <= cutoff) {
        settled.push({ agentId: record.agentId, name, contents, mtimeMs });
      }
    }
  }
  return { settled, protectedAgents };
}
