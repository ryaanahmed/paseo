import { promises as fs } from "node:fs";
import path from "node:path";

import { AgentExecutionSchema } from "@getpaseo/protocol/agent-execution";
import { z } from "zod";
import {
  AGENT_RECORD_RETENTION_MS,
  canExpireAgent,
  readLegacyQueue,
  readPendingCompletionSubmissions,
  recordKey,
  selectExpiredExecutions,
} from "../src/server/agent-record-retention.js";
import {
  parseStoredAgentRecord,
  type StoredAgentRecord,
} from "../src/server/agent/agent-storage.js";
import { writeJsonFileAtomic } from "../src/server/atomic-file.js";
import {
  selectEmptyWorkerProjects,
  selectExpiredBackgroundWorkspaces,
} from "../src/server/background-workspace-retention.js";
import { acquirePidLock, releasePidLock } from "../src/server/pid-lock.js";
import {
  PersistedProjectRecordSchema,
  PersistedWorkspaceRecordSchema,
} from "../src/server/workspace-registry.js";

type RawRow = Record<string, unknown>;

function readRows<T>(value: unknown, parse: (value: unknown) => T): RawRow[] {
  if (!Array.isArray(value)) throw new Error("Expected an array of registry records");
  for (const row of value) parse(row);
  return value as RawRow[];
}

async function readJson(file: string): Promise<unknown> {
  return JSON.parse(await fs.readFile(file, "utf8"));
}

async function readAgents(directory: string): Promise<StoredAgentRecord[]> {
  const agents: StoredAgentRecord[] = [];
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      agents.push(...(await readAgents(file)));
    } else if (entry.isFile() && entry.name.endsWith(".json")) {
      agents.push(parseStoredAgentRecord(await readJson(file)));
    }
  }
  return agents;
}

const BackupFile = z.object({
  name: z.string().regex(/^[a-f0-9]{64}\.json$/),
  contents: z.string(),
  mtimeMs: z.number().finite().optional(),
});
type BackupFile = z.infer<typeof BackupFile>;

async function readExecutions(directory: string) {
  const names = await fs.readdir(directory, { withFileTypes: true }).catch((error) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  });
  const files = names.filter(({ name }) => name.endsWith(".json"));
  const records = [];
  for (let start = 0; start < files.length; start += 32) {
    const batch = files.slice(start, start + 32);
    records.push(
      ...(await Promise.all(
        batch.map(async (entry) => {
          if (!entry.isFile()) throw new Error("Unexpected agent execution entry");
          const contents = await fs.readFile(path.join(directory, entry.name), "utf8");
          const record = AgentExecutionSchema.parse(JSON.parse(contents));
          if (entry.name !== `${recordKey(record.agentId, record.executionId)}.json`) {
            throw new Error("Agent execution record identity mismatch");
          }
          return { record, name: entry.name, contents };
        }),
      )),
    );
  }
  return records;
}

async function missingBackupFiles(directory: string, files: readonly BackupFile[]) {
  const missing: BackupFile[] = [];
  for (const file of files) {
    const destination = path.join(directory, file.name);
    let entry;
    try {
      entry = await fs.lstat(destination);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      missing.push(file);
      continue;
    }
    if (!entry.isFile() || (await fs.readFile(destination, "utf8")) !== file.contents) {
      throw new Error(`Rollback conflicts with existing record ${destination}`);
    }
  }
  return missing;
}

async function restoreFiles(directory: string, files: readonly BackupFile[]) {
  if (!files.length) return;
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  for (const file of files) {
    const destination = path.join(directory, file.name);
    const staged = `${destination}.${process.pid}.restore`;
    await fs.writeFile(staged, file.contents, { flag: "wx", mode: 0o600, flush: true });
    try {
      if (file.mtimeMs !== undefined) {
        await fs.utimes(staged, file.mtimeMs / 1000, file.mtimeMs / 1000);
      }
      await fs.link(staged, destination);
    } finally {
      await fs.rm(staged, { force: true });
    }
  }
}

function restoreRows(current: RawRow[], removed: RawRow[], id: string): RawRow[] {
  const byId = new Map(current.map((row) => [row[id], row]));
  for (const row of removed) {
    const existing = byId.get(row[id]);
    if (existing && JSON.stringify(existing) !== JSON.stringify(row)) {
      throw new Error(`Rollback conflicts with an existing ${id}`);
    }
    byId.set(row[id], row);
  }
  return [...byId.values()];
}

