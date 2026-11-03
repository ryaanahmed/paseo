import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmod,
  copyFile,
  link,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test, vi } from "vitest";
import {
  admitRequest,
  crashBoundaries,
  fixtureBinding,
  fixtureRegistration,
  journalDirectory,
  noRetryPolicy,
  readHelper,
  scriptedRelease,
  scriptedRoute,
  writeHelper,
  type CrashBoundary,
} from "./provider-admission-journal.fixture.js";
import {
  ProviderAdmissionJournal,
  type ProviderAdmissionBinding,
  type ProviderAdmissionCleanupPolicy,
  type ProviderAdmissionReleaser,
  type ProviderAdmissionRouteResolver,
} from "./provider-admission-journal.js";

import {
  initializeProviderAdmissionJournal,
  stopProviderAdmissions,
  finalizeProviderAdmissions,
  reconcileProviderAdmissions,
  getProviderAdmissionJournalStatus,
} from "./provider-admission.js";

// Pass-through filesystem with faults and pauses at the durable write boundaries.
const faults = vi.hoisted(() => ({
  failTemporaryUnlink: false,
  pauseTemporaryUnlink: null as (() => Promise<void>) | null,
  pauseSettledLink: null as (() => Promise<void>) | null,
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    link: async (...args: Parameters<typeof actual.link>) => {
      if (faults.pauseSettledLink && String(args[1]).includes("/settled/")) {
        const pause = faults.pauseSettledLink;
        faults.pauseSettledLink = null;
        await pause();
      }
      return actual.link(...args);
    },
    unlink: async (file: Parameters<typeof actual.unlink>[0]) => {
      if (faults.pauseTemporaryUnlink && String(file).endsWith(".tmp")) {
        const pause = faults.pauseTemporaryUnlink;
        faults.pauseTemporaryUnlink = null;
        await pause();
      }
      if (faults.failTemporaryUnlink && String(file).endsWith(".tmp")) {
        faults.failTemporaryUnlink = false;
        throw Object.assign(new Error("injected EIO"), { code: "EIO" });
      }
      return actual.unlink(file);
    },
  };
});

const owner = { kind: "agent" as const, id: "agent-one" };
const fixturePath = fileURLToPath(
  new URL("./provider-admission-journal.fixture.ts", import.meta.url),
);
const serverRoot = fileURLToPath(new URL("../../..", import.meta.url));
const roots: string[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function disposableRoot(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "provider-admission-journal-"));
  roots.push(root);
  return root;
}

function open(
  root: string,
  release: ProviderAdmissionReleaser = async (record) => scriptedRelease(root, record),
  options: {
    binding?: ProviderAdmissionBinding | null;
    cleanupPolicy?: ProviderAdmissionCleanupPolicy;
    resolveRoute?: ProviderAdmissionRouteResolver;
  } = {},
) {
  return ProviderAdmissionJournal.open({
    directory: journalDirectory(root),
    binding: options.binding === undefined ? fixtureBinding : options.binding,
    create: true,
    release,
    resolveRoute: options.resolveRoute ?? scriptedRoute(),
    cleanupPolicy: options.cleanupPolicy ?? noRetryPolicy,
  });
}

async function activeRecordName(root: string): Promise<string | undefined> {
  return (await readdir(journalDirectory(root))).find((entry) => entry.endsWith(".json"));
}

function crashAt(root: string, boundary: CrashBoundary): void {
  const result = spawnSync(process.execPath, ["--import", "tsx", fixturePath, root, boundary], {
    cwd: serverRoot,
    encoding: "utf8",
    timeout: 30_000,
  });
  expect(result.signal, result.stderr).toBe("SIGKILL");
}

