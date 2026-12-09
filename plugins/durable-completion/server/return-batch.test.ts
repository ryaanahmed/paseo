import { mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { CompletionStore } from "./store.js";
import {
  RETURN_BATCH_MINUTES,
  RETURN_BATCH_OFF_FILE,
  batchMessageId,
  deliverPending,
  notification,
  returnBatchControls,
} from "./delivery.js";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories.map((directory) => rm(directory, { recursive: true, force: true })),
  );
  directories.length = 0;
});

const start = Date.parse("2026-12-09T12:00:00.000Z");

// One seat with several workers out, each watched for the seat. The fake
// daemon keeps a receipt per message key as Paseo does: the same key and
// body is admitted once, and the same key with another body is refused.
async function fleet(workers: string[]) {
  const directory = await mkdtemp(path.join(tmpdir(), "paseo-return-batch-"));
  directories.push(directory);
  const store = new CompletionStore(directory);
  await store.initialize();
  for (const worker of workers) {
    await store.watch({
      id: `watch-${worker}`,
      agentId: worker,
      clientMessageId: `submission-${worker}`,
      recipientId: "seat",
      requireParentOwnership: true,
      note: `Plan row: docs/plans/x.md#${worker}. Write this result into that row.`,
    });
  }
  const status = new Map(workers.map((worker) => [worker, "running"]));
  const seat = { status: "idle", archivedAt: null as string | null };
  const receipts = new Map<string, string>();
  const received: string[] = [];
  const send = vi.fn(async (text: string, options: { messageId: string }) => {
    const previous = receipts.get(options.messageId);
    if (previous !== undefined) {
      if (previous !== text) throw new Error("agent_request_key_conflict");
      return;
    }
    receipts.set(options.messageId, text);
    received.push(text);
  });
  const paseo = {
    agents: {
      ref: (id: string) => ({
        execution: async ({ clientMessageId }: { clientMessageId: string }) => {
          const worker = clientMessageId.slice("submission-".length);
          return {
            executionId: `execution-${worker}`,
            turnId: `turn-${worker}`,
            status: status.get(worker),
          };
        },
        refresh: async () => ({
          agent:
            id === "seat"
              ? { status: seat.status, archivedAt: seat.archivedAt }
              : { labels: { "paseo.parent-agent-id": "seat" } },
        }),
        send,
      }),
    },
  } as unknown as PluginHandlerContext["paseo"];

  let clock = start;
  const controls = { ...returnBatchControls(directory), now: () => clock };
  const tick = (target = store) =>
    deliverPending(target, paseo, new AbortController().signal, controls);
  const advance = (minutes: number) => {
    clock += minutes * 60_000;
  };
  const restart = async () => {
    const restarted = new CompletionStore(directory);
    await restarted.initialize();
    return restarted;
  };
  const off = (on: boolean) => {
    const file = path.join(directory, RETURN_BATCH_OFF_FILE);
    return on ? writeFile(file, "") : unlink(file);
  };
  return { directory, store, status, seat, send, received, tick, advance, restart, off };
}

function blocks(text: string): string[] {
  return text.split("\n\n");
}

