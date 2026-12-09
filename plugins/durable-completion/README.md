# Durable completion notifications

This optional server plugin watches exact, keyed agent submissions and delivers
bounded outcome metadata to an explicitly selected coordinator. It does not
launch workers, inspect their answers, parse handoffs, or grant integration
authority. SA and BandLab retain their own workspace rules and model defaults.

Install this directory explicitly on the winbox 0.18.1 port. The plugin needs
`agentExecutionOutcomes`, `onReady` and `dataDirectory`. The built-in plugin
registry leaves it disabled by default.

## Submission contract

1. Allocate a stable client message ID and a unique watch ID.
2. Register `completion.watch` through the plugin RPC API, supplying `id`,
   `agentId`, `clientMessageId`, `recipientId`, and `requireParentOwnership`.
   An optional `note` of at most 2000 characters is delivered as the line
   after the notification's opening.
3. Submit the worker prompt with that exact client message ID.
4. Query `completion.get` with the watch ID to inspect notification delivery.
5. Use `completion.cancel` to retire a watch whose submission was abandoned.

Register before submitting, so fast completion cannot outrun the subscription.
Re-registering the same watch is idempotent; changed identity is rejected. The
note is not identity: a re-registration keeps the note the watch first stored,
so a delivery replayed after restart sends the same body. Use a
new watch and submission ID for a new assignment. At most 256 watches can await
delivery per installation. Public APIs operate against the selected daemon;
execution IDs must be resolved on that same host.

Only primary foreground executions are tracked by submission. Steers,
out-of-band commands and autonomous provider turns are not new assignments.
An absent record does not establish that submission was safe to repeat.

## Delivery and recovery

A subscription remains pending while its execution is starting/running, or
while its recipient is busy. A recipient is admitted when it is idle or in
error: one whose own last turn failed stays in error until a message runs it,
so the notice is that message. A closed or initializing recipient waits.
Explicit completed, failed and canceled outcomes
produce a small notification with delivery, agent, submission, execution and
turn IDs. The plugin never requests a transcript or copies a final answer.
Permission pauses do not settle an execution. Delivery never registers a
reciprocal completion callback.

The plugin checks the requested parent relationship before delivery when
`requireParentOwnership` is true. An archived/missing recipient or changed parent
blocks delivery. The daemon's `reject` send mode refuses concurrent work without
interrupting or unarchiving the recipient. A notification remains execution
evidence; it cannot confer a workspace seat or authorize integration.

Records live in the installation's private `dataDirectory`, isolated by plugin
ID under the daemon home. Atomic file replacement survives process restart;
this does not claim transactional power-loss durability. Startup and lifecycle
events reconcile pending records; a five-second I/O timer retries pending
queries and busy recipients without creating polling agent turns.

A delivery interrupted by plugin shutdown reuses its persisted message ID and
body. Native message receipts deduplicate known accepted messages. Uncertain
admission remains `unknown`, with no automatic retry. An execution surviving
only as a running record after daemon restart is also `unknown`; idle status
cannot repair missing provider evidence. Query/storage failures stay pending
with a bounded error code. These limitations are visible through `completion.get`.

## Batched returns

A completed outcome is held for its recipient instead of sent. The recipient's
held notices go out as one message ten minutes after the first was held
(`RETURN_BATCH_MINUTES` in `server/delivery.ts`), or at once when no other watch
for that recipient still awaits an outcome. A batch of one is the single
notification above, with the same body and key. A larger batch opens with its
count, then each member's own notification in the order held under a
`--- Notice <n> of <count>` line. Failed and canceled outcomes are never held.

Each held record stores `heldAt`, so a held batch survives restart and one
already past its window goes out on the first pass. Delivery state stays per
watch: every member reads `delivered` once its batch is admitted. A batch
refused as busy returns to the hold; one interrupted by shutdown is rebuilt
from the stored hold times and sent again with the same key and body, so the
native receipt deduplicates it. Uncertain admission leaves every member
`unknown`, as for a single notification.

While `return-batch.off` exists in the plugin's data directory, nothing new is
held and a batch already held goes out at once. The file is read on every pass
and needs no reload.

## Workspace adoption

Enable one notification owner per assignment. Disable the former terminal
notification path for that assignment before adopting this plugin. Existing
SA receipts/dispatch and BL's ACPX/CakeBuild mechanisms remain until their
consumer bridges are explicitly migrated and verified. A foreground agent's
outcome never establishes the result of a detached CakeBuild job.