// Each case kills a daemon process at one durable boundary, then restarts from
// disk. Restart only withdraws: it never reserves or launches the old ID again.
test.each([
  ["after-intent", "settled"],
  ["after-helper-queued", "settled"],
  ["after-launchable", "settled"],
  ["after-launch", "retained"],
  ["after-failed-release", "settled"],
  ["after-release-reply", "settled"],
] as const)("a daemon killed %s restarts into exact-ID withdrawal only", async (boundary, end) => {
  expect(crashBoundaries).toContain(boundary);
  const root = await disposableRoot();
  crashAt(root, boundary);
  const reservesBefore = readHelper(root).reserves.length;

  const before = await ProviderAdmissionJournal.inspect(journalDirectory(root));
  expect(before.error).toBeNull();
  expect(before.unresolved).toEqual([
    expect.objectContaining({ requestId: "runtime-one", owner, live: false }),
  ]);

  const journal = await open(root);
  const remaining = await journal.reconcile();
  expect(readHelper(root).reserves).toHaveLength(reservesBefore);
  expect(readHelper(root).releases.at(-1)).toBe("runtime-one");

  const after = await ProviderAdmissionJournal.inspect(journalDirectory(root));
  if (end === "settled") {
    expect(remaining).toEqual([]);
    expect(after.unresolved).toEqual([]);
    expect(await readdir(path.join(journalDirectory(root), "settled"))).toHaveLength(1);
    await admitRequest(journal, "runtime-two");
  } else {
    // Launched custody is not settlement; the obligation and its fence stay.
    expect(remaining).toEqual([expect.objectContaining({ requestId: "runtime-one", live: false })]);
    expect(after.unresolved).toEqual([
      expect.objectContaining({
        requestId: "runtime-one",
        state: "launchable",
        lastFailure: expect.objectContaining({ message: expect.stringContaining("retained") }),
      }),
    ]);
    await expect(admitRequest(journal, "runtime-two")).rejects.toThrow("predecessor_unsettled");
  }
});

test("a settled record caught between its settled write and its move is completed", async () => {
  const root = await disposableRoot();
  const journal = await open(root);
  await admitRequest(journal, "runtime-one");
  await journal.withdraw("runtime-one", "canceled");
  const settled = path.join(journalDirectory(root), "settled");
  const [name] = await readdir(settled);

  // Crash inside the move: one inode under both names.
  await link(path.join(settled, name!), path.join(journalDirectory(root), name!));
  expect((await ProviderAdmissionJournal.inspect(journalDirectory(root))).unresolved).toEqual([]);
  expect((await open(root)).hasUnresolved()).toBe(false);
  expect(await activeRecordName(root)).toBeUndefined();

  // Crash before the move: the settled record is still active.
  await rename(path.join(settled, name!), path.join(journalDirectory(root), name!));
  expect((await open(root)).hasUnresolved()).toBe(false);
  expect(await readdir(settled)).toEqual([name]);
});

test("a settled identity is never reused or overwritten", async () => {
  const root = await disposableRoot();
  const journal = await open(root);
  await admitRequest(journal, "runtime-one");
  await journal.withdraw("runtime-one", "canceled");
  await expect(admitRequest(journal, "runtime-one")).rejects.toThrow("is settled");
  expect(await readdir(path.join(journalDirectory(root), "settled"))).toHaveLength(1);
});

test("a leftover temporary write is discarded in favor of the committed record", async () => {
  const root = await disposableRoot();
  const journal = await open(root);
  await admitRequest(journal, "runtime-one");
  const name = await activeRecordName(root);
  const temporary = `${name!.slice(0, 64)}.00000000-0000-4000-8000-000000000000.tmp`;
  await writeFile(path.join(journalDirectory(root), temporary), "{", { mode: 0o600 });

  const restarted = await open(root);
  expect(restarted.get("runtime-one")?.state).toBe("admitting");
  expect(await readdir(journalDirectory(root))).not.toContain(temporary);
});

test.each([
  ["corrupt JSON", async (file: string) => writeFile(file, "{", { mode: 0o600 })],
  [
    "invalid record",
    async (file: string) => writeFile(file, JSON.stringify({ schema: 1 }), { mode: 0o600 }),
  ],
  ["shared mode", async (file: string) => chmod(file, 0o644)],
])("a %s fails the whole journal closed", async (_name, damage) => {
  const root = await disposableRoot();
  const journal = await open(root);
  await admitRequest(journal, "runtime-one");
  await damage(path.join(journalDirectory(root), (await activeRecordName(root))!));

  await expect(open(root)).rejects.toThrow("Provider admission journal");
  expect((await ProviderAdmissionJournal.inspect(journalDirectory(root))).error).toContain(
    "Provider admission journal",
  );
});