it("holds two completions inside the window and sends them as one message", async () => {
  const test = await fleet(["a", "b", "c"]);
  test.status.set("a", "completed");
  await test.tick();
  expect(test.send).not.toHaveBeenCalled();
  expect(test.store.get("watch-a")).toMatchObject({
    state: "pending",
    heldAt: new Date(start).toISOString(),
    outcome: { status: "completed" },
  });

  test.advance(3);
  test.status.set("b", "completed");
  await test.tick();
  expect(test.send).not.toHaveBeenCalled();

  test.advance(RETURN_BATCH_MINUTES - 3);
  await test.tick();
  expect(test.send).toHaveBeenCalledTimes(1);
  const a = test.store.get("watch-a")!;
  const b = test.store.get("watch-b")!;
  const [text, options] = test.send.mock.calls[0]!;
  expect(blocks(text)).toEqual([
    "2 execution outcomes, held for one message.",
    `--- Notice 1 of 2\n${notification(a)}`,
    `--- Notice 2 of 2\n${notification(b)}`,
  ]);
  expect(text).toContain("Plan row: docs/plans/x.md#a.");
  expect(text).toContain("Plan row: docs/plans/x.md#b.");
  expect(options).toEqual({
    messageId: batchMessageId([a, b]),
    sourceAgentId: "a",
    activeTurnBehavior: "reject",
  });
  expect(options.messageId).toMatch(/^completion-batch-[0-9a-f]{64}$/);

  // Delivery state stays per watch; the worker still out is untouched.
  expect(a.state).toBe("delivered");
  expect(b.state).toBe("delivered");
  expect(test.store.get("watch-c")).toMatchObject({ state: "pending" });
  expect(test.store.get("watch-c")?.outcome).toBeUndefined();
  await test.tick();
  expect(test.send).toHaveBeenCalledTimes(1);
});

it("counts the window from the first notice held, not the last", async () => {
  const test = await fleet(["a", "b", "c"]);
  test.status.set("a", "completed");
  await test.tick();
  test.advance(RETURN_BATCH_MINUTES - 1);
  test.status.set("b", "completed");
  await test.tick();
  test.advance(1 - 1 / 60_000);
  await test.tick();
  expect(test.send).not.toHaveBeenCalled();
  test.advance(1 / 60_000);
  await test.tick();
  expect(test.send).toHaveBeenCalledTimes(1);
  expect(blocks(test.send.mock.calls[0]![0])[0]).toBe(
    "2 execution outcomes, held for one message.",
  );
});

it("sends a lone completion at once and unchanged when no other watch is out", async () => {
  const test = await fleet(["a"]);
  test.status.set("a", "completed");
  await test.tick();
  const record = test.store.get("watch-a")!;
  expect(record.state).toBe("delivered");
  expect(test.send).toHaveBeenCalledTimes(1);
  expect(test.send).toHaveBeenCalledWith(notification(record), {
    messageId: record.deliveryId,
    sourceAgentId: "a",
    activeTurnBehavior: "reject",
  });
  expect(test.send.mock.calls[0]![0].split("\n")[0]).toBe(
    "Execution outcome; apply your workspace's acceptance rules. Query the exact execution for evidence.",
  );
});

it("sends the batch at once when the last watch out completes", async () => {
  const test = await fleet(["a", "b"]);
  test.status.set("a", "completed");
  await test.tick();
  test.advance(2);
  test.status.set("b", "completed");
  await test.tick();
  expect(test.send).toHaveBeenCalledTimes(1);
  expect(test.received).toHaveLength(1);
  expect(blocks(test.received[0]!)).toHaveLength(3);
  expect(test.store.get("watch-a")?.state).toBe("delivered");
  expect(test.store.get("watch-b")?.state).toBe("delivered");
});

it("does not hold a failed or canceled worker's notice", async () => {
  const test = await fleet(["a", "b", "c"]);
  test.status.set("a", "completed");
  test.status.set("b", "failed");
  await test.tick();
  const failed = test.store.get("watch-b")!;
  expect(failed.heldAt).toBeUndefined();
  expect(test.send).toHaveBeenCalledTimes(1);
  expect(test.send).toHaveBeenCalledWith(notification(failed), {
    messageId: failed.deliveryId,
    sourceAgentId: "b",
    activeTurnBehavior: "reject",
  });
  expect(test.store.get("watch-a")?.state).toBe("pending");

  test.status.set("c", "canceled");
  await test.tick();
  expect(test.store.get("watch-c")).toMatchObject({ state: "delivered" });
  expect(test.store.get("watch-c")?.heldAt).toBeUndefined();
  // Nothing is out any more, so the held completion follows at once.
  expect(test.store.get("watch-a")?.state).toBe("delivered");
  expect(test.send).toHaveBeenCalledTimes(3);
});

