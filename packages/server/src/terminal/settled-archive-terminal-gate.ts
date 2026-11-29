import type { DaemonTerminalManager } from "./worker-terminal-manager.js";

/**
 * Lets a settled-worker archive close terminal admission for one workspace. While the block
 * holds, terminal creation for that workspace is refused; a creation already in flight makes
 * the archive refuse instead. Existing terminals are checked by the archive after the block is
 * taken, so none can appear between that check and the archive commit.
 */
export function withSettledWorkerArchiveTerminalGate(
  manager: DaemonTerminalManager,
): DaemonTerminalManager {
  const settledArchiveBlocks = new Set<string>();
  const creatingByWorkspace = new Map<string, number>();

  function finishCreation(workspaceId: string): void {
    const count = (creatingByWorkspace.get(workspaceId) ?? 1) - 1;
    if (count === 0) creatingByWorkspace.delete(workspaceId);
    else creatingByWorkspace.set(workspaceId, count);
  }

  return {
    ...manager,
    beginSettledWorkerArchive(workspaceId) {
      if (settledArchiveBlocks.has(workspaceId) || creatingByWorkspace.has(workspaceId)) {
        return null;
      }
      settledArchiveBlocks.add(workspaceId);
      return () => settledArchiveBlocks.delete(workspaceId);
    },
    async createTerminal(options) {
      if (settledArchiveBlocks.has(options.workspaceId)) {
        throw new Error("settled_worker_archive_in_progress");
      }
      creatingByWorkspace.set(
        options.workspaceId,
        (creatingByWorkspace.get(options.workspaceId) ?? 0) + 1,
      );
      try {
        return await manager.createTerminal(options);
      } finally {
        finishCreation(options.workspaceId);
      }
    },
  };
}