test.each([
  ["a record under another name", "name_mismatch"],
  ["an unknown file", "unexpected_entry"],
  ["a temporary entry that is a directory", "unexpected_entry"],
  ["an unknown file in settled/", "unexpected_entry"],
])("%s fails open and inspection closed", async (name, code) => {
  const root = await disposableRoot();
  const journal = await open(root);
  await admitRequest(journal, "runtime-one");
  const directory = journalDirectory(root);
  const record = (await activeRecordName(root))!;
  if (name === "a record under another name") {
    await rename(path.join(directory, record), path.join(directory, `${"0".repeat(64)}.json`));
  } else if (name === "an unknown file") {
    await writeFile(path.join(directory, "notes.txt"), "x", { mode: 0o600 });
  } else if (name === "a temporary entry that is a directory") {
    await mkdir(path.join(directory, `${"0".repeat(64)}.00000000-0000-4000-8000-000000000000.tmp`));
  } else {
    await writeFile(path.join(directory, "settled", "notes.txt"), "x", { mode: 0o600 });
  }
  await expect(open(root)).rejects.toThrow(code);
  const inspected = await ProviderAdmissionJournal.inspect(directory);
  expect(inspected.error).toContain(code);
  expect(inspected.unresolved).toEqual([]);
});

test("a shared journal or settled directory is refused", async () => {
  const root = await disposableRoot();
  await open(root);
  await chmod(path.join(journalDirectory(root), "settled"), 0o755);
  expect((await ProviderAdmissionJournal.inspect(journalDirectory(root))).error).toContain(
    "not_private",
  );
  await chmod(path.join(journalDirectory(root), "settled"), 0o700);
  await chmod(journalDirectory(root), 0o755);
  await expect(open(root)).rejects.toThrow("not_private");
});

test("an intent that cannot be written leaves no record and no live request", async () => {
  const root = await disposableRoot();
  const journal = await open(root);
  await chmod(journalDirectory(root), 0o500);
  try {
    await expect(admitRequest(journal, "runtime-one")).rejects.toThrow("write_failed");
  } finally {
    await chmod(journalDirectory(root), 0o700);
  }
  expect(journal.hasUnresolved()).toBe(false);
});

test("an owner registration that does not match the binding is refused", async () => {
  const root = await disposableRoot();
  const journal = await open(root);
  await expect(
    journal.admit({
      owner,
      requestKind: "runtime",
      registration: { ...fixtureRegistration, consumerEpoch: "d".repeat(32) },
      newRequestId: () => "runtime-one",
      signal: null,
    }),
  ).rejects.toThrow("registration_mismatch");
  expect(journal.hasUnresolved()).toBe(false);
});

test.each([
  ["helper binary", { helperSha256: "d".repeat(64) }],
  ["helper workspace", { helperWorkspace: "/other" }],
  ["heavy lock", { lockPath: "/other/runs/.locks/heavy-command" }],
  ["host", { hostId: "0".repeat(32) }],
])("a changed %s refuses admission and settlement without a helper call", async (_name, change) => {
  const root = await disposableRoot();
  let changed = false;
  const journal = await open(root, undefined, {
    resolveRoute: scriptedRoute(() => (changed ? change : {})),
  });
  await admitRequest(journal, "runtime-one");
  journal.releaseLive("runtime-one");
  changed = true;

  await expect(
    admitRequest(journal, "runtime-two", { kind: "agent", id: "agent-two" }),
  ).rejects.toThrow("route_changed");
  await expect(journal.reconcile()).resolves.toEqual([
    expect.objectContaining({
      requestId: "runtime-one",
      lastFailure: expect.objectContaining({ operation: "route" }),
    }),
  ]);
  expect(readHelper(root).releases).toEqual([]);
});

test("a new boot still routes settlement; the boot is evidence", async () => {
  const root = await disposableRoot();
  const journal = await open(root);
  await admitRequest(journal, "runtime-one");
  journal.releaseLive("runtime-one");
  const rebooted = await open(root, undefined, {
    binding: { ...fixtureBinding, linuxBootId: "00000000-0000-4000-8000-000000000002" },
    resolveRoute: scriptedRoute(() => ({ linuxBootId: "00000000-0000-4000-8000-000000000002" })),
  });
  expect(await rebooted.reconcile()).toEqual([]);
  expect(readHelper(root).releases).toEqual(["runtime-one"]);
});

test("an unbound journal still settles records through their own route", async () => {
  const root = await disposableRoot();
  const journal = await open(root);
  await admitRequest(journal, "runtime-one");
  await journal.markLaunchable("runtime-one");
  journal.releaseLive("runtime-one");

  const offline = await open(root, undefined, { binding: null });
  await expect(admitRequest(offline, "runtime-two")).rejects.toThrow("unbound");
  // A launchable record is asked about, not converted to a withdrawal.
  const helper = readHelper(root);
  helper.custody["runtime-one"] = "launched";
  writeHelper(root, helper);
  expect(await offline.settleExact("runtime-one")).toMatchObject({ outcome: "retained" });
  expect(offline.get("runtime-one")?.state).toBe("launchable");
  helper.custody["runtime-one"] = "released";
  writeHelper(root, helper);
  expect(await offline.settleExact("runtime-one")).toEqual({ outcome: "settled" });
});