it("keeps a held batch across restart and sends it once its window has passed", async () => {
  const test = await fleet(["a", "b", "c"]);
  test.status.set("a", "completed");
  test.status.set("b", "completed");
  await test.tick();
  const heldAt = test.store.get("watch-a")!.heldAt;
  expect(heldAt).toBeDefined();

  test.advance(5);
  const reloaded = await test.restart();
  await test.tick(reloaded);
  expect(test.send).not.toHaveBeenCalled();
  expect(reloaded.get("watch-a")?.heldAt).toBe(heldAt);

  // A daemon down past the window sends on its first pass.
  test.advance(20);
  const restarted = await test.restart();
  await test.tick(restarted);
  expect(test.send).toHaveBeenCalledTimes(1);
  expect(blocks(test.received[0]!)[0]).toBe("2 execution outcomes, held for one message.");
  expect(restarted.get("watch-a")?.state).toBe("delivered");
  expect(restarted.get("watch-b")?.state).toBe("delivered");
});

it.each([
  ["before any member was marked delivered", ["delivering", "delivering"]],
  ["part way through marking members delivered", ["delivering", "delivered"]],
])("sends an interrupted batch again with the same key and body, %s", async (_case, states) => {
  const test = await fleet(["a", "b"]);
  test.status.set("a", "completed");
  test.status.set("b", "completed");
  await test.tick();
  expect(test.received).toHaveLength(1);
  const [text, options] = test.send.mock.calls[0]!;

  // The daemon admitted the batch; the plugin stopped before recording it.
  await test.store.save({ ...test.store.get("watch-a")!, state: states[0] as "delivering" });
  await test.store.save({ ...test.store.get("watch-b")!, state: states[1] as "delivering" });
  const restarted = await test.restart();
  await test.tick(restarted);
  expect(test.send).toHaveBeenCalledTimes(2);
  expect(test.send.mock.calls[1]).toEqual([text, options]);
  expect(test.received).toHaveLength(1);
  expect(restarted.get("watch-a")?.state).toBe("delivered");
  expect(restarted.get("watch-b")?.state).toBe("delivered");
});

it("sends only the members marked before shutdown when the batch was never sent", async () => {
  const test = await fleet(["a", "b", "c"]);
  test.status.set("a", "completed");
  test.status.set("b", "completed");
  await test.tick();
  await test.store.save({ ...test.store.get("watch-a")!, state: "delivering" });
  const restarted = await test.restart();
  await test.tick(restarted);
  const a = restarted.get("watch-a")!;
  expect(test.send).toHaveBeenCalledWith(notification(a), {
    messageId: a.deliveryId,
    sourceAgentId: "a",
    activeTurnBehavior: "reject",
  });
  expect(a.state).toBe("delivered");
  expect(restarted.get("watch-b")?.state).toBe("pending");
});

it("retries a refused batch send without a duplicate", async () => {
  const test = await fleet(["a", "b"]);
  test.send.mockRejectedValueOnce(new Error("agent_busy"));
  test.status.set("a", "completed");
  test.status.set("b", "completed");
  await test.tick();
  expect(test.send).toHaveBeenCalledTimes(1);
  expect(test.received).toHaveLength(0);
  for (const id of ["watch-a", "watch-b"]) {
    expect(test.store.get(id)).toMatchObject({ state: "pending", errorCode: "recipient_busy" });
    expect(test.store.get(id)?.heldAt).toBeDefined();
  }

  await test.tick();
  expect(test.send).toHaveBeenCalledTimes(2);
  expect(test.send.mock.calls[1]).toEqual(test.send.mock.calls[0]);
  expect(test.received).toHaveLength(1);
  expect(test.store.get("watch-a")?.state).toBe("delivered");
  expect(test.store.get("watch-b")?.state).toBe("delivered");
  await test.tick();
  expect(test.send).toHaveBeenCalledTimes(2);
});

