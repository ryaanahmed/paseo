import { ChildProcess } from "node:child_process";
import { expect, test } from "vitest";
import {
  permitNewProviderWorker,
  prepareProviderLaunch,
  providerAdmissionConfig,
  ProviderAdmissionBlocked,
  withProviderAdmissionWait,
  type ProviderAdmissionHold,
  type ProviderAdmissionPorts,
  type ProviderAdmissionWait,
} from "./provider-admission.js";

const config = { helper: "/fixture/build/worker", bytes: 1024 };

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

function fixture(replies: string[] = [granted()]) {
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
    },
    spawn: (command, args) => {
      launches.push({ command, args });
      return child;
    },
    newRuntimeId: () => "runtime-one",
    newWorkerIntentId: () => "intent-one",
  };
  return { ports, launches, reserved, permitted, canceled, child };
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
  const f = fixture();
  const ticket = await prepareProviderLaunch(config, f.ports);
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
  // An exited direct child does not release custody; only the Go supervisor can.
  f.child.emit("exit", 0, null);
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
  const f = fixture([reply]);
  const w = waitFixture();
  const failure = await withProviderAdmissionWait(w.wait, () =>
    prepareProviderLaunch(config, f.ports),
  ).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(ProviderAdmissionBlocked);
  expect((failure as ProviderAdmissionBlocked).kind).toBe("uncertain");
  expect(f.reserved).toEqual(["runtime-one"]);
  expect(f.canceled).toEqual(["runtime-one"]);
  expect(w.sleeps).toEqual([]);
  expect(f.launches).toEqual([]);
});

test("a classified refusal fails explicitly without waiting or withdrawing", async () => {
  const f = fixture([refused("RUNTIME_CLOSED")]);
  const w = waitFixture();
  const failure = await withProviderAdmissionWait(w.wait, () =>
    prepareProviderLaunch(config, f.ports),
  ).catch((error: unknown) => error);
  expect(failure).toMatchObject({ kind: "refused", reasonCode: "RUNTIME_CLOSED" });
  expect(w.sleeps).toEqual([]);
  expect(w.holds).toEqual([]);
  expect(f.canceled).toEqual([]);
});

test("a refusal after a hold withdraws the queued request exactly once", async () => {
  const f = fixture([held(), refused("STATE_UNAVAILABLE")]);
  const w = waitFixture();
  const failure = await withProviderAdmissionWait(w.wait, () =>
    prepareProviderLaunch(config, f.ports),
  ).catch((error: unknown) => error);
  expect(failure).toMatchObject({ kind: "refused", reasonCode: "STATE_UNAVAILABLE" });
  expect(f.reserved).toEqual(["runtime-one", "runtime-one"]);
  expect(f.canceled).toEqual(["runtime-one"]);
  expect(f.launches).toEqual([]);
});

test("an owner lost after a hold withdraws the queued request exactly once", async () => {
  const f = fixture([held()]);
  const reserve = f.ports.reserve;
  f.ports.reserve = async (cfg, runtimeId) => {
    if (f.reserved.length === 1) {
      f.reserved.push(runtimeId);
      throw new ProviderAdmissionBlocked("required admission owner is unavailable");
    }
    return reserve(cfg, runtimeId);
  };
  const w = waitFixture();
  const failure = await withProviderAdmissionWait(w.wait, () =>
    prepareProviderLaunch(config, f.ports),
  ).catch((error: unknown) => error);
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
    const f = fixture([held()]);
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
    await expect(
      withProviderAdmissionWait(w.wait, () => prepareProviderLaunch(config, f.ports)),
    ).rejects.toMatchObject({
      kind: "uncertain",
      message: expect.stringContaining("requires reconciliation (runtime-one)"),
    });
    expect(f.canceled).toEqual(["runtime-one"]);
  },
);

test("an owner unavailable on the first poll withdraws nothing", async () => {
  const f = fixture();
  f.ports.reserve = async () => {
    throw new ProviderAdmissionBlocked("required admission owner is unavailable");
  };
  const w = waitFixture();
  await expect(
    withProviderAdmissionWait(w.wait, () => prepareProviderLaunch(config, f.ports)),
  ).rejects.toMatchObject({ kind: "unavailable" });
  expect(f.canceled).toEqual([]);
});

test("a hold outside a wait scope withdraws its request and fails fast", async () => {
  const f = fixture([held()]);
  const failure = await prepareProviderLaunch(config, f.ports).catch((error: unknown) => error);
  expect(failure).toMatchObject({ kind: "held", reasonCode: "MEMORY_CAPACITY" });
  expect(f.reserved).toEqual(["runtime-one"]);
  expect(f.canceled).toEqual(["runtime-one"]);
});

