import { stat } from "node:fs/promises";
import path from "node:path";

import { hasAgentPreservationLabels } from "./agent-record-retention.js";
import type { PersistedProjectRecord, PersistedWorkspaceRecord } from "./workspace-registry.js";

export interface WorkspaceAgentReference {
  workspaceId?: string | null;
  archivedAt?: string | null;
  labels?: Record<string, string>;
}

const DAY = 24 * 60 * 60 * 1000;

function oldEnough(timestamp: string, age: number, now: number): boolean {
  return Date.parse(timestamp) <= now - age;
}

async function directoryState(directory: string): Promise<"present" | "missing" | "unknown"> {
  try {
    return (await stat(directory)).isDirectory() ? "present" : "unknown";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? "missing" : "unknown";
  }
}

function within(directory: string, root: string): boolean {
  const relative = path.relative(root, directory);
  return Boolean(
    relative &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative),
  );
}

function preservesWorkspaceState(workspace: PersistedWorkspaceRecord): boolean {
  return Boolean(
    workspace.isPaseoOwnedWorktree ||
    workspace.worktreeManagerPluginId ||
    workspace.pinnedAt ||
    workspace.labels?.length ||
    Object.keys(workspace.metadata).length ||
    workspace.untrustedSource,
  );
}

async function canExpireWorkspace(input: {
  workspace: PersistedWorkspaceRecord;
  references: readonly WorkspaceAgentReference[];
  projectRoot: string | undefined;
  localRoot: string | undefined;
  now: number;
  state: typeof directoryState;
}): Promise<boolean> {
  const { workspace, references, projectRoot, localRoot, now, state } = input;
  if (!oldEnough(workspace.updatedAt, DAY, now)) return false;
  if (workspace.archivedAt && !oldEnough(workspace.archivedAt, DAY, now)) return false;
  // An unarchived agent still owns the workspace even if the path is gone.
  // The worker archive audit also needs the workspace identity.
  if (references.some((agent) => !agent.archivedAt || !oldEnough(agent.archivedAt, DAY, now))) {
    return false;
  }

  const directory = await state(workspace.cwd);
  if (directory === "present") {
    return (
      references.length === 0 &&
      oldEnough(workspace.updatedAt, workspace.archivedAt ? DAY : 7 * DAY, now)
    );
  }
  if (directory !== "missing" || (!workspace.archivedAt && references.length > 0)) return false;
  if (projectRoot && (await state(projectRoot)) === "present") return true;
  return Boolean(
    localRoot && within(workspace.cwd, localRoot) && (await state(localRoot)) === "present",
  );
}

async function canExpireOrphanWorkspace(input: Parameters<typeof canExpireWorkspace>[0]) {
  const { workspace, references, now } = input;
  if (workspace.title || !oldEnough(workspace.updatedAt, DAY, now)) return false;
  if (workspace.archivedAt && !oldEnough(workspace.archivedAt, DAY, now)) return false;
  if (references.some((agent) => agent.labels && hasAgentPreservationLabels(agent.labels))) {
    return false;
  }

  // An unreferenced orphan has no project or agent to reopen. For archived
  // workers with a reference, also require proof that their checkout is gone.
  if (references.length === 0) return true;
  if (!workspace.background || !workspace.archivedAt) return false;
  return canExpireWorkspace({ ...input, projectRoot: path.dirname(workspace.cwd) });
}

export async function selectExpiredBackgroundWorkspaces(input: {
  workspaces: readonly PersistedWorkspaceRecord[];
  projects: readonly PersistedProjectRecord[];
  agents: readonly WorkspaceAgentReference[];
  now: number;
  // Offline cleanup can attest that legacy per-lane paths are under a mounted
  // local root even when the individual project root has been removed.
  localRoot?: string;
}): Promise<PersistedWorkspaceRecord[]> {
  const states = new Map<string, ReturnType<typeof directoryState>>();
  const state = (directory: string) => {
    let result = states.get(directory);
    if (!result) {
      result = directoryState(directory);
      states.set(directory, result);
    }
    return result;
  };
  const children = new Set(input.workspaces.map((workspace) => workspace.parentWorkspaceId));
  const projects = new Map(input.projects.map((project) => [project.projectId, project]));
  const agents = new Map<string, WorkspaceAgentReference[]>();
  for (const agent of input.agents) {
    if (!agent.workspaceId) continue;
    const references = agents.get(agent.workspaceId) ?? [];
    references.push(agent);
    agents.set(agent.workspaceId, references);
  }
  const selected: PersistedWorkspaceRecord[] = [];
  for (const workspace of input.workspaces) {
    if (preservesWorkspaceState(workspace) || children.has(workspace.workspaceId)) continue;
    const project = projects.get(workspace.projectId);
    const candidate = {
      workspace,
      references: agents.get(workspace.workspaceId) ?? [],
      projectRoot: project?.rootPath,
      localRoot: input.localRoot,
      now: input.now,
      state,
    };
    const expires = project
      ? workspace.background && (await canExpireWorkspace(candidate))
      : await canExpireOrphanWorkspace(candidate);
    if (expires) selected.push(workspace);
  }
  return selected;
}

export async function selectEmptyWorkerProjects(input: {
  projects: readonly PersistedProjectRecord[];
  originalWorkspaces: readonly PersistedWorkspaceRecord[];
  remainingWorkspaces: readonly PersistedWorkspaceRecord[];
  now: number;
  localRoot?: string;
}): Promise<PersistedProjectRecord[]> {
  const occupied = new Set(input.remainingWorkspaces.map((workspace) => workspace.projectId));
  const foreground = new Set(
    input.originalWorkspaces
      .filter((workspace) => !workspace.background)
      .map((workspace) => workspace.projectId),
  );
  const background = new Set(input.originalWorkspaces.map((workspace) => workspace.projectId));
  const localRoot =
    input.localRoot && (await directoryState(input.localRoot)) === "present"
      ? input.localRoot
      : null;
  const selected: PersistedProjectRecord[] = [];
  for (const project of input.projects) {
    if (
      occupied.has(project.projectId) ||
      foreground.has(project.projectId) ||
      project.customName ||
      project.customIconRevision ||
      !oldEnough(project.updatedAt, DAY, input.now)
    )
      continue;
    if (project.workerOnly || (project.workerOnly !== false && background.has(project.projectId))) {
      selected.push(project);
    } else if (
      localRoot &&
      within(project.rootPath, localRoot) &&
      (await directoryState(project.rootPath)) === "missing"
    ) {
      selected.push(project);
    }
  }
  return selected;
}
