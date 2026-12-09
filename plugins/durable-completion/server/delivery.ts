import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { CompletionStore } from "./store.js";
import type { Watch } from "../shared/contracts.js";

type Paseo = PluginHandlerContext["paseo"];

// A worker's completion notice waits this long after the first notice held
// for its recipient, so that other returns reach the recipient in the same
// message. Changing it takes a plugin reload.
export const RETURN_BATCH_MINUTES = 10;

// While this file exists in the plugin's data directory, no new notice is
// held and a batch already held goes out at once. It is read on every pass.
export const RETURN_BATCH_OFF_FILE = "return-batch.off";

export interface BatchControls {
  now(): number;
  batchingOff(): boolean;
}

export function returnBatchControls(directory: string): BatchControls {
  return {
    now: () => Date.now(),
    batchingOff: () => existsSync(path.join(directory, RETURN_BATCH_OFF_FILE)),
  };
}

export function notification(record: Watch): string {
  if (!record.outcome) throw new Error("completion_outcome_missing");
  const metadata = {
    deliveryId: record.deliveryId,
    agentId: record.agentId,
    clientMessageId: record.clientMessageId,
    ...record.outcome,
  };
  const lines = [
    "Execution outcome; apply your workspace's acceptance rules. Query the exact execution for evidence.",
  ];
  if (record.note) lines.push(record.note);
  lines.push(JSON.stringify(metadata));
  return lines.join("\n");
}

// A batch of one is exactly the single notice. A larger batch opens with its
// count, then each member's own notice in the order held, each under its own
// numbered separator so it reads alone.
export function batchNotification(members: Watch[]): string {
  if (members.length === 1) return notification(members[0]!);
  const blocks = members.map(
    (member, index) => `--- Notice ${index + 1} of ${members.length}\n${notification(member)}`,
  );
  return [`${members.length} execution outcomes, held for one message.`, ...blocks].join("\n\n");
}

// The key is fixed by the members, so a batch sent again after a restart
// carries the same key and body and the daemon's receipt deduplicates it.
export function batchMessageId(members: Watch[]): string {
  if (members.length === 1) return members[0]!.deliveryId;
  const ids = JSON.stringify(members.map((member) => member.deliveryId));
  return `completion-batch-${createHash("sha256").update(ids).digest("hex")}`;
}

export async function deliverPending(
  store: CompletionStore,
  paseo: Paseo,
  signal: AbortSignal,
  controls: BatchControls = returnBatchControls(store.directory),
): Promise<void> {
  const batchingOff = controls.batchingOff();

  // Settle each watch: resolve its outcome, check its recipient and source,
  // hold a worker's completion, and send any other notice as before.
  for (const record of store.pending()) {
    if (signal.aborted) return;
    // A batch already being delivered is sent whole below.
    if (record.heldAt && record.state === "delivering") continue;
    try {
      await settleOne(store, paseo, record, signal, controls, batchingOff);
    } catch {
      // Query/storage failures remain visible and can be retried without submitting a prompt.
      await store.save({
        ...(store.get(record.id) ?? record),
        errorCode: "completion_reconcile_failed",
      });
    }
  }

  // Send each recipient's batch once it is due.
  const recipients = new Set(
    store
      .pending()
      .filter((record) => record.heldAt)
      .map((record) => record.recipientId),
  );
  for (const recipientId of recipients) {
    if (signal.aborted) return;
    try {
      await deliverBatch(store, paseo, recipientId, signal, controls.now(), batchingOff);
    } catch {
      for (const record of store.pending()) {
        if (record.recipientId !== recipientId || !record.heldAt) continue;
        await store.save({ ...record, errorCode: "completion_reconcile_failed" });
      }
    }
  }
}

function hasParentAgent(labels: Record<string, string> | undefined, agentId: string): boolean {
  const parentAgentId = labels?.["paseo.parent-agent-id"];
  return typeof parentAgentId === "string" && parentAgentId.trim() === agentId;
}