it("keeps an interrupted batch whole when its resend is refused", async () => {
  const test = await fleet(["a", "b"]);
  test.status.set("a", "completed");
  test.status.set("b", "completed");
  await test.tick();
  const first = test.send.mock.calls[0]!;
  await test.store.save({ ...test.store.get("watch-a")!, state: "delivering" });
  await test.store.save({ ...test.store.get("watch-b")!, state: "delivering" });
  const restarted = await test.restart();
  test.send.mockRejectedValueOnce(new Error("agent_busy"));
  await test.tick(restarted);
  expect(restarted.get("watch-a")?.state).toBe("delivering");
  expect(restarted.get("watch-b")?.state).toBe("delivering");
  await test.tick(restarted);
  expect(test.send.mock.calls[2]).toEqual(first);
  expect(test.received).toHaveLength(1);
  expect(restarted.get("watch-a")?.state).toBe("delivered");
});

it("waits for a busy seat and does not retry an uncertain batch admission", async () => {
  const test = await fleet(["a", "b"]);
  test.seat.status = "running";
  test.status.set("a", "completed");
  test.status.set("b", "completed");
  await test.tick();
  expect(test.send).not.toHaveBeenCalled();
  expect(test.store.get("watch-a")?.state).toBe("pending");

  test.seat.status = "idle";
  test.send.mockRejectedValueOnce(new Error("agent_request_outcome_unknown"));
  await test.tick();
  await test.tick();
  expect(test.send).toHaveBeenCalledTimes(1);
  for (const id of ["watch-a", "watch-b"]) {
    expect(test.store.get(id)).toMatchObject({
      state: "unknown",
      errorCode: "notification_admission_unknown",
    });
  }
});

it("blocks every member when the seat is archived", async () => {
  const test = await fleet(["a", "b", "c"]);
  test.status.set("a", "completed");
  test.status.set("b", "completed");
  await test.tick();
  test.seat.archivedAt = "2026-12-09";
  test.advance(RETURN_BATCH_MINUTES);
  await test.tick();
  expect(test.send).not.toHaveBeenCalled();
  expect(test.store.get("watch-a")?.state).toBe("blocked");
  expect(test.store.get("watch-b")?.state).toBe("blocked");
  // A watch still running learns of the archive once its outcome is known.
  expect(test.store.get("watch-c")?.state).toBe("pending");
});

it("sends every notice at once while the off switch exists", async () => {
  const test = await fleet(["a", "b", "c", "d"]);
  test.status.set("a", "completed");
  await test.tick();
  expect(test.send).not.toHaveBeenCalled();

  // The switch is read on the next pass: the held notice goes at once, and
  // a new completion is sent alone without being held.
  await test.off(true);
  test.status.set("b", "completed");
  await test.tick();
  const a = test.store.get("watch-a")!;
  const b = test.store.get("watch-b")!;
  expect(b.heldAt).toBeUndefined();
  expect(test.received).toEqual([notification(b), notification(a)]);
  expect(a.state).toBe("delivered");
  expect(b.state).toBe("delivered");

  // Removing the file holds again.
  await test.off(false);
  test.status.set("c", "completed");
  await test.tick();
  expect(test.store.get("watch-c")).toMatchObject({ state: "pending" });
  expect(test.store.get("watch-c")?.heldAt).toBeDefined();
  expect(test.send).toHaveBeenCalledTimes(2);
});

it("never stamps two holds for one seat with the same time", async () => {
  const test = await fleet(["a", "b", "c"]);
  test.status.set("a", "completed");
  test.status.set("b", "completed");
  await test.tick();
  const a = Date.parse(test.store.get("watch-a")!.heldAt!);
  const b = Date.parse(test.store.get("watch-b")!.heldAt!);
  expect(b).toBeGreaterThan(a);
});
