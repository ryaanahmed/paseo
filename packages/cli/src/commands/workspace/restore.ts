import type { Command } from "commander";
import { connectToDaemon, getDaemonHost } from "../../utils/client.js";
import type { CommandError, OutputSchema, SingleResult } from "../../output/index.js";

type RecoveryClient = Pick<
  Awaited<ReturnType<typeof connectToDaemon>>,
  "inspectWorkspaceRecovery" | "restoreWorkspace"
>;

export interface WorkspaceRestoreResult {
  workspaceId: string;
  status: "restored";
  action: string;
}

const workspaceRestoreSchema: OutputSchema<WorkspaceRestoreResult> = {
  idField: "workspaceId",
  columns: [
    { header: "WORKSPACE ID", field: "workspaceId", width: 20 },
    { header: "STATUS", field: "status", width: 10 },
    { header: "ACTION", field: "action", width: 10 },
  ],
};

export async function restoreWorkspaceById(
  client: RecoveryClient,
  workspaceId: string,
): Promise<WorkspaceRestoreResult> {
  if (!workspaceId || workspaceId.trim() !== workspaceId) {
    throw {
      code: "INVALID_WORKSPACE_ID",
      message: "Pass an exact workspace ID",
    } satisfies CommandError;
  }

  const state = await client.inspectWorkspaceRecovery(workspaceId);
  if (state.kind === "unavailable") {
    throw {
      code: "WORKSPACE_RECOVERY_UNAVAILABLE",
      message: state.message,
      details: `${workspaceId}: ${state.reason}`,
    } satisfies CommandError;
  }

  await client.restoreWorkspace(workspaceId);
  return { workspaceId, status: "restored", action: state.action };
}

export async function runRestoreCommand(
  workspaceId: string,
  options: { host?: string; daemonTarget: import("../../utils/daemon-target.js").DaemonTarget },
  _command: Command,
): Promise<SingleResult<WorkspaceRestoreResult>> {
  const host = getDaemonHost({ target: options.daemonTarget });
  const client = await connectToDaemon({ target: options.daemonTarget }).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    throw {
      code: "DAEMON_NOT_RUNNING",
      message: `Cannot connect to daemon at ${host}: ${message}`,
    } satisfies CommandError;
  });
  try {
    return {
      type: "single",
      data: await restoreWorkspaceById(client, workspaceId),
      schema: workspaceRestoreSchema,
    };
  } catch (error) {
    if (error && typeof error === "object" && "code" in error) throw error;
    const message = error instanceof Error ? error.message : String(error);
    throw { code: "WORKSPACE_RESTORE_FAILED", message } satisfies CommandError;
  } finally {
    await client.close().catch(() => undefined);
  }
}