test("reconciliation never withdraws a live request, filters by owner and reports the rest", async () => {
  const root = await disposableRoot();
  const journal = await open(root);
  await admitRequest(journal, "live");
  await journal.markLaunchable("live");
  const probe = { kind: "daemon-operation" as const, id: "provider-probe:x" };
  await admitRequest(journal, "probe", probe);
  journal.releaseLive("probe");
  expect(await journal.reconcile(owner)).toEqual([
    expect.objectContaining({ requestId: "live", live: true }),
  ]);
  expect(readHelper(root).releases).toEqual([]);
  await journal.reconcile();
  expect(readHelper(root).releases).toEqual(["probe"]);
  expect(journal.get("live")?.state).toBe("launchable");
});

// The lane rule: a sibling still deciding is waited for; afterwards only live
// launched components may stay beside a new request.
test("a same-owner request waits for a deciding sibling and keeps launched siblings", async () => {
  const root = await disposableRoot();
  const journal = await open(root);
  await admitRequest(journal, "runtime-one");
  let secondBegan = false;
  const second = admitRequest(journal, "runtime-two").then((id) => {
    secondBegan = true;
    return id;
  });
  await new Promise((resolve) => setImmediate(resolve));
  expect(secondBegan).toBe(false);

  await journal.markLaunchable("runtime-one");
  expect(await second).toBe("runtime-two");
  expect(journal.get("runtime-one")?.state).toBe("launchable");

  // Permits and other owners use separate lanes and never wait here.
  await admitRequest(journal, "intent-one", owner, "worker-permit");
  await admitRequest(journal, "runtime-three", { kind: "agent", id: "agent-two" });
});

test("a sibling that ends unsettled blocks the waiting request instead of being replaced", async () => {
  const root = await disposableRoot();
  const journal = await open(root, async () => {
    throw new Error("helper unavailable");
  });
  await admitRequest(journal, "runtime-one");
  const second = admitRequest(journal, "runtime-two");
  const withdrawal = await journal.withdraw("runtime-one", "agent archived");
  journal.releaseLive("runtime-one");
  expect(withdrawal).toMatchObject({ outcome: "failed" });
  await expect(second).rejects.toThrow("predecessor_unsettled: runtime-one");
  expect(journal.get("runtime-two")).toBeNull();
});

test("a waiting request ends when its own wait is canceled", async () => {
  const root = await disposableRoot();
  const journal = await open(root);
  await admitRequest(journal, "runtime-one");
  const controller = new AbortController();
  const second = journal.admit({
    owner,
    requestKind: "runtime",
    registration: fixtureRegistration,
    newRequestId: () => "runtime-two",
    signal: controller.signal,
  });
  controller.abort("agent closed");
  await expect(second).rejects.toBe("agent closed");
  expect(journal.get("runtime-two")).toBeNull();
});

test("concurrent requests behind one unowned predecessor share one release", async () => {
  const root = await disposableRoot();
  let releases = 0;
  let finish = (): void => undefined;
  const journal = await open(root, (record) => {
    releases++;
    return new Promise((resolve) => {
      finish = () => resolve(scriptedRelease(root, record));
    });
  });
  await admitRequest(journal, "runtime-old");
  journal.releaseLive("runtime-old");
  const first = admitRequest(journal, "runtime-one");
  const second = admitRequest(journal, "runtime-two");
  await vi.waitFor(() => expect(releases).toBe(1));
  finish();
  expect(await first).toBe("runtime-one");
  // The second is serialized behind the first's new intent, not beside it.
  expect(journal.get("runtime-two")).toBeNull();
  await journal.markLaunchable("runtime-one");
  expect(await second).toBe("runtime-two");
  expect(releases).toBe(1);
});