// Idle is an admission hint, never evidence that the source completed. A
// recipient whose own last turn failed stays in error until something runs
// it, and it takes a keyed send like an idle one; waiting for idle would
// hold the notice until something else woke it.
function takesKeyedSend(status: string): boolean {
  return status === "idle" || status === "error";
}

// Each hold for a recipient is stamped after every earlier one, so stamps
// never tie and a clock stepping back cannot reorder a batch.
function holdTime(store: CompletionStore, recipientId: string, now: number): string {
  let at = now;
  for (const record of store.all()) {
    if (record.recipientId !== recipientId || !record.heldAt) continue;
    at = Math.max(at, Date.parse(record.heldAt) + 1);
  }
  return new Date(at).toISOString();
}

function byHoldTime(left: Watch, right: Watch): number {
  return Date.parse(left.heldAt!) - Date.parse(right.heldAt!);
}

// eslint-disable-next-line complexity
async function settleOne(
  store: CompletionStore,
  paseo: Paseo,
  record: Watch,
  signal: AbortSignal,
  controls: BatchControls,
  batchingOff: boolean,
): Promise<void> {
  let ready = record;
  const source = paseo.agents.ref(record.agentId);
  if (!ready.outcome) {
    const outcome = await source.execution({
      kind: "submission",
      clientMessageId: record.clientMessageId,
    });
    if (!outcome || outcome.status === "starting" || outcome.status === "running") return;
    if (outcome.status === "unknown") {
      await store.save({ ...record, state: "unknown", errorCode: "execution_outcome_unknown" });
      return;
    }
    ready = await store.save({
      ...record,
      outcome: { executionId: outcome.executionId, turnId: outcome.turnId, status: outcome.status },
      errorCode: undefined,
    });
  }

  const recipient = paseo.agents.ref(record.recipientId);
  const snapshot = (await recipient.refresh())?.agent;
  if (!snapshot || snapshot.archivedAt) {
    await store.save({ ...ready, state: "blocked", errorCode: "recipient_unavailable" });
    return;
  }
  if (
    record.requireParentOwnership &&
    !hasParentAgent((await source.refresh())?.agent.labels, record.recipientId)
  ) {
    await store.save({ ...ready, state: "blocked", errorCode: "parent_ownership_changed" });
    return;
  }

  // Only a worker's completion is held. A failed or canceled worker asks
  // the recipient to act, so its notice goes at once, as does every
  // completion while batching is switched off. A notice held before the
  // switch went off stays with its batch, which then goes at once.
  if (ready.outcome!.status === "completed" && (ready.heldAt || !batchingOff)) {
    if (!ready.heldAt) {
      await store.save({ ...ready, heldAt: holdTime(store, ready.recipientId, controls.now()) });
    }
    return;
  }

  if (!takesKeyedSend(snapshot.status) || signal.aborted) return;
  const delivering = await store.save({ ...ready, state: "delivering", errorCode: undefined });
  if (signal.aborted) return;
  try {
    // Stable keyed admission deduplicates a known delivery after plugin/daemon restart.
    // reject refuses concurrent work and never resurrects an archived recipient.
    await recipient.send(notification(delivering), {
      messageId: delivering.deliveryId,
      sourceAgentId: delivering.agentId,
      activeTurnBehavior: "reject",
    });
  } catch (error) {
    if (error instanceof Error && error.message === "agent_busy") {
      await store.save({ ...delivering, state: "pending", errorCode: "recipient_busy" });
      return;
    }
    if (error instanceof Error && error.message === "agent_archived") {
      await store.save({ ...delivering, state: "blocked", errorCode: "recipient_unavailable" });
      return;
    }
    // The provider may have accepted before the acknowledgement was lost. Never blindly retry.
    await store.save({
      ...delivering,
      state: "unknown",
      errorCode: "notification_admission_unknown",
    });
    return;
  }
  await store.save({ ...delivering, state: "delivered" });
}

