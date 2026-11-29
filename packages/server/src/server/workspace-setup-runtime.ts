export type WorkspaceSetupOperation = (signal: AbortSignal) => Promise<void>;

interface WorkspaceSetupRun {
  controller: AbortController;
  completion: Promise<void>;
}

export class WorkspaceSetupRuntime {
  private readonly runs = new Map<string, WorkspaceSetupRun>();
  private readonly settledArchiveBlocks = new Set<string>();

  // Hold setup admission closed while a settled worker's workspace is archived.
  // Returns null when setup is running or another archive already holds the block.
  beginSettledWorkerArchive(workspaceId: string): (() => void) | null {
    if (this.runs.has(workspaceId) || this.settledArchiveBlocks.has(workspaceId)) return null;
    this.settledArchiveBlocks.add(workspaceId);
    return () => this.settledArchiveBlocks.delete(workspaceId);
  }

  isRunning(workspaceId: string): boolean {
    return this.runs.has(workspaceId);
  }

  start(workspaceId: string, operation: WorkspaceSetupOperation): void {
    if (this.settledArchiveBlocks.has(workspaceId)) {
      throw new Error("settled_worker_archive_in_progress");
    }
    const controller = new AbortController();
    const run: WorkspaceSetupRun = {
      controller,
      completion: Promise.resolve(),
    };
    this.runs.set(workspaceId, run);
    run.completion = Promise.resolve()
      .then(() => operation(controller.signal))
      .catch(() => undefined)
      .finally(() => {
        if (this.runs.get(workspaceId) === run) {
          this.runs.delete(workspaceId);
        }
      });
  }

  async stop(workspaceId: string): Promise<void> {
    const run = this.runs.get(workspaceId);
    if (!run) {
      return;
    }
    run.controller.abort();
    await run.completion;
  }
}
