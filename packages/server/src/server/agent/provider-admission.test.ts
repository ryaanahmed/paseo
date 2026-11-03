import { ChildProcess } from "node:child_process";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import {
  admitRequest,
  fixtureBinding,
  fixtureRegistration,
  journalDirectory,
  noRetryPolicy,
  scriptedRoute,
} from "./provider-admission-journal.fixture.js";
import { ProviderAdmissionJournal } from "./provider-admission-journal.js";
import {
  finalizeProviderAdmissions,
  reconcileProviderAdmissions,
  getProviderAdmissionJournalStatus,
  initializeProviderAdmissionJournal,
  permitNewProviderWorker,
  prepareProviderLaunch,
  ProviderAdmissionUnresolved,
  stopProviderAdmissions,
  providerAdmissionConfig,
  ProviderAdmissionBlocked,
  withProviderAdmissionOwner,
  withProviderAdmissionWait,
  type ProviderAdmissionHold,
  type ProviderAdmissionPorts,
  type ProviderAdmissionRequestOwner,
  type ProviderAdmissionWait,
} from "./provider-admission.js";

const config = { helper: fixtureBinding.helper, bytes: fixtureBinding.bytes };
const agentOne: ProviderAdmissionRequestOwner = { kind: "agent", id: "agent-one" };
const roots: string[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

function granted(id = "runtime-one", bytes: number | null = 1024): string {
  return JSON.stringify({
    status: "acquired",
    id,
    reasonCode: "GRANTED",
    retryable: false,
    reason: "granted",
    ...(bytes === null ? {} : { bytes }),
  });
}

function held(reasonCode = "MEMORY_CAPACITY", id = "runtime-one"): string {
  return JSON.stringify({
    status: "blocked",
    id,
    reasonCode,
    retryable: true,
    reason: "Windows build held",
  });
}

function refused(reasonCode = "CONFIGURATION_DENIED", id = "runtime-one"): string {
  return JSON.stringify({ status: "error", id, reasonCode, retryable: false, reason: "denied" });
}

async function fixture(replies: string[] = [granted()]) {
  const launches: Array<{ command: string; args: string[] }> = [];
  const reserved: string[] = [];
  const permitted: string[] = [];
  const canceled: string[] = [];
  const child = new ChildProcess();
  // The last reply repeats once the scripted sequence is exhausted.
  function next(): string {
    return replies.length > 1 ? replies.shift()! : replies[0]!;
  }
  const ports: ProviderAdmissionPorts = {
    reserve: async (_config, runtimeId) => {
      reserved.push(runtimeId);
      return next();
    },
    permit: async (_config, intentId) => {
      permitted.push(intentId);
      return next();
    },
    cancel: async (_config, requestId) => {
      canceled.push(requestId);
      return "released";
    },
    spawn: (command, args) => {
      launches.push({ command, args });
      return child;
    },
    newRuntimeId: () => "runtime-one",
    newWorkerIntentId: () => "intent-one",
    registration: () => fixtureRegistration,
  };
  const root = await mkdtemp(path.join(tmpdir(), "provider-admission-"));
  roots.push(root);
  const directory = journalDirectory(root);
  const journal = await ProviderAdmissionJournal.open({
    directory,
    binding: fixtureBinding,
    create: true,
    cleanupPolicy: noRetryPolicy,
    resolveRoute: scriptedRoute(),
    release: (record) => ports.cancel(config, record.requestId),
  });
  // Every launch in these tests runs inside a trusted owner scope, optionally
  // with a retained wait, against this disposable journal.
  function launch(wait?: ProviderAdmissionWait, owner = agentOne) {
    return withProviderAdmissionOwner(owner, () =>
      wait
        ? withProviderAdmissionWait(wait, () => prepareProviderLaunch(config, ports, journal))
        : prepareProviderLaunch(config, ports, journal),
    );
  }
  function permit(wait?: ProviderAdmissionWait, owner = agentOne) {
    return withProviderAdmissionOwner(owner, () =>
      wait
        ? withProviderAdmissionWait(wait, () => permitNewProviderWorker(config, ports, journal))
        : permitNewProviderWorker(config, ports, journal),
    );
  }
  // Inspection reports concurrent churn as an error, never as a clear journal.
  async function unresolved() {
    const snapshot = await ProviderAdmissionJournal.inspect(directory);
    if (snapshot.error) throw new Error(snapshot.error);
    return snapshot.unresolved;
  }
  return {
    ports,
    launches,
    reserved,
    permitted,
    canceled,
    child,
    journal,
    directory,
    launch,
    permit,
    unresolved,
  };
}

// A manual clock: sleep advances time by the requested interval and resolves at
// once unless a test holds it to cancel the wait mid-sleep.
function waitFixture(options: { retryIntervalMs?: number; timeoutMs?: number } = {}) {
  const controller = new AbortController();
  const holds: ProviderAdmissionHold[] = [];
  const admitted: ProviderAdmissionHold[] = [];
  const sleeps: number[] = [];
  let now = 0;
  let onSleep: (() => void) | null = null;
  const wait: ProviderAdmissionWait = {
    signal: controller.signal,
    policy: {
      retryIntervalMs: options.retryIntervalMs ?? 5_000,
      timeoutMs: options.timeoutMs ?? 60_000,
      now: () => now,
      sleep: async (ms, signal) => {
        sleeps.push(ms);
        onSleep?.();
        signal.throwIfAborted();
        now += ms;
      },
    },
    onHeld: (hold) => holds.push(hold),
    onAdmitted: (hold) => admitted.push(hold),
  };
  return {
    wait,
    controller,
    holds,
    admitted,
    sleeps,
    beforeSleep(callback: () => void) {
      onSleep = callback;
    },
  };
}

test("required gate with missing or malformed configuration refuses launch", () => {
  expect(providerAdmissionConfig({})).toBeNull();
  expect(() => providerAdmissionConfig({ PASEO_PROVIDER_ADMISSION: "required" })).toThrow(
    ProviderAdmissionBlocked,
  );
  expect(() =>
    providerAdmissionConfig({
      PASEO_PROVIDER_ADMISSION: "required",
      PASEO_PROVIDER_ADMISSION_HELPER: "relative",
      PASEO_PROVIDER_ADMISSION_BYTES: "1024",
    }),
  ).toThrow(ProviderAdmissionBlocked);
});

test("one physical runtime gets one custody wrapper; exact argv survives", async () => {
  const f = await fixture();
  const ticket = await f.launch();
  expect(f.launches).toEqual([]);
  expect(ticket.spawn("/provider", ["a b", "--regex=(x|y)"])).toBe(f.child);
  expect(f.launches).toEqual([
    {
      command: config.helper,
      args: [
        "memory",
        "launch",
        "--id",
        "runtime-one",
        "--bytes",
        "1024",
        "--",
        "/provider",
        "a b",
        "--regex=(x|y)",
      ],
    },
  ]);
  expect(() => ticket.spawn("/provider", [])).toThrow("already used");
  // An exited direct child only asks the helper to settle the exact ID; the Go
  // supervisor's custody decides. Nothing relaunches.
  f.child.emit("exit", 0, null);
  await vi.waitFor(() => expect(f.canceled).toEqual(["runtime-one"]));
  expect(f.launches).toHaveLength(1);
});

test.each([
  ["identity mismatch", granted("other")],
  ["allowance mismatch", granted("runtime-one", 2048)],
  ["missing allowance", granted("runtime-one", null)],
  ["truncated reply", "truncated"],
  [
    "untyped legacy hold",
    JSON.stringify({ status: "blocked", id: "runtime-one", reason: "Windows build held" }),
  ],
  ["unknown hold code", held("SOMETHING_NEW")],
  [
    "hold claiming no retry",
    JSON.stringify({
      status: "blocked",
      id: "runtime-one",
      reasonCode: "MEMORY_CAPACITY",
      retryable: false,
      reason: "x",
    }),
  ],
  [
    "refusal claiming retry",
    JSON.stringify({
      status: "error",
      id: "runtime-one",
      reasonCode: "STATE_UNAVAILABLE",
      retryable: true,
      reason: "x",
    }),
  ],
])("a %s is uncertain, never a wait, and is fenced", async (_name, reply) => {
  const f = await fixture([reply]);
  const w = waitFixture();
  const failure = await f.launch(w.wait).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(ProviderAdmissionBlocked);
  expect((failure as ProviderAdmissionBlocked).kind).toBe("uncertain");
  expect(f.reserved).toEqual(["runtime-one"]);
  expect(f.canceled).toEqual(["runtime-one"]);
  expect(w.sleeps).toEqual([]);
  expect(f.launches).toEqual([]);
});

test.each(["IDENTITY_CONFLICT", "RUNTIME_CLOSED", "CONFIGURATION_DENIED"])(
  "a first-poll %s fails explicitly without waiting or releasing a possibly foreign ID",
  async (code) => {
    const f = await fixture([refused(code)]);
    const w = waitFixture();
    const failure = await f.launch(w.wait).catch((error: unknown) => error);
    expect(failure).toMatchObject({ kind: "refused", reasonCode: code });
    expect(w.sleeps).toEqual([]);
    expect(w.holds).toEqual([]);
    expect(f.canceled).toEqual([]);
    // The refusal is retired as terminal evidence, so it fences nothing later.
    expect(await f.unresolved()).toEqual([]);
  },
);

// The helper can enqueue a request durably and then fail validation or state
// sampling; such a refusal must withdraw the exact queued ID.
function durableQueue(
  f: Awaited<ReturnType<typeof fixture>>,
  code: string,
  releaseFails: () => boolean,
) {
  const queued = new Set<string>();
  let next = 0;
  f.ports.newRuntimeId = () => `runtime-${++next}`;
  f.ports.reserve = async (_config, id) => {
    f.reserved.push(id);
    queued.add(id);
    return id === "runtime-1" ? refused(code, id) : granted(id);
  };
  f.ports.cancel = async (_config, id) => {
    f.canceled.push(id);
    if (releaseFails()) throw new Error("helper unavailable");
    queued.delete(id);
    return "released";
  };
  return queued;
}

test.each(["STATE_UNAVAILABLE", "INVALID_REQUEST", "CUSTODY_UNCERTAIN"])(
  "a first-poll %s after a durable enqueue is terminal and withdrawn by exact ID",
  async (code) => {
    const f = await fixture();
    const queued = durableQueue(f, code, () => false);
    const w = waitFixture();
    const failure = await f.launch(w.wait).catch((error: unknown) => error);
    expect(failure).toMatchObject({ kind: "refused", reasonCode: code });
    expect(w.sleeps).toEqual([]);
    expect(f.reserved).toEqual(["runtime-1"]);
    expect(f.canceled).toEqual(["runtime-1"]);
    expect([...queued]).toEqual([]);
    expect(await f.unresolved()).toEqual([]);
  },
);

test("a failed withdrawal after a first-poll refusal fences the owner until exact settlement", async () => {
  const f = await fixture();
  let releaseFails = true;
  const queued = durableQueue(f, "STATE_UNAVAILABLE", () => releaseFails);
  await expect(f.launch()).rejects.toMatchObject({
    kind: "uncertain",
    message: expect.stringContaining("requires reconciliation (runtime-1)"),
  });
  await expect(f.launch()).rejects.toMatchObject({
    kind: "uncertain",
    message: expect.stringContaining("runtime-1"),
  });
  // No replacement ID was requested while the queued one is unsettled.
  expect(f.reserved).toEqual(["runtime-1"]);
  expect([...queued]).toEqual(["runtime-1"]);

  releaseFails = false;
  const ticket = await f.launch();
  expect(ticket.runtimeId).toBe("runtime-2");
  expect([...queued]).toEqual(["runtime-2"]);
  expect((await f.unresolved()).map((request) => request.requestId)).toEqual(["runtime-2"]);
});

test("a refusal after a hold withdraws the queued request exactly once", async () => {
  const f = await fixture([held(), refused("STATE_UNAVAILABLE")]);
  const w = waitFixture();
  const failure = await f.launch(w.wait).catch((error: unknown) => error);
  expect(failure).toMatchObject({ kind: "refused", reasonCode: "STATE_UNAVAILABLE" });
  expect(f.reserved).toEqual(["runtime-one", "runtime-one"]);
  expect(f.canceled).toEqual(["runtime-one"]);
  expect(f.launches).toEqual([]);
});

test("an owner lost after a hold withdraws the queued request exactly once", async () => {
  const f = await fixture([held()]);
  const reserve = f.ports.reserve;
  f.ports.reserve = async (cfg, runtimeId) => {
    if (f.reserved.length === 1) {
      f.reserved.push(runtimeId);
      throw new ProviderAdmissionBlocked("required admission owner is unavailable");
    }
    return reserve(cfg, runtimeId);
  };
  const w = waitFixture();
  const failure = await f.launch(w.wait).catch((error: unknown) => error);
  expect(failure).toMatchObject({ kind: "unavailable" });
  expect(f.canceled).toEqual(["runtime-one"]);
  expect(f.launches).toEqual([]);
});

test.each([
  ["refusal", () => refused("CONFIGURATION_DENIED")],
  ["lost owner", () => null],
])(
  "a failed withdrawal after a held %s reports reconciliation for the exact ID",
  async (_name, second) => {
    const reply = second();
    const f = await fixture([held()]);
    const reserve = f.ports.reserve;
    f.ports.reserve = async (cfg, runtimeId) => {
      if (f.reserved.length === 0) return reserve(cfg, runtimeId);
      f.reserved.push(runtimeId);
      if (reply === null)
        throw new ProviderAdmissionBlocked("required admission owner is unavailable");
      return reply;
    };
    f.ports.cancel = async (_cfg, requestId) => {
      f.canceled.push(requestId);
      throw new Error("helper unavailable");
    };
    const w = waitFixture();
    await expect(f.launch(w.wait)).rejects.toMatchObject({
      kind: "uncertain",
      message: expect.stringContaining("requires reconciliation (runtime-one)"),
    });
    expect(f.canceled).toEqual(["runtime-one"]);
  },
);

test("an owner unavailable on the first poll withdraws nothing", async () => {
  const f = await fixture();
  f.ports.reserve = async () => {
    throw new ProviderAdmissionBlocked("required admission owner is unavailable");
  };
  const w = waitFixture();
  await expect(f.launch(w.wait)).rejects.toMatchObject({ kind: "unavailable" });
  expect(f.canceled).toEqual([]);
});

test("a hold outside a wait scope withdraws its request and fails fast", async () => {
  const f = await fixture([held()]);
  const failure = await f.launch().catch((error: unknown) => error);
  expect(failure).toMatchObject({ kind: "held", reasonCode: "MEMORY_CAPACITY" });
  expect(f.reserved).toEqual(["runtime-one"]);
  expect(f.canceled).toEqual(["runtime-one"]);
});

test("a held launch polls one runtime identity and is granted exactly once", async () => {
  const f = await fixture([held("ADMISSION_FIFO"), held("ADMISSION_FIFO"), held(), granted()]);
  const w = waitFixture();
  const ticket = await f.launch(w.wait);
  expect(f.reserved).toEqual(["runtime-one", "runtime-one", "runtime-one", "runtime-one"]);
  expect(w.sleeps).toEqual([5_000, 5_000, 5_000]);
  // A notice per distinct hold reason, then one recovery.
  expect(w.holds.map((hold) => [hold.reasonCode, hold.waitedMs])).toEqual([
    ["ADMISSION_FIFO", 0],
    ["MEMORY_CAPACITY", 10_000],
  ]);
  expect(w.admitted).toEqual([expect.objectContaining({ waitedMs: 15_000 })]);
  expect(f.canceled).toEqual([]);
  ticket.spawn("/provider", []);
  expect(f.launches).toHaveLength(1);
});

test("a wait that reaches its bound withdraws the request and reports the reason", async () => {
  const f = await fixture([held("BL_EMERGENCY")]);
  const w = waitFixture({ retryIntervalMs: 4_000, timeoutMs: 10_000 });
  const failure = await f.launch(w.wait).catch((error: unknown) => error);
  expect(failure).toMatchObject({
    kind: "timeout",
    reasonCode: "BL_EMERGENCY",
    waitedMs: 10_000,
  });
  expect((failure as Error).message).toContain("gave up after waiting 10s");
  // The last sleep is clipped to the bound.
  expect(w.sleeps).toEqual([4_000, 4_000, 2_000]);
  expect(f.canceled).toEqual(["runtime-one"]);
  expect(f.launches).toEqual([]);
});

test("canceling during the wait withdraws the request without another poll", async () => {
  const f = await fixture([held()]);
  const w = waitFixture();
  w.beforeSleep(() => w.controller.abort("agent archived"));
  const failure = await f.launch(w.wait).catch((error: unknown) => error);
  expect(failure).toMatchObject({ kind: "canceled" });
  expect((failure as Error).message).toContain("agent archived");
  expect(f.reserved).toEqual(["runtime-one"]);
  expect(f.canceled).toEqual(["runtime-one"]);
});

test("a grant that lands after cancellation is returned unused", async () => {
  const f = await fixture([held(), granted()]);
  const w = waitFixture();
  const reserve = f.ports.reserve;
  f.ports.reserve = async (cfg, runtimeId) => {
    const reply = await reserve(cfg, runtimeId);
    if (f.reserved.length === 2) w.controller.abort("agent closed");
    return reply;
  };
  const failure = await f.launch(w.wait).catch((error: unknown) => error);
  expect(failure).toMatchObject({ kind: "canceled" });
  expect(f.canceled).toEqual(["runtime-one"]);
  expect(w.admitted).toEqual([]);
  expect(f.launches).toEqual([]);
});

test("a failed withdrawal keeps the request uncertain for reconciliation", async () => {
  const f = await fixture([held()]);
  f.ports.cancel = async () => {
    throw new Error("helper unavailable");
  };
  const w = waitFixture({ timeoutMs: 0 });
  await expect(f.launch(w.wait)).rejects.toMatchObject({
    kind: "uncertain",
    message: expect.stringContaining("requires reconciliation (runtime-one)"),
  });
});

test("a closed scope does not lend its wait to a later launch from the same chain", async () => {
  const f = await fixture([held()]);
  const w = waitFixture();
  let relaunch: (() => Promise<unknown>) | null = null;
  await withProviderAdmissionWait(w.wait, async () => {
    relaunch = () => f.launch();
  });
  await expect(relaunch!()).rejects.toMatchObject({ kind: "held" });
  expect(w.sleeps).toEqual([]);
});

test("worker permits use a fresh intent per attempt and withdraw only unconsumed intents", async () => {
  const f = await fixture([held(undefined, "intent-one"), granted("intent-one", null)]);
  const w = waitFixture();
  await f.permit(w.wait);
  expect(f.permitted).toEqual(["intent-one", "intent-one"]);
  expect(f.canceled).toEqual([]);
  // An acquired permit is terminal in the helper and settles at once.
  expect(await f.unresolved()).toEqual([]);

  const canceled = await fixture([held(undefined, "intent-one")]);
  const c = waitFixture();
  c.beforeSleep(() => c.controller.abort("daemon is shutting down"));
  await expect(canceled.permit(c.wait)).rejects.toMatchObject({ kind: "canceled" });
  expect(canceled.canceled).toEqual(["intent-one"]);
});

test("failed helper and late reserve response never launch hidden work", async () => {
  const f = await fixture();
  f.ports.reserve = async () => {
    throw new Error("helper timed out");
  };
  await expect(f.launch()).rejects.toThrow("helper timed out");
  expect(f.canceled).toEqual(["runtime-one"]);
  expect(f.launches).toEqual([]);
});

test("disabled gate preserves the existing argv without a reservation", async () => {
  const f = await fixture();
  f.ports.reserve = async () => {
    throw new Error("unexpected reserve");
  };
  const ticket = await prepareProviderLaunch(null, f.ports, f.journal);
  ticket.spawn("/provider", ["app-server"]);
  expect(f.launches).toEqual([{ command: "/provider", args: ["app-server"] }]);
});

test("canceling an unused ticket fences a later spawn without releasing a launched scope", async () => {
  const f = await fixture();
  freshIds(f, (id) => granted(id));
  const unused = await f.launch();
  await unused.cancelUnused();
  expect(() => unused.spawn("/provider", [])).toThrow("already used");
  const launched = await f.launch();
  launched.spawn("/provider", []);
  await launched.cancelUnused();
  expect(f.canceled).toEqual(["runtime-1"]);
  expect(f.launches).toHaveLength(1);
});

// Scripted replies that echo each fresh request ID.
function freshIds(f: Awaited<ReturnType<typeof fixture>>, reply: (id: string) => string) {
  let next = 0;
  f.ports.newRuntimeId = () => `runtime-${++next}`;
  f.ports.newWorkerIntentId = () => `intent-${++next}`;
  f.ports.reserve = async (_config, id) => {
    f.reserved.push(id);
    return reply(id);
  };
  f.ports.permit = async (_config, id) => {
    f.permitted.push(id);
    return granted(id, null);
  };
  f.ports.spawn = (command, args) => {
    f.launches.push({ command, args });
    return new ChildProcess();
  };
}

test("intent is durable before the helper call and launchable before the ticket escapes", async () => {
  const f = await fixture();
  const seen: string[] = [];
  const reserve = f.ports.reserve;
  f.ports.reserve = async (cfg, id) => {
    for (const r of await f.unresolved()) seen.push(`${r.requestId}:${r.state}:${r.owner.id}`);
    return reserve(cfg, id);
  };
  const ticket = await f.launch();
  expect(seen).toEqual(["runtime-one:admitting:agent-one"]);
  expect(await f.unresolved()).toEqual([
    expect.objectContaining({ requestId: "runtime-one", state: "launchable" }),
  ]);
  ticket.spawn("/provider", []);
  // A spawn is not settlement; the record stays for the runtime's life.
  expect(await f.unresolved()).toHaveLength(1);
});

test("an intent that cannot be persisted makes no helper call", async () => {
  const f = await fixture();
  await chmod(f.directory, 0o500);
  try {
    await expect(f.launch()).rejects.toMatchObject({ kind: "unavailable" });
  } finally {
    await chmod(f.directory, 0o700);
  }
  expect(f.reserved).toEqual([]);
});

test("a launch outside a trusted owner scope is refused before any request", async () => {
  const f = await fixture();
  await expect(prepareProviderLaunch(config, f.ports, f.journal)).rejects.toMatchObject({
    kind: "unavailable",
    message: expect.stringContaining("owner is missing"),
  });
  expect(f.reserved).toEqual([]);
});

test("a failed withdrawal fences the owner's next request until exact settlement", async () => {
  const f = await fixture();
  freshIds(f, (id) => (id === "runtime-1" ? held(undefined, id) : granted(id)));
  let releaseFails = true;
  f.ports.cancel = async (_cfg, id) => {
    f.canceled.push(id);
    if (releaseFails) throw new Error("helper unavailable");
    return "released";
  };
  const w = waitFixture();
  w.beforeSleep(() => w.controller.abort("agent archived"));
  const failure = await f.launch(w.wait).catch((error: unknown) => error);
  expect(failure).toMatchObject({
    kind: "uncertain",
    message: expect.stringContaining("requires reconciliation (runtime-1)"),
  });
  expect(((failure as Error).cause as Error).message).toBe("helper unavailable");
  expect(await f.unresolved()).toEqual([
    expect.objectContaining({
      requestId: "runtime-1",
      state: "withdrawing",
      lastFailure: expect.objectContaining({ message: "helper unavailable" }),
    }),
  ]);

  // Repeated loads for the same owner allocate no replacement request.
  for (let attempt = 0; attempt < 2; attempt++) {
    await expect(f.launch()).rejects.toMatchObject({
      kind: "uncertain",
      message: expect.stringContaining("runtime-1"),
    });
  }
  expect(f.reserved).toEqual(["runtime-1"]);

  // Another owner and this owner's permit lane are not mistaken for it.
  await f.launch(undefined, { kind: "agent", id: "agent-two" });
  await f.permit();
  expect(f.reserved).toEqual(["runtime-1", "runtime-2"]);

  releaseFails = false;
  await f.launch();
  expect(f.reserved).toEqual(["runtime-1", "runtime-2", "runtime-4"]);
  expect(new Set(f.canceled)).toEqual(new Set(["runtime-1"]));
  expect((await f.unresolved()).map((r) => [r.requestId, r.state])).toEqual(
    expect.arrayContaining([
      ["runtime-2", "launchable"],
      ["runtime-4", "launchable"],
    ]),
  );
});

// Parallel launches of one owner (an adapter starting several MCP servers) are
// serialized: each waits for the previous to become a launched component.
test("concurrent same-owner launches are serialized, and launched siblings stay", async () => {
  const f = await fixture();
  freshIds(f, (id) => granted(id));
  const tickets = await Promise.all([f.launch(), f.launch()]);
  expect(tickets.map((ticket) => ticket.runtimeId)).toEqual(["runtime-1", "runtime-2"]);
  expect(f.canceled).toEqual([]);
});

test("physical closure settles a released runtime and keeps a retained one fenced", async () => {
  const f = await fixture();
  freshIds(f, (id) => granted(id));
  f.ports.cancel = async (_cfg, id) => {
    f.canceled.push(id);
    return id === "runtime-1" ? "released" : "retained";
  };
  const first = (await f.launch()).spawn("/provider", []);
  const second = (await f.launch()).spawn("/provider", []);
  first.emit("exit", 0, null);
  second.emit("exit", null, "SIGKILL");
  await vi.waitFor(() => expect(f.canceled).toEqual(["runtime-1", "runtime-2"]));
  await vi.waitFor(async () =>
    expect(await f.unresolved()).toEqual([
      expect.objectContaining({
        requestId: "runtime-2",
        state: "launchable",
        lastFailure: expect.objectContaining({ message: expect.stringContaining("retained") }),
      }),
    ]),
  );
  // An unproved predecessor blocks this owner's next runtime.
  await expect(f.launch()).rejects.toMatchObject({
    message: expect.stringContaining("runtime-2"),
  });
  expect(f.reserved).toEqual(["runtime-1", "runtime-2"]);
});

test("a ticket whose wait was canceled is fenced at launch and withdrawn", async () => {
  const f = await fixture();
  const w = waitFixture();
  const ticket = await f.launch(w.wait);
  w.controller.abort("agent closed");
  expect(() => ticket.command("/provider", [])).toThrow("agent closed");
  expect(() => ticket.spawn("/provider", [])).toThrow("already used");
  await vi.waitFor(async () => expect(await f.unresolved()).toEqual([]));
  expect(f.canceled).toEqual(["runtime-one"]);
  expect(f.launches).toEqual([]);
});

test("a disabled gate refuses launches while the journal holds unresolved requests", async () => {
  const f = await fixture();
  await admitRequest(f.journal, "runtime-old", agentOne);
  f.journal.releaseLive("runtime-old");
  await expect(prepareProviderLaunch(null, f.ports, f.journal)).rejects.toThrow(
    "unresolved requests",
  );
  await expect(permitNewProviderWorker(null, f.ports, f.journal)).rejects.toThrow(
    "unresolved requests",
  );
});

test("admission configuration that differs from the journal binding is refused", async () => {
  const f = await fixture();
  await expect(
    withProviderAdmissionOwner(agentOne, () =>
      prepareProviderLaunch({ ...config, bytes: 2048 }, f.ports, f.journal),
    ),
  ).rejects.toThrow("differs from the journal binding");
  expect(f.reserved).toEqual([]);
});

test("stopping fences new admissions", async () => {
  const f = await fixture();
  await f.journal.stop(0);
  await expect(f.launch()).rejects.toThrow("stopping");
  expect(f.reserved).toEqual([]);
});

test("an intent binds the owner registration before the first helper call", async () => {
  const f = await fixture();
  const reserve = f.ports.reserve;
  let registered: unknown = null;
  f.ports.reserve = async (cfg, id) => {
    registered = f.journal.get(id)?.registration;
    return reserve(cfg, id);
  };
  await f.launch();
  expect(registered).toEqual(fixtureRegistration);

  const unregistered = await fixture();
  unregistered.ports.registration = () => null;
  await expect(unregistered.launch()).rejects.toThrow("owner is unavailable");
  expect(unregistered.reserved).toEqual([]);
  expect(await unregistered.unresolved()).toEqual([]);
});

test("stopping fences an escaped ticket synchronously and withdraws it", async () => {
  const f = await fixture();
  const ticket = await f.launch();
  f.journal.fence();
  expect(() => ticket.command("/provider", [])).toThrow("stopping");
  expect(f.launches).toEqual([]);
  await vi.waitFor(async () => expect(await f.unresolved()).toEqual([]));
  expect(f.canceled).toEqual(["runtime-one"]);
});

test.each([
  ["settles", false, "runtime-2"],
  ["stays unsettled", true, null],
])(
  "a parallel load waits behind a held request; when it %s the next request follows or refuses",
  async (_name, releaseFails, next) => {
    const f = await fixture();
    freshIds(f, (id) => (id === "runtime-1" ? held(undefined, id) : granted(id)));
    f.ports.cancel = async (_cfg, id) => {
      f.canceled.push(id);
      if (releaseFails) throw new Error("helper unavailable");
      return "released";
    };
    const first = f
      .launch(waitFixture({ timeoutMs: 20_000 }).wait)
      .catch((error: unknown) => error);
    const second = f.launch(waitFixture().wait).catch((error: unknown) => error);
    expect(await first).toMatchObject({ kind: releaseFails ? "uncertain" : "timeout" });
    const outcome = await second;
    if (next) {
      expect(outcome).toMatchObject({ runtimeId: next });
    } else {
      expect(outcome).toMatchObject({
        kind: "uncertain",
        message: expect.stringContaining("runtime-1"),
      });
    }
    // No replacement request was ever allocated beside the held one.
    expect(f.reserved.filter((id) => id !== "runtime-1")).toEqual(next ? [next] : []);
  },
);

test("an identity conflict after a hold is latched, fenced and never released", async () => {
  const f = await fixture([held(), refused("IDENTITY_CONFLICT")]);
  const failure = await f.launch(waitFixture().wait).catch((error: unknown) => error);
  expect(failure).toMatchObject({ kind: "refused", reasonCode: "IDENTITY_CONFLICT" });
  expect(await f.unresolved()).toEqual([
    expect.objectContaining({
      requestId: "runtime-one",
      state: "admitting",
      lastFailure: expect.objectContaining({ operation: "admit" }),
    }),
  ]);

  // The owner stays fenced, and no reconciliation path releases the ID.
  await expect(f.launch()).rejects.toMatchObject({
    kind: "uncertain",
    message: expect.stringContaining("runtime-one"),
  });
  expect(await f.journal.reconcile()).toHaveLength(1);
  expect(await f.journal.withdraw("runtime-one", "archive")).toMatchObject({
    outcome: "unroutable",
  });
  const restarted = await ProviderAdmissionJournal.open({
    directory: f.directory,
    binding: fixtureBinding,
    create: false,
    cleanupPolicy: noRetryPolicy,
    resolveRoute: scriptedRoute(),
    release: (record) => f.ports.cancel(config, record.requestId),
  });
  expect(await restarted.reconcile()).toHaveLength(1);
  expect(await restarted.settleExact("runtime-one")).toMatchObject({ outcome: "unroutable" });
  expect(f.canceled).toEqual([]);
  expect(f.reserved).toEqual(["runtime-one", "runtime-one"]);
});

// These two run last: the second leaves this file's process journal refused,
// as a daemon process with unresolved obligations must stay.
async function disposableHome(): Promise<string> {
  const home = await mkdtemp(path.join(tmpdir(), "provider-admission-home-"));
  roots.push(home);
  return home;
}

test("a stopped, clear journal finalizes so a later daemon can initialize", async () => {
  vi.stubEnv("PASEO_PROVIDER_ADMISSION", "disabled");
  try {
    for (let run = 0; run < 2; run++) {
      const home = await disposableHome();
      await initializeProviderAdmissionJournal({
        paseoHome: home,
        executionRoot: path.join(home, "runtime", "agent-executions"),
      });
      expect(getProviderAdmissionJournalStatus()).toMatchObject({ initialized: true, ready: true });
      await expect(finalizeProviderAdmissions()).rejects.toThrow("must be stopped");
      await stopProviderAdmissions();
      await finalizeProviderAdmissions();
      expect(getProviderAdmissionJournalStatus()).toMatchObject({ initialized: false });
    }
  } finally {
    vi.unstubAllEnvs();
  }
});

test("unknown journal write state refuses readiness, reconciliation and finalization", async () => {
  vi.stubEnv("PASEO_PROVIDER_ADMISSION", "disabled");
  const home = await disposableHome();
  await initializeProviderAdmissionJournal({ paseoHome: home, executionRoot: home });
  // Exercise the daemon boundary with the store's uncertain-write result. The
  // store may have a durable intent even when its in-memory inventory is empty.
  const status = vi.spyOn(ProviderAdmissionJournal.prototype, "status").mockReturnValue({
    directory: path.join(home, "runtime", "provider-admissions"),
    error: "intent may be committed: directory read failed",
    unresolved: [],
  });
  try {
    expect(getProviderAdmissionJournalStatus()).toMatchObject({
      ready: false,
      error: "intent may be committed: directory read failed",
    });
    await expect(reconcileProviderAdmissions()).rejects.toThrow("intent may be committed");
    await stopProviderAdmissions();
    await expect(finalizeProviderAdmissions()).rejects.toThrow("intent may be committed");
    expect(getProviderAdmissionJournalStatus().initialized).toBe(true);
  } finally {
    status.mockRestore();
    await stopProviderAdmissions();
    await finalizeProviderAdmissions();
    vi.unstubAllEnvs();
  }
});

test("a journal with unresolved requests refuses startup and finalization", async () => {
  vi.stubEnv("PASEO_PROVIDER_ADMISSION", "disabled");
  try {
    const home = await disposableHome();
    const directory = path.join(home, "runtime", "provider-admissions");
    const earlier = await ProviderAdmissionJournal.open({
      directory,
      binding: fixtureBinding,
      create: true,
      cleanupPolicy: noRetryPolicy,
      resolveRoute: scriptedRoute(),
      release: async () => "released",
    });
    await admitRequest(earlier, "runtime-old", agentOne);

    await expect(
      initializeProviderAdmissionJournal({
        paseoHome: home,
        executionRoot: path.join(home, "runtime", "agent-executions"),
      }),
    ).rejects.toThrow("unresolved requests while admission is not configured");
    await stopProviderAdmissions();
    await expect(finalizeProviderAdmissions()).rejects.toBeInstanceOf(ProviderAdmissionUnresolved);
    const next = await disposableHome();
    await expect(
      initializeProviderAdmissionJournal({ paseoHome: next, executionRoot: next }),
    ).rejects.toThrow("already initialized");
  } finally {
    vi.unstubAllEnvs();
  }
});