async function main() {
  const [mode, home, backup, localRoot, ...extra] = process.argv.slice(2);
  if (
    (mode !== "purge" && mode !== "restore") ||
    !home ||
    !path.isAbsolute(home) ||
    !backup ||
    !path.isAbsolute(backup) ||
    (mode === "purge" ? !localRoot || !path.isAbsolute(localRoot) : localRoot) ||
    extra.length
  ) {
    throw new Error(
      "Usage: purge|restore ABSOLUTE_PASEO_HOME ABSOLUTE_BACKUP [ABSOLUTE_LOCAL_CHECKOUT_ROOT]",
    );
  }

  const projectFile = path.join(home, "projects", "projects.json");
  const executionDirectory = path.join(home, "runtime", "agent-executions");
  const queueDirectory = path.join(home, "runtime", "agent-message-queue");
  const workspaceFile = path.join(home, "projects", "workspaces.json");
  const parseProject = (value: unknown) => PersistedProjectRecordSchema.parse(value);
  const parseWorkspace = (value: unknown) => PersistedWorkspaceRecordSchema.parse(value);

  process.umask(0o077);
  await acquirePidLock(home, null);
  try {
    const rawProjects = readRows(await readJson(projectFile), parseProject);
    const rawWorkspaces = readRows(await readJson(workspaceFile), parseWorkspace);
    if (mode === "restore") {
      const saved = (await readJson(backup)) as {
        version: number;
        home: string;
        projects: unknown;
        workspaces: unknown;
        executions?: unknown;
        messages?: unknown;
      };
      if (![1, 2].includes(saved.version) || saved.home !== home)
        throw new Error("Backup belongs to another home or version");
      const projects = restoreRows(
        rawProjects,
        readRows(saved.projects, parseProject),
        "projectId",
      );
      const workspaces = restoreRows(
        rawWorkspaces,
        readRows(saved.workspaces, parseWorkspace),
        "workspaceId",
      );
      const executions = await missingBackupFiles(
        executionDirectory,
        saved.version === 2 ? BackupFile.array().parse(saved.executions) : [],
      );
      const messages = await missingBackupFiles(
        queueDirectory,
        saved.version === 2 ? BackupFile.array().parse(saved.messages) : [],
      );
      // Restore execution evidence before the old queue's admission records.
      await restoreFiles(executionDirectory, executions);
      await restoreFiles(queueDirectory, messages);
      // Restore project parents before their workspaces.
      await writeJsonFileAtomic(projectFile, projects);
      await writeJsonFileAtomic(workspaceFile, workspaces);
      console.log(
        `Restored ${projects.length - rawProjects.length} projects and ${workspaces.length - rawWorkspaces.length} workspaces`,
      );
      console.log(
        `Restored ${executions.length} executions and ${messages.length} queued messages`,
      );
      return;
    }

    if (!localRoot || !(await fs.stat(localRoot)).isDirectory())
      throw new Error("Local checkout root is unavailable");
    const projects = rawProjects.map(parseProject);
    const workspaces = rawWorkspaces.map(parseWorkspace);
    const agents = await readAgents(path.join(home, "agents"));
    const now = Date.now();
    const expired = await selectExpiredBackgroundWorkspaces({
      projects,
      workspaces,
      agents,
      now,
      localRoot,
    });
    const workspaceIds = new Set<unknown>(expired.map((workspace) => workspace.workspaceId));
    const empty = await selectEmptyWorkerProjects({
      projects,
      originalWorkspaces: workspaces,
      remainingWorkspaces: workspaces.filter(
        (workspace) => !workspaceIds.has(workspace.workspaceId),
      ),
      now,
      localRoot,
    });
    const projectIds = new Set<unknown>(empty.map((project) => project.projectId));
    const cutoff = now - AGENT_RECORD_RETENTION_MS;
    const queue = await readLegacyQueue(queueDirectory, cutoff);
    const pendingSubmissions = await readPendingCompletionSubmissions(home);
    const executionFiles = await readExecutions(executionDirectory);
    const expiringExecutions = selectExpiredExecutions(
      executionFiles.map(({ record }) => record),
      cutoff,
      pendingSubmissions,
    );
    const workspaceById = new Map(
      workspaces.map((workspace) => [workspace.workspaceId, workspace]),
    );
    // Duplicate records can occur after an interrupted agent storage move.
    // Any surviving copy with a preservation signal is enough to keep its evidence.
    const protectedAgents = new Set(
      agents
        .filter((agent) => {
          const workspace = agent.workspaceId ? workspaceById.get(agent.workspaceId) : undefined;
          return !canExpireAgent(agent, cutoff) || workspace?.pinnedAt || workspace?.labels?.length;
        })
        .map((agent) => agent.id),
    );
    const removed = {
      version: 2,
      home,
      projects: rawProjects.filter((project) => projectIds.has(project.projectId)),
      workspaces: rawWorkspaces.filter((workspace) => workspaceIds.has(workspace.workspaceId)),
      executions: executionFiles
        .filter(
          ({ record }) =>
            !protectedAgents.has(record.agentId) &&
            !queue.protectedAgents.has(record.agentId) &&
            expiringExecutions.has(record),
        )
        .map(({ name, contents }) => ({ name, contents })),
      messages: queue.settled
        .filter(({ agentId }) => !protectedAgents.has(agentId))
        .map(({ name, contents, mtimeMs }) => ({ name, contents, mtimeMs })),
    };

    // Publish a complete backup before replacing either registry. Exclusive
    // linking prevents a retry from replacing the original rollback data.
    const staging = `${backup}.${process.pid}.new`;
    try {
      await fs.writeFile(staging, JSON.stringify(removed, null, 2), {
        flag: "wx",
        mode: 0o600,
        flush: true,
      });
      await fs.link(staging, backup);
    } finally {
      await fs.rm(staging, { force: true });
    }
    for (const file of removed.executions) {
      await fs.rm(path.join(executionDirectory, file.name), { force: true });
    }
    for (const file of removed.messages) {
      await fs.rm(path.join(queueDirectory, file.name), { force: true });
    }
    await writeJsonFileAtomic(
      workspaceFile,
      rawWorkspaces.filter((workspace) => !workspaceIds.has(workspace.workspaceId)),
    );
    await writeJsonFileAtomic(
      projectFile,
      rawProjects.filter((project) => !projectIds.has(project.projectId)),
    );
    console.log(`Projects: ${rawProjects.length} -> ${rawProjects.length - projectIds.size}`);
    console.log(
      `Workspaces: ${rawWorkspaces.length} -> ${rawWorkspaces.length - workspaceIds.size}`,
    );
    console.log(`Executions removed: ${removed.executions.length}`);
    console.log(`Queued messages removed: ${removed.messages.length}`);
    console.log(`Backup: ${backup}`);
  } finally {
    await releasePidLock(home);
  }
}

await main();
