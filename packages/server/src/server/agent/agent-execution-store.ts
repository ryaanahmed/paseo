import { readdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import {
  AgentExecutionSchema,
  type AgentExecution,
  type AgentExecutionQuery,
} from "@getpaseo/protocol/agent-execution";
import { recordKey as key, selectExpiredExecutions } from "../agent-record-retention.js";
import { writeJsonFileAtomic } from "../atomic-file.js";

type ExecutionUpdate = Pick<AgentExecution, "status"> &
  Partial<Pick<AgentExecution, "providerSessionId" | "turnId" | "errorCode">>;

const STARTUP_READ_BATCH_SIZE = 32;

/** Execution evidence only. Keyed admission and project acceptance have separate owners. */
export class AgentExecutionStore {
  private readonly records = new Map<string, AgentExecution>();
  private readonly executionKeysByAgent = new Map<string, Set<string>>();
  private readonly submissions = new Map<string, string | null>();
  private initialized: Promise<void> | undefined;
  private mutation: Promise<void> = Promise.resolve();

  constructor(private readonly directory: string) {}

  initialize(): Promise<void> {
    this.initialized ??= this.load();
    return this.initialized;
  }

  async get(agentId: string, query: AgentExecutionQuery): Promise<AgentExecution | null> {
    await this.initialize();
    await this.mutation;
    if (query.kind === "latest") return this.latest(agentId);
    if (query.kind === "execution") {
      const record = this.records.get(key(agentId, query.executionId));
      return record ? { ...record } : null;
    }
    // A submission has one primary execution. Steers deliberately have no mapping here.
    const executionKey = this.submissions.get(key(agentId, query.clientMessageId));
    if (executionKey === null) throw new Error("agent_execution_submission_ambiguous");
    const record = executionKey ? this.records.get(executionKey) : undefined;
    return record ? { ...record } : null;
  }

  async latest(agentId: string): Promise<AgentExecution | null> {
    await this.initialize();
    await this.mutation;
    const records = this.recordsForAgent(agentId);
    records.sort((a, b) => a.startedAt.localeCompare(b.startedAt));
    const latest = records.at(-1);
    if (!latest || records.filter((record) => record.startedAt === latest.startedAt).length !== 1)
      return null;
    return { ...latest };
  }

  create(record: AgentExecution): Promise<void> {
    return this.mutate(async () => {
      const parsed = AgentExecutionSchema.parse(record);
      const id = key(parsed.agentId, parsed.executionId);
      if (this.records.has(id)) throw new Error("agent_execution_already_exists");
      await this.write(parsed);
      this.index(parsed);
    });
  }

  update(agentId: string, executionId: string, update: ExecutionUpdate): Promise<void> {
    return this.mutate(async () => {
      const id = key(agentId, executionId);
      const previous = this.records.get(id);
      if (!previous) throw new Error("agent_execution_not_found");
      // Late callbacks cannot rewrite a settled execution, including uncertain acceptance.
      if (previous.status !== "starting" && previous.status !== "running") return;
      const updatedAt = new Date().toISOString();
      const settled = ["completed", "failed", "canceled"].includes(update.status);
      const record = AgentExecutionSchema.parse({
        ...previous,
        ...update,
        updatedAt,
        ...(settled ? { finishedAt: updatedAt } : {}),
      });
      await this.write(record);
      this.records.set(id, record);
    });
  }

  private recordsForAgent(agentId: string): AgentExecution[] {
    return Array.from(this.executionKeysByAgent.get(agentId) ?? [], (id) => this.records.get(id)!);
  }

  async expire(
    cutoff: number,
    protectedAgents: ReadonlySet<string>,
    pendingSubmissions: ReadonlySet<string> | null,
    withInactiveAgent: (agentId: string, remove: () => Promise<void>) => Promise<void>,
  ): Promise<number> {
    await this.initialize();
    await this.mutation;
    const candidates = new Set<string>();
    for (const record of selectExpiredExecutions(
      this.records.values(),
      cutoff,
      pendingSubmissions,
    )) {
      if (!protectedAgents.has(record.agentId)) candidates.add(record.agentId);
    }

    let removed = 0;
    for (const agentId of candidates) {
      await withInactiveAgent(agentId, () =>
        this.mutate(async () => {
          const records = this.recordsForAgent(agentId);
          for (const record of selectExpiredExecutions(records, cutoff, pendingSubmissions)) {
            const id = key(agentId, record.executionId);
            await rm(path.join(this.directory, `${id}.json`), { force: true });
            if (record.clientMessageId) {
              this.submissions.delete(key(agentId, record.clientMessageId));
            }
            this.records.delete(id);
            const keys = this.executionKeysByAgent.get(agentId)!;
            keys.delete(id);
            if (keys.size === 0) this.executionKeysByAgent.delete(agentId);
            removed++;
          }
        }),
      );
    }
    return removed;
  }

  private mutate(operation: () => Promise<void>): Promise<void> {
    const result = this.mutation.then(async () => {
      await this.initialize();
      return operation();
    });
    this.mutation = result.catch(() => undefined);
    return result;
  }

  private async load(): Promise<void> {
    let names: string[];
    try {
      names = await readdir(this.directory);
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
      throw error;
    }
    // Overlap reads from large stores without queuing the entire directory at once.
    const recordNames = names.filter((name) => name.endsWith(".json"));
    for (let start = 0; start < recordNames.length; start += STARTUP_READ_BATCH_SIZE) {
      const batch = recordNames.slice(start, start + STARTUP_READ_BATCH_SIZE);
      const reads = await Promise.allSettled(
        batch.map((name) => readFile(path.join(this.directory, name), "utf8")),
      );
      for (const [index, name] of batch.entries()) {
        const read = reads[index];
        if (read.status === "rejected") throw read.reason;
        await this.loadRecord(name, read.value);
      }
    }
  }

  private async loadRecord(name: string, contents: string): Promise<void> {
    let record = AgentExecutionSchema.parse(JSON.parse(contents));
    if (name !== `${key(record.agentId, record.executionId)}.json`) {
      throw new Error("agent_execution_record_identity_mismatch");
    }
    // A previous daemon's running snapshot cannot prove how provider execution ended.
    if (record.status === "starting" || record.status === "running") {
      record = {
        ...record,
        status: "unknown",
        errorCode: "daemon_restarted",
        updatedAt: new Date().toISOString(),
      };
      await this.write(record);
    }
    this.index(record);
  }

  private index(record: AgentExecution): void {
    const executionKey = key(record.agentId, record.executionId);
    this.records.set(executionKey, record);
    const keys = this.executionKeysByAgent.get(record.agentId) ?? new Set<string>();
    keys.add(executionKey);
    this.executionKeysByAgent.set(record.agentId, keys);
    if (!record.clientMessageId) return;
    const submissionKey = key(record.agentId, record.clientMessageId);
    const existing = this.submissions.get(submissionKey);
    this.submissions.set(
      submissionKey,
      existing === undefined || existing === executionKey ? executionKey : null,
    );
  }

  private write(record: AgentExecution): Promise<void> {
    return writeJsonFileAtomic(
      path.join(this.directory, `${key(record.agentId, record.executionId)}.json`),
      record,
    );
  }
}