test("a held launch polls one runtime identity and is granted exactly once", async () => {
  const f = fixture([held("ADMISSION_FIFO"), held("ADMISSION_FIFO"), held(), granted()]);
  const w = waitFixture();
  const ticket = await withProviderAdmissionWait(w.wait, () =>
    prepareProviderLaunch(config, f.ports),
  );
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
  const f = fixture([held("BL_EMERGENCY")]);
  const w = waitFixture({ retryIntervalMs: 4_000, timeoutMs: 10_000 });
  const failure = await withProviderAdmissionWait(w.wait, () =>
    prepareProviderLaunch(config, f.ports),
  ).catch((error: unknown) => error);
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
  const f = fixture([held()]);
  const w = waitFixture();
  w.beforeSleep(() => w.controller.abort("agent archived"));
  const failure = await withProviderAdmissionWait(w.wait, () =>
    prepareProviderLaunch(config, f.ports),
  ).catch((error: unknown) => error);
  expect(failure).toMatchObject({ kind: "canceled" });
  expect((failure as Error).message).toContain("agent archived");
  expect(f.reserved).toEqual(["runtime-one"]);
  expect(f.canceled).toEqual(["runtime-one"]);
});

test("a grant that lands after cancellation is returned unused", async () => {
  const f = fixture([held(), granted()]);
  const w = waitFixture();
  const reserve = f.ports.reserve;
  f.ports.reserve = async (cfg, runtimeId) => {
    const reply = await reserve(cfg, runtimeId);
    if (f.reserved.length === 2) w.controller.abort("agent closed");
    return reply;
  };
  const failure = await withProviderAdmissionWait(w.wait, () =>
    prepareProviderLaunch(config, f.ports),
  ).catch((error: unknown) => error);
  expect(failure).toMatchObject({ kind: "canceled" });
  expect(f.canceled).toEqual(["runtime-one"]);
  expect(w.admitted).toEqual([]);
  expect(f.launches).toEqual([]);
});

test("a failed withdrawal keeps the request uncertain for reconciliation", async () => {
  const f = fixture([held()]);
  f.ports.cancel = async () => {
    throw new Error("helper unavailable");
  };
  const w = waitFixture({ timeoutMs: 0 });
  await expect(
    withProviderAdmissionWait(w.wait, () => prepareProviderLaunch(config, f.ports)),
  ).rejects.toMatchObject({
    kind: "uncertain",
    message: expect.stringContaining("requires reconciliation (runtime-one)"),
  });
});

test("a closed scope does not lend its wait to a later launch from the same chain", async () => {
  const f = fixture([held()]);
  const w = waitFixture();
  let relaunch: (() => Promise<unknown>) | null = null;
  await withProviderAdmissionWait(w.wait, async () => {
    relaunch = () => prepareProviderLaunch(config, f.ports);
  });
  await expect(relaunch!()).rejects.toMatchObject({ kind: "held" });
  expect(w.sleeps).toEqual([]);
});

test("worker permits use a fresh intent per attempt and withdraw only unconsumed intents", async () => {
  const f = fixture([held(undefined, "intent-one"), granted("intent-one", null)]);
  const w = waitFixture();
  await withProviderAdmissionWait(w.wait, () => permitNewProviderWorker(config, f.ports));
  expect(f.permitted).toEqual(["intent-one", "intent-one"]);
  expect(f.canceled).toEqual([]);

  const canceled = fixture([held(undefined, "intent-one")]);
  const c = waitFixture();
  c.beforeSleep(() => c.controller.abort("daemon is shutting down"));
  await expect(
    withProviderAdmissionWait(c.wait, () => permitNewProviderWorker(config, canceled.ports)),
  ).rejects.toMatchObject({ kind: "canceled" });
  expect(canceled.canceled).toEqual(["intent-one"]);
});

test("failed helper and late reserve response never launch hidden work", async () => {
  const f = fixture();
  f.ports.reserve = async () => {
    throw new Error("helper timed out");
  };
  await expect(prepareProviderLaunch(config, f.ports)).rejects.toThrow("helper timed out");
  expect(f.canceled).toEqual(["runtime-one"]);
  expect(f.launches).toEqual([]);
});

test("disabled gate preserves the existing argv without a reservation", async () => {
  const f = fixture();
  f.ports.reserve = async () => {
    throw new Error("unexpected reserve");
  };
  const ticket = await prepareProviderLaunch(null, f.ports);
  ticket.spawn("/provider", ["app-server"]);
  expect(f.launches).toEqual([{ command: "/provider", args: ["app-server"] }]);
});

test("canceling an unused ticket fences a later spawn without releasing a launched scope", async () => {
  const f = fixture();
  const unused = await prepareProviderLaunch(config, f.ports);
  await unused.cancelUnused();
  expect(() => unused.spawn("/provider", [])).toThrow("already used");
  const launched = await prepareProviderLaunch(config, f.ports);
  launched.spawn("/provider", []);
  await launched.cancelUnused();
  expect(f.canceled).toEqual(["runtime-one"]);
  expect(f.launches).toHaveLength(1);
});
