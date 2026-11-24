# Task engine

Both sides of the task lifecycle (spec/tasks.md) over a `ClientSession`:
`createTaskEngine({ session, store, prompter?, dispatcher?, acceptsUnattendedTasks? })`.

## Sending side

- `sendTask({ to, title, instructions, hints?, deliveryClass, deadlines? })`
  seals a `task_request` (fresh UUIDv7 task id) and records an `out` row in the
  task log owned by `session.instanceId`. The request always carries all three
  deadlines: the caller's values, defaults for the rest (claim: 30 s live-only,
  request retention durable; approval 30 min; overall 7 days; each capped at
  `overallMs`). A live-only task to an offline device fails with
  `TaskError("recipient_offline")` and is logged as `rejected`.
- `task_status` pushes update the log; after every reconnect the engine asks
  the server for the state of every active own task (and of received tasks not
  open in this process).
- Progress, questions, declines and results arrive as inbox items. Each item is
  applied to the log once per device (unique per peer and item id) by whichever
  process sees it first. The inbox acks every stored item, results included,
  so the server deletes a result as soon as it is stored.
- `answerInput(taskId, answer)` names the open question (`replyTo` = the
  question's item id), `cancelTask(taskId)` (frame `task_cancel`, then a
  best-effort `task_cancel` notice item), `queryStatus(taskId)`.
- A result that arrives after cancel or overall timeout of a running task is
  stored and surfaced with `late: true`.

## Events and processes

Engine events are emitted per process, but only by the process whose instance
owns the task: for an own task the instance that sent it (every process when
that instance is no longer registered / responding), for a received task the
instance that claimed it. Every process applies items stored by any process:
a timer (`pollIntervalMs`, 1 s) does a cheap `max(rowid)` / `PRAGMA
data_version` check and runs the indexed queries (inbox index on `kind,
task_id`, the task log's event sequence) only when something changed. All
contact- or agent-supplied text in events, handles and records is grouped
under `untrusted`. `TaskError` messages hold a code and a short core-generated
reason, never server or peer text.

## Receiving side

`openTask(itemId | taskId, { senderDeviceId?, declineReason? })` always opens
for `session.instanceId`:

0. Refused before anything is claimed: the sender is no longer an active
   contact (`contact_not_active`); the unattended tasks rule fails
   (`cannot_prompt`): an instance that cannot prompt runs a task only when it
   registered `acceptsUnattendedTasks` (dispatcher registration, or the engine
   option without a dispatcher) and the policy is `allow` without result
   check; a second open of the same task in this process (`already_open`, the
   task is reserved before the first await).
1. `task_claim` -> lease; heartbeats every 30 s from now on; dispatcher
   `markClaimed`.
2. Policy evaluated now (not the decision stored at arrival): `deny` ->
   `task_event policy_deny` + `task_declined` item without reason (metadata
   only in the log; `declineReason` is never sent on a policy decline);
   `ask` -> `policy_ask`, then `requestTaskApproval` through the prompter
   (decline -> `decline` + decline item with `declineReason`, which the
   connector shows in the approval prompt; no prompter / dismissed -> lease
   released, task back to `submitted`, dispatcher `releaseClaim`,
   `TaskError`); `allow` -> `policy_allow`. The unattended rule is checked again
   after the claim.
3. The handle is returned only after the server answered `running` (a lost
   answer to `policy_allow` / `approve` is resolved with a status query).

Tasks denied by policy are declined on arrival by the process that sees the
item (claim -> `policy_deny` -> `task_declined` without reason): no agent sees
them, and the log keeps only metadata (empty title). The claim is the
cross-process lock; a reconnect sweeps denied requests that were missed.

The handle (`untrusted: { title, instructions, hints }`, `deliveryClass`,
`deadlines`): `progress(note?, { percent? })`, `requestInput(question)`,
`complete(output, { filePending? })`, `fail(errorCode?, output?)`, `close()`
(releases the lease: the task ends as failed / lost), `subscribe`
(`cancelled`, `lease_lost`, `closed`, `state`).

## Result check

When the policy or the approval asked for a result check, everything that
leaves the task is checked by the user:

- results: output, error code and file announcement (`result_check`, bound to
  the SHA-256 of `resultCheckContent`; `assertResultSendApproved` runs right
  before sending). Only `fail()` with no output and no error code needs no
  check. Otherwise the result is `withheld`: nothing is sent and the task keeps
  running.
- questions: `question_check`, bound to the question's hash. A refused
  question returns `withheld`.
- progress: no free text, only the fixed "working" / "working (40%)";
  a note fails with `free_text_not_allowed`.

After `MAX_REFUSED_CHECKS` (3) refused checks a handle withholds further
results and questions without prompting (`too_many_checks`).

The outcome is stored in the log before it is sent; then the result item is
sent, then the `complete` / `fail` event.

## Questions

`requestInput` reports `request_input`, sends the question with a fixed item
id and resolves with the answer that names that item id. A send failure or
timeout rejects; the question stays open, and calling `requestInput` again
with the same text re-sends it if it was not sent and waits again. A failed
`provide_input` report keeps the answer for the next call.

## Lease loss and close

Lease loss (heartbeat answered `lease_lost`, or a pushed `failed` / `lost`):
the handle stops, emits `lease_lost`, and nothing is retried. A result produced
afterwards is still sent (the server keeps it), without an event.

After cancel or overall timeout while running, the lease stays valid until it
runs out; `complete` / `fail` then records the late outcome.

`engine.close()` abandons every open task of the process: heartbeats stop, the
leases are released (best effort; running tasks end as failed / lost), waiting
`requestInput` calls reject with `handle_closed`, handles and the engine emit
`closed`, and all timers stop.

## Task log

Tables `task_log` and `task_log_events` (store migration 5): one row per task
and direction with the last known state, policy decision, open question (and
its item id), outcome (result or decline payload) and the item id it was sent
with. `resendOutcome(sender, taskId)` re-sends the stored outcome with the same
item id, never re-running the task; when the server refuses it (result already
delivered or expired) the outcome is returned for local display. A result the
user already approved is re-sent unchanged without a new check.

Retention: decrypted content (title, outcome, open question, details of
progress, question, answer and decline events) is pruned 30 days after a task
became final (the server's result retention; `COLLAB_RETENTION_DAYS` changes
it, `contentRetentionMs`); ids, states and times stay. The same timer erases
inbox and sent content older than the retention (`inbox.pruneContent`).
