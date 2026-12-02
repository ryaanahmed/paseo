import { promises as fs } from "node:fs";
import path from "node:path";

import { writeJsonFileAtomic } from "../src/server/atomic-file.js";
import {
  selectEmptyWorkerProjects,
  selectExpiredBackgroundWorkspaces,
  type WorkspaceAgentReference,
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

async function readAgentReferences(directory: string): Promise<WorkspaceAgentReference[]> {
  const agents: WorkspaceAgentReference[] = [];
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      agents.push(...(await readAgentReferences(file)));
    } else if (entry.isFile() && entry.name.endsWith(".json")) {
      const record = (await readJson(file)) as RawRow;
      if (
        typeof record.id !== "string" ||
        (record.workspaceId != null && typeof record.workspaceId !== "string") ||
        (record.archivedAt != null && typeof record.archivedAt !== "string")
      ) {
        throw new Error("Agent reference is malformed");
      }
      agents.push({
        workspaceId: record.workspaceId as string | undefined,
        archivedAt: record.archivedAt as string | undefined,
      });
    }
  }
  return agents;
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
      };
      if (saved.version !== 1 || saved.home !== home)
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
      // Restore project parents before their workspaces.
      await writeJsonFileAtomic(projectFile, projects);
      await writeJsonFileAtomic(workspaceFile, workspaces);
      console.log(
        `Restored ${projects.length - rawProjects.length} projects and ${workspaces.length - rawWorkspaces.length} workspaces`,
      );
      return;
    }

    if (!localRoot || !(await fs.stat(localRoot)).isDirectory())
      throw new Error("Local checkout root is unavailable");
    const projects = rawProjects.map(parseProject);
    const workspaces = rawWorkspaces.map(parseWorkspace);
    const agents = await readAgentReferences(path.join(home, "agents"));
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
    const removed = {
      version: 1,
      home,
      projects: rawProjects.filter((project) => projectIds.has(project.projectId)),
      workspaces: rawWorkspaces.filter((workspace) => workspaceIds.has(workspace.workspaceId)),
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
    console.log(`Backup: ${backup}`);
  } finally {
    await releasePidLock(home);
  }
}

await main();