test("a failing release retries a bounded number of times, then requires recovery", async () => {
  const root = await disposableRoot();
  let calls = 0;
  const sleeps: number[] = [];
  const journal = await open(
    root,
    async () => {
      calls++;
      throw new Error("helper unavailable");
    },
    {
      cleanupPolicy: {
        attempts: 3,
        backoffMs: 100,
        minAdmissionRetryMs: 1_000,
        now: () => 0,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      },
    },
  );
  await admitRequest(journal, "runtime-one");
  const result = await journal.withdraw("runtime-one", "agent archived");
  journal.releaseLive("runtime-one");
  expect(result).toMatchObject({ outcome: "failed", message: "helper unavailable" });
  await journal.stop(1_000);
  expect(calls).toBe(3);
  expect(sleeps).toEqual([100, 200]);
  expect(journal.status().unresolved).toEqual([
    expect.objectContaining({
      requestId: "runtime-one",
      state: "withdrawing",
      recoveryRequired: true,
      lastFailure: expect.objectContaining({ operation: "release", message: "helper unavailable" }),
    }),
  ]);
  // The failure survives restart as evidence, and cleanup still runs after stop.
  const restarted = await ProviderAdmissionJournal.inspect(journalDirectory(root));
  expect(restarted.unresolved[0]?.lastFailure?.message).toBe("helper unavailable");
  await journal.reconcile();
  expect(calls).toBe(4);
});

test("a new admission retries a blocking record at most once per interval", async () => {
  const root = await disposableRoot();
  let now = 0;
  let calls = 0;
  const journal = await open(
    root,
    async () => {
      calls++;
      return "retained";
    },
    { cleanupPolicy: { ...noRetryPolicy, minAdmissionRetryMs: 5_000, now: () => now } },
  );
  await admitRequest(journal, "runtime-one");
  await journal.markLaunchable("runtime-one");
  journal.releaseLive("runtime-one");

  await expect(admitRequest(journal, "runtime-two")).rejects.toThrow("predecessor_unsettled");
  await expect(admitRequest(journal, "runtime-two")).rejects.toThrow("predecessor_unsettled");
  expect(calls).toBe(1);
  now = 5_000;
  await expect(admitRequest(journal, "runtime-two")).rejects.toThrow("predecessor_unsettled");
  expect(calls).toBe(2);
});

test("a failed write keeps the record fenced and its failure visible", async () => {
  const root = await disposableRoot();
  const journal = await open(root);
  await admitRequest(journal, "runtime-one");
  await chmod(journalDirectory(root), 0o500);
  try {
    await expect(journal.markLaunchable("runtime-one")).rejects.toThrow("write_failed");
  } finally {
    await chmod(journalDirectory(root), 0o700);
  }
  journal.releaseLive("runtime-one");
  expect(journal.status().unresolved).toEqual([
    expect.objectContaining({
      requestId: "runtime-one",
      state: "admitting",
      lastFailure: expect.objectContaining({ operation: "write" }),
    }),
  ]);
});

test("late transitions cannot touch a settled request", async () => {
  const root = await disposableRoot();
  const journal = await open(root);
  await admitRequest(journal, "runtime-one");
  await journal.withdraw("runtime-one", "canceled");
  await expect(journal.markLaunchable("runtime-one")).rejects.toThrow("transition_refused");
  await expect(journal.settleWithoutRelease("runtime-one", "refused", "late")).rejects.toThrow(
    "transition_refused",
  );
});

test("fencing refuses new intents at once", async () => {
  const root = await disposableRoot();
  const journal = await open(root);
  journal.fence();
  expect(journal.isStopping()).toBe(true);
  await expect(admitRequest(journal, "runtime-one")).rejects.toThrow("stopping");
});

function recordFileName(kind: string, id: string, requestId: string): string {
  const identity = JSON.stringify([kind, id, "runtime", requestId]);
  return `${createHash("sha256").update(identity).digest("hex")}.json`;
}

test("an intent committed before a failed write step fences its lane until exact settlement", async () => {
  const root = await disposableRoot();
  let releaseFails = true;
  const journal = await open(root, async (record) => {
    if (releaseFails) throw new Error("helper unavailable");
    return scriptedRelease(root, record);
  });
  faults.failTemporaryUnlink = true;
  await expect(admitRequest(journal, "runtime-one")).rejects.toThrow("write_failed");
  expect(journal.status().unresolved).toEqual([
    expect.objectContaining({
      requestId: "runtime-one",
      state: "admitting",
      live: false,
      lastFailure: expect.objectContaining({ operation: "write" }),
    }),
  ]);

  // No replacement in the same lane while the exact ID is unsettled.
  await expect(admitRequest(journal, "runtime-two")).rejects.toThrow("predecessor_unsettled");
  await admitRequest(journal, "runtime-three", { kind: "agent", id: "agent-two" });

  // Read-only inspection accepts the temporary twin; a restart keeps the evidence.
  const inspected = await ProviderAdmissionJournal.inspect(journalDirectory(root));
  expect(inspected.error).toBeNull();
  expect(inspected.unresolved.map((request) => request.requestId)).toContain("runtime-one");
  const restarted = await open(root, async (record) => scriptedRelease(root, record));
  // The refused admission persisted its withdrawal intent before the release failed.
  expect(restarted.get("runtime-one")?.state).toBe("withdrawing");

  releaseFails = false;
  await admitRequest(journal, "runtime-two");
  expect(readHelper(root).releases).toEqual(["runtime-one"]);
});