// Batches for one recipient never overlap: a batch takes every completion
// held for the recipient when it forms, and no new batch forms while one is
// delivering. So a batch interrupted by shutdown is rebuilt exactly as every
// held record of that recipient from its earliest delivering member onwards
// that is delivering or delivered.
// eslint-disable-next-line complexity
async function deliverBatch(
  store: CompletionStore,
  paseo: Paseo,
  recipientId: string,
  signal: AbortSignal,
  now: number,
  batchingOff: boolean,
): Promise<void> {
  const records = store.all().filter((record) => record.recipientId === recipientId);
  const interrupted = records
    .filter((record) => record.heldAt && record.state === "delivering")
    .sort(byHoldTime);

  let members: Watch[];
  if (interrupted.length > 0) {
    const first = Date.parse(interrupted[0]!.heldAt!);
    members = records.filter(
      (record) =>
        record.heldAt &&
        Date.parse(record.heldAt) >= first &&
        (record.state === "delivering" || record.state === "delivered"),
    );
  } else {
    members = records.filter(
      (record) => record.heldAt && record.state === "pending" && record.outcome,
    );
    if (members.length === 0) return;

    // Hold while another watch for this recipient can still join, up to
    // the window counted from the earliest hold.
    const earliest = Math.min(...members.map((record) => Date.parse(record.heldAt!)));
    const windowOpen = now - earliest < RETURN_BATCH_MINUTES * 60_000;
    const awaiting = records.some((record) => record.state === "pending" && !record.outcome);
    if (!batchingOff && windowOpen && awaiting) return;
  }
  members.sort(byHoldTime);

  const recipient = paseo.agents.ref(recipientId);
  const snapshot = (await recipient.refresh())?.agent;
  if (!snapshot || snapshot.archivedAt) {
    for (const member of members) {
      if (member.state === "delivered") continue;
      await store.save({ ...member, state: "blocked", errorCode: "recipient_unavailable" });
    }
    return;
  }
  if (!takesKeyedSend(snapshot.status) || signal.aborted) return;

  // Mark members in the order held. Shutdown part way leaves the earliest
  // members delivering, and only they form the batch when it is sent again.
  for (const member of members) {
    if (member.state === "delivered") continue;
    await store.save({ ...member, state: "delivering", errorCode: undefined });
  }
  if (signal.aborted) return;
  const sending = members.map((member) => store.get(member.id)!);
  const undelivered = () =>
    sending.map((member) => store.get(member.id)!).filter((member) => member.state !== "delivered");
  try {
    await recipient.send(batchNotification(sending), {
      messageId: batchMessageId(sending),
      sourceAgentId: sending[0]!.agentId,
      activeTurnBehavior: "reject",
    });
  } catch (error) {
    if (error instanceof Error && error.message === "agent_busy") {
      // A refused batch was never admitted. A new one returns to the hold
      // and may take more members; one interrupted by shutdown keeps its
      // members, key and body, because its first send may have been
      // admitted before the restart.
      for (const member of undelivered()) {
        const state = interrupted.length > 0 ? "delivering" : "pending";
        await store.save({ ...member, state, errorCode: "recipient_busy" });
      }
      return;
    }
    if (error instanceof Error && error.message === "agent_archived") {
      for (const member of undelivered()) {
        await store.save({ ...member, state: "blocked", errorCode: "recipient_unavailable" });
      }
      return;
    }
    // The provider may have accepted before the acknowledgement was lost. Never blindly retry.
    for (const member of undelivered()) {
      await store.save({
        ...member,
        state: "unknown",
        errorCode: "notification_admission_unknown",
      });
    }
    return;
  }

  // Mark the latest held first, so shutdown part way leaves the earliest
  // member delivering and the rebuilt batch whole.
  for (const member of undelivered().toReversed()) {
    await store.save({ ...member, state: "delivered" });
  }
}
