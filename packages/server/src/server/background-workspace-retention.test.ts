import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";

import {
  selectEmptyWorkerProjects,
  selectExpiredBackgroundWorkspaces,
} from "./background-workspace-retention.js";
import {
  createPersistedProjectRecord,
  createPersistedWorkspaceRecord,
} from "./workspace-registry.js";

test("retention keeps resumable, in-use, recoverable, and recent workspaces", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "workspace-retention-"));
  try {
    const active = path.join(root, "present");
    const gone = path.join(root, "gone");
    await mkdir(active);
    const now = Date.parse("2026-12-02T00:00:00Z");
    const old = "2026-11-15T00:00:00Z";
    const recent = "2026-12-01T12:00:00Z";
    const project = createPersistedProjectRecord({
      projectId: "project",
      rootPath: active,
      kind: "git",
      displayName: "project",
      createdAt: old,
      updatedAt: old,
    });
    const workspace = (workspaceId: string, overrides = {}) =>
      createPersistedWorkspaceRecord({
        workspaceId,
        projectId: project.projectId,
        kind: "directory",
        cwd: gone,
        displayName: workspaceId,
        background: true,
        createdAt: old,
        updatedAt: old,
        ...overrides,
      });

    const workspaces = [
      workspace("abandoned"),
      workspace("recent", { updatedAt: recent }),
      workspace("unarchived-agent"),
      workspace("removed-and-archived", { archivedAt: old }),
      workspace("archived-resumable", { cwd: active, archivedAt: old }),
      workspace("stale-unclaimed", { cwd: active }),
      workspace("managed", { isPaseoOwnedWorktree: true, archivedAt: old }),
      workspace("foreground", { background: false }),
    ];
    const expired = await selectExpiredBackgroundWorkspaces({
      workspaces,
      projects: [project],
      now,
      agents: [
        { workspaceId: "unarchived-agent" },
        { workspaceId: "removed-and-archived", archivedAt: old },
        { workspaceId: "archived-resumable", archivedAt: old },
      ],
    });
    expect(expired.map((row) => row.workspaceId)).toEqual([
      "abandoned",
      "removed-and-archived",
      "stale-unclaimed",
    ]);
    await expect(
      selectEmptyWorkerProjects({
        projects: [project],
        originalWorkspaces: workspaces,
        remainingWorkspaces: [],
        now,
        localRoot: root,
      }),
    ).resolves.toEqual([]);
    await expect(
      selectEmptyWorkerProjects({
        projects: [project],
        originalWorkspaces: [workspaces[0]],
        remainingWorkspaces: [],
        now,
        localRoot: root,
      }),
    ).resolves.toEqual([project]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
