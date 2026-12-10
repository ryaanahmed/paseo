import type { Command } from "commander";
import type { ListResult } from "../../output/index.js";
import type { DaemonTarget } from "../../utils/daemon-target.js";
import {
  createScheduleInspectRows,
  createScheduleInspectSchema,
  type ScheduleInspectRow,
} from "./schema.js";
import {
  connectScheduleClient,
  requireSchedule,
  toScheduleCommandError,
  type ScheduleCommandOptions,
} from "./shared.js";
import type { ScheduleDaemonClient } from "./types.js";

export async function runInspectCommand(
  id: string,
  options: ScheduleCommandOptions,
  _command: Command,
): Promise<ListResult<ScheduleInspectRow>> {
  return runInspectCommandWithDeps(id, options, connectScheduleClient);
}

export async function runInspectCommandWithDeps(
  id: string,
  options: ScheduleCommandOptions,
  connect: (
    target: DaemonTarget,
  ) => Promise<{ client: Pick<ScheduleDaemonClient, "scheduleInspect" | "close"> }>,
): Promise<ListResult<ScheduleInspectRow>> {
  const { client } = await connect(options.daemonTarget);
  try {
    const schedule = await requireSchedule(client, id);
    return {
      type: "list",
      data: createScheduleInspectRows(schedule),
      schema: createScheduleInspectSchema(schedule),
    };
  } catch (error) {
    throw toScheduleCommandError("SCHEDULE_INSPECT_FAILED", "inspect schedule", error);
  } finally {
    await client.close().catch(() => {});
  }
}
