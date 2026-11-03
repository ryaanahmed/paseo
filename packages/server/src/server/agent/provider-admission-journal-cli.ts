import path from "node:path";
import { pathToFileURL } from "node:url";
import { acquirePidLock, isLocked, releasePidLock, startPidLockHeartbeat } from "../pid-lock.js";
import {
  ProviderAdmissionJournal,
  providerAdmissionJournalDirectory,
  type ProviderAdmissionJournalSnapshot,
} from "./provider-admission-journal.js";
import { releaseProviderAdmissionRequest } from "./provider-admission.js";

interface JournalCommand {
  operation: "inspect" | "settle";
  home: string;
  requestId: string | null;
}

export interface JournalCommandResult {
  schema: 1;
  operation: JournalCommand["operation"];
  observedAt: string;
  status: "clear" | "unresolved" | "in-use" | "refused";
  requestId: string | null;
  settlement: string | null;
  error: string | null;
  journal: ProviderAdmissionJournalSnapshot;
}

export function parseJournalCommand(args: string[]): JournalCommand {
  const [operation, ...options] = args;
  if (operation !== "inspect" && operation !== "settle") {
    throw new Error(
      "Usage: provider-admission-journal-cli.js inspect|settle --home <absolute-home> [--id <exact-request-id>]",
    );
  }
  let home: string | null = null;
  let requestId: string | null = null;
  for (let index = 0; index < options.length; index += 2) {
    const option = options[index];
    const value = options[index + 1];
    if (!value) throw new Error(`Missing value for ${option}`);
    if (option === "--home" && home === null) home = value;
    else if (option === "--id" && requestId === null) requestId = value;
    else throw new Error(`Unknown or repeated option: ${option}`);
  }
  if (!home || !path.isAbsolute(home)) throw new Error("--home must be absolute");
  if (operation === "inspect" && requestId !== null)
    throw new Error("inspect does not accept --id");
  if (operation === "settle" && (!requestId || !/^[A-Za-z0-9._-]{1,128}$/.test(requestId))) {
    throw new Error("settle requires one exact --id");
  }
  return { operation, home: path.resolve(home), requestId };
}

export async function runJournalCommand(command: JournalCommand): Promise<JournalCommandResult> {
  const directory = providerAdmissionJournalDirectory(command.home);
  let journal = await ProviderAdmissionJournal.inspect(directory);
  let settlement: string | null = null;
  let error: string | null = journal.error;
  let locked = (await isLocked(command.home)).locked;

  // Inspection never creates or repairs files. A running supervisor prevents
  // this observation from being used as an offline rollback-clear receipt.
  if (command.operation === "settle" && !error && !locked) {
    if (!journal.unresolved.some((record) => record.requestId === command.requestId)) {
      error = "Exact request is not unresolved; inspect the journal before continuing";
    } else {
      let acquired = false;
      let heartbeat: ReturnType<typeof startPidLockHeartbeat> | null = null;
      try {
        // Use the same exclusion as daemon startup. Physical provider closure
        // is still proved by the helper's released reply, never by this PID lock.
        await acquirePidLock(command.home, null);
        acquired = true;
        heartbeat = startPidLockHeartbeat(command.home);
        const loaded = await ProviderAdmissionJournal.open({
          directory,
          binding: null,
          create: false,
          release: (request) =>
            releaseProviderAdmissionRequest(
              { helper: request.binding.helper, bytes: request.binding.bytes },
              request.requestId,
            ),
          cleanupPolicy: {
            attempts: 1,
            backoffMs: 0,
            minAdmissionRetryMs: 0,
            now: () => performance.now(),
            sleep: async () => undefined,
          },
        });
        if (!loaded.get(command.requestId!))
          throw new Error("Request changed before offline settlement");
        const result = await loaded.settleExact(command.requestId!);
        settlement = result.outcome;
        if (result.outcome !== "settled") error = result.message;
      } catch (failure) {
        error = failure instanceof Error ? failure.message : String(failure);
      } finally {
        heartbeat?.();
        if (acquired) await releasePidLock(command.home);
      }
    }
    journal = await ProviderAdmissionJournal.inspect(directory);
  }
  locked ||= (await isLocked(command.home)).locked;
  error ??= journal.error;
  let status: JournalCommandResult["status"] = "clear";
  if (locked) status = "in-use";
  else if (error) status = "refused";
  else if (journal.unresolved.length > 0) status = "unresolved";
  return {
    schema: 1,
    operation: command.operation,
    observedAt: new Date().toISOString(),
    status,
    requestId: command.requestId,
    settlement,
    error,
    journal,
  };
}

export function journalCommandExitCode(result: JournalCommandResult): number {
  if (result.error || result.status === "in-use") return 1;
  if (result.operation === "settle" && result.settlement === "settled") return 0;
  return result.status === "clear" ? 0 : 1;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try {
    const result = await runJournalCommand(parseJournalCommand(process.argv.slice(2)));
    process.stdout.write(`${JSON.stringify(result)}\n`);
    process.exitCode = journalCommandExitCode(result);
  } catch (error) {
    process.stdout.write(
      `${JSON.stringify({ schema: 1, status: "refused", error: error instanceof Error ? error.message : String(error) })}\n`,
    );
    process.exitCode = 1;
  }
}
