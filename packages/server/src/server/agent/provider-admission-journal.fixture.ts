import { readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  ProviderAdmissionJournal,
  type ProviderAdmissionBinding,
  type ProviderAdmissionCleanupPolicy,
  type ProviderAdmissionRecord,
  type ProviderAdmissionRegistration,
  type ProviderAdmissionReleaseStatus,
  type ProviderAdmissionRequestKind,
  type ProviderAdmissionRequestOwner,
  type ProviderAdmissionRouteResolver,
} from "./provider-admission-journal.js";

// A scripted helper ledger shared by a crashing daemon process and its restart.
// It mirrors the helper's exact-ID release: launched custody is retained;
// anything else is tombstoned and released, repeatably.
interface ScriptedHelperState {
  reservations: Record<string, "queued" | "granted">;
  custody: Record<string, "launched" | "released">;
  releases: string[];
  reserves: string[];
}

export const fixtureBinding: ProviderAdmissionBinding = {
  helper: "/fixture/build/worker",
  helperRealPath: "/fixture/build/worker",
  helperSha256: "a".repeat(64),
  helperWorkspace: "/fixture",
  lockPath: "/fixture/runs/.locks/heavy-command",
  linuxBootId: "00000000-0000-4000-8000-000000000001",
  hostId: "f".repeat(32),
  bytes: 1024,
  executionRoot: "/fixture/runtime",
  registrationPath: "/fixture/registration.json",
  epoch: "b".repeat(32),
  coverageManifestDigest: "c".repeat(64),
};

export const fixtureRegistration: ProviderAdmissionRegistration = {
  schema: 1,
  executionRoot: fixtureBinding.executionRoot,
  linuxBootId: fixtureBinding.linuxBootId,
  consumerEpoch: fixtureBinding.epoch,
  coverageManifestDigest: fixtureBinding.coverageManifestDigest,
  owner: {
    pid: 4242,
    startTicks: 1,
    executablePath: fixtureBinding.helperRealPath,
    sha256: fixtureBinding.helperSha256,
  },
  parent: { pid: 4241, startTicks: 1, executablePath: "/fixture/node", sha256: "e".repeat(64) },
  roles: ["provider-launch", "utility-launch", "native-queue"],
};

// A scripted helper route. Tests change the returned fields to model a helper
// binary, workspace or host that moved after binding.
export function scriptedRoute(
  overrides: () => Partial<ProviderAdmissionBinding> = () => ({}),
): ProviderAdmissionRouteResolver {
  return async () => {
    const route = { ...fixtureBinding, ...overrides() };
    return {
      helperRealPath: route.helperRealPath,
      helperSha256: route.helperSha256,
      helperWorkspace: route.helperWorkspace,
      lockPath: route.lockPath,
      linuxBootId: route.linuxBootId,
      hostId: route.hostId,
    };
  };
}

// Admits one exact request ID in an owner lane, as a provider launch would.
export function admitRequest(
  journal: ProviderAdmissionJournal,
  requestId: string,
  owner: ProviderAdmissionRequestOwner = { kind: "agent", id: "agent-one" },
  requestKind: ProviderAdmissionRequestKind = "runtime",
): Promise<string> {
  return journal.admit({
    owner,
    requestKind,
    registration: fixtureRegistration,
    newRequestId: () => requestId,
    signal: null,
  });
}

export const noRetryPolicy: ProviderAdmissionCleanupPolicy = {
  attempts: 1,
  backoffMs: 0,
  minAdmissionRetryMs: 0,
  now: () => 0,
  sleep: async (_ms, signal) => {
    signal.throwIfAborted();
  },
};

export function readHelper(root: string): ScriptedHelperState {
  try {
    return JSON.parse(readFileSync(path.join(root, "helper.json"), "utf8")) as ScriptedHelperState;
  } catch {
    return { reservations: {}, custody: {}, releases: [], reserves: [] };
  }
}

export function writeHelper(root: string, state: ScriptedHelperState): void {
  const file = path.join(root, "helper.json");
  writeFileSync(`${file}.tmp`, JSON.stringify(state));
  renameSync(`${file}.tmp`, file);
}

export function scriptedRelease(
  root: string,
  record: ProviderAdmissionRecord,
): ProviderAdmissionReleaseStatus {
  const state = readHelper(root);
  state.releases.push(record.requestId);
  if (state.custody[record.requestId] === "launched") {
    writeHelper(root, state);
    return "retained";
  }
  delete state.reservations[record.requestId];
  state.custody[record.requestId] = "released";
  writeHelper(root, state);
  return "released";
}

export function journalDirectory(root: string): string {
  return path.join(root, "journal");
}

export const crashBoundaries = [
  "after-intent",
  "after-helper-queued",
  "after-launchable",
  "after-launch",
  "after-failed-release",
  "after-release-reply",
] as const;
export type CrashBoundary = (typeof crashBoundaries)[number];

function crash(): never {
  process.kill(process.pid, "SIGKILL");
  throw new Error("unreachable");
}

// Runs one daemon-side lifecycle against the scripted helper and dies abruptly
// at the named boundary, as an OS-level kill would.
async function runUntilCrash(root: string, boundary: CrashBoundary): Promise<void> {
  const owner = { kind: "agent" as const, id: "agent-one" };
  let failRelease = boundary === "after-failed-release";
  const journal = await ProviderAdmissionJournal.open({
    directory: journalDirectory(root),
    binding: fixtureBinding,
    create: true,
    cleanupPolicy: noRetryPolicy,
    resolveRoute: scriptedRoute(),
    release: async (record) => {
      if (failRelease) throw new Error("helper release timed out");
      const status = scriptedRelease(root, record);
      if (boundary === "after-release-reply") crash();
      return status;
    },
  });
  await admitRequest(journal, "runtime-one", owner);
  if (boundary === "after-intent") crash();

  const helper = readHelper(root);
  helper.reserves.push("runtime-one");
  helper.reservations["runtime-one"] = boundary === "after-helper-queued" ? "queued" : "granted";
  writeHelper(root, helper);
  if (boundary === "after-helper-queued") crash();

  if (boundary === "after-failed-release" || boundary === "after-release-reply") {
    const result = await journal.withdraw("runtime-one", "agent archived");
    if (boundary === "after-failed-release" && result.outcome === "failed") {
      failRelease = false;
      crash();
    }
    throw new Error(`unexpected withdrawal outcome ${result.outcome}`);
  }

  await journal.markLaunchable("runtime-one");
  if (boundary === "after-launchable") crash();

  const launched = readHelper(root);
  launched.custody["runtime-one"] = "launched";
  writeHelper(root, launched);
  crash();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [root, boundary] = process.argv.slice(2);
  if (!root || !crashBoundaries.includes(boundary as CrashBoundary)) {
    process.stderr.write("usage: provider-admission-journal.fixture.ts <root> <boundary>\n");
    process.exit(2);
  }
  await runUntilCrash(root, boundary as CrashBoundary);
}