test("a settled ID is never admitted again under another owner", async () => {
  const root = await disposableRoot();
  const journal = await open(root);
  await admitRequest(journal, "runtime-one");
  await journal.withdraw("runtime-one", "canceled");
  const other = { kind: "agent" as const, id: "agent-two" };
  await expect(admitRequest(journal, "runtime-one", other)).rejects.toThrow("is settled");
  const restarted = await open(root);
  await expect(admitRequest(restarted, "runtime-one", other)).rejects.toThrow("is settled");
});

test.each([
  ["corrupt terminal content", "corrupt"],
  ["nonterminal content in settled/", "invalid"],
  ["one ID settled under two owners", "ambiguous"],
])("%s fails open and inspection closed", async (name, code) => {
  const root = await disposableRoot();
  const journal = await open(root);
  await admitRequest(journal, "runtime-one");
  const directory = journalDirectory(root);
  const settled = path.join(directory, "settled");
  if (name === "nonterminal content in settled/") {
    const active = (await activeRecordName(root))!;
    await rename(path.join(directory, active), path.join(settled, active));
  } else {
    await journal.withdraw("runtime-one", "canceled");
    const [file] = await readdir(settled);
    if (name === "corrupt terminal content") {
      await writeFile(path.join(settled, file!), "{", { mode: 0o600 });
    } else {
      const record = JSON.parse(await readFile(path.join(settled, file!), "utf8"));
      const copy = path.join(settled, recordFileName("agent", "agent-two", "runtime-one"));
      await copyFile(path.join(settled, file!), copy);
      await writeFile(
        copy,
        JSON.stringify({ ...record, owner: { kind: "agent", id: "agent-two" } }),
      );
    }
  }
  await expect(open(root)).rejects.toThrow(code);
  expect((await ProviderAdmissionJournal.inspect(directory)).error).toContain(code);
});

test.each(["intent", "terminal move"] as const)(
  "stop/finalize cannot forget a pending %s write while the active index is empty",
  async (boundary) => {
    const root = await disposableRoot();
    const journal = await open(root, async () => "released");
    vi.stubEnv("PASEO_PROVIDER_ADMISSION", "disabled");
    const load = vi.spyOn(ProviderAdmissionJournal, "open").mockResolvedValue(journal);
    await initializeProviderAdmissionJournal({ paseoHome: root, executionRoot: root });
    load.mockRestore();
    if (boundary === "terminal move") await admitRequest(journal, "runtime-one");

    let resume = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const reached = new Promise<void>((resolve) => {
      const pause = async () => {
        resolve();
        await gate;
      };
      if (boundary === "intent") faults.pauseTemporaryUnlink = pause;
      else faults.pauseSettledLink = pause;
    });
    const writing =
      boundary === "intent"
        ? admitRequest(journal, "runtime-one")
        : journal.settleWithoutRelease("runtime-one", "not-sent", "fixture never called helper");
    try {
      await reached;
      expect(journal.hasUnresolved()).toBe(false);
      await stopProviderAdmissions();
      await expect(finalizeProviderAdmissions()).rejects.toThrow("cleanup is still running");
      await expect(
        initializeProviderAdmissionJournal({ paseoHome: root, executionRoot: root }),
      ).rejects.toThrow("already initialized");
      expect(getProviderAdmissionJournalStatus().initialized).toBe(true);
    } finally {
      resume();
      await writing;
      journal.releaseLive("runtime-one");
      await reconcileProviderAdmissions();
      await stopProviderAdmissions();
      await finalizeProviderAdmissions();
      vi.unstubAllEnvs();
    }
    expect(getProviderAdmissionJournalStatus().initialized).toBe(false);
    expect(journal.isQuiescent()).toBe(true);
  },
);
