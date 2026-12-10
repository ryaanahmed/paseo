import type { Command } from "commander";
import type { CommandError, ListResult } from "../../output/index.js";
import type { DaemonTarget } from "../../utils/daemon-target.js";
import {
  createScheduleInspectRows,
  createScheduleInspectSchema,
  type ScheduleInspectRow,
} from "./schema.js";
import {
  connectScheduleClient,
  parseScheduleUpdateInput,
  requireSchedule,
  toScheduleCommandError,
  type ScheduleCommandOptions,
} from "./shared.js";
import type { ScheduleDaemonClient } from "./types.js";

export interface ScheduleUpdateOptions extends ScheduleCommandOptions {
  every?: string;
  cron?: string;
  timezone?: string;
  name?: string;
  prompt?: string;
  provider?: string;
  model?: string;
  mode?: string;
  cwd?: string;
  archiveOnFinish?: boolean;
  maxRuns?: string | false;
  expiresIn?: string | false;
}

export async function runUpdateCommand(
  id: string,
  options: ScheduleUpdateOptions,
  _command: Command,
): Promise<ListResult<ScheduleInspectRow>> {
  return runUpdateCommandWithDeps(id, options, connectScheduleClient);
}

export async function runUpdateCommandWithDeps(
  id: string,
  options: ScheduleUpdateOptions,
  connect: (target: DaemonTarget) => Promise<{
    client: Pick<ScheduleDaemonClient, "scheduleInspect" | "scheduleUpdate" | "close">;
  }>,
): Promise<ListResult<ScheduleInspectRow>> {
  const updateOptions = {
    id,
    every: options.every,
    cron: options.cron,
    timezone: options.timezone,
    name: options.name,
    prompt: options.prompt,
    provider: options.provider,
    model: options.model,
    mode: options.mode,
    cwd: options.cwd,
    archiveOnFinish: options.archiveOnFinish,
    maxRuns: options.maxRuns === false ? undefined : options.maxRuns,
    expiresIn: options.expiresIn === false ? undefined : options.expiresIn,
    clearMaxRuns: options.maxRuns === false,
    clearExpires: options.expiresIn === false,
  };
  const hasNewAgentOptions =
    options.provider !== undefined ||
    options.model !== undefined ||
    options.mode !== undefined ||
    options.cwd !== undefined ||
    options.archiveOnFinish !== undefined;
  // Check the target before parsing flags that configure a new agent.
  const input = hasNewAgentOptions ? undefined : parseScheduleUpdateInput(updateOptions);

  const { client } = await connect(options.daemonTarget);
  try {
    const schedule = await requireSchedule(client, id.trim());
    if (hasNewAgentOptions && schedule.target.type !== "new-agent") {
      throw {
        code: "INVALID_TARGET",
        message:
          "--provider, --model, --mode, --cwd, --archive-on-finish, and --no-archive-on-finish can only be used with a new-agent target",
      } satisfies CommandError;
    }
    const payload = await client.scheduleUpdate(input ?? parseScheduleUpdateInput(updateOptions));
    if (payload.error || !payload.schedule) {
      throw new Error(payload.error ?? `Failed to update schedule: ${id}`);
    }
    return {
      type: "list",
      data: createScheduleInspectRows(payload.schedule),
      schema: createScheduleInspectSchema(payload.schedule),
    };
  } catch (error) {
    throw toScheduleCommandError("SCHEDULE_UPDATE_FAILED", "update schedule", error);
  } finally {
    await client.close().catch(() => {});
  }
}
