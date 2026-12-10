# Task lifecycle

Status: draft, protocol version 1.

The task state machine is implemented as a pure function, `transitionTask(state, event)`,
in `packages/protocol/src/tasks.ts`, shared by server and clients. JSON Schemas for the
state and event shapes are in `schemas/task-state.json` and `schemas/task-event.json`.
Versioning rules for all schemas are in `versioning.md`.

## Naming

All state names, event names and other protocol enum values are lowercase snake_case
(`awaiting_approval`, `live_only`). The vocabulary is aligned with A2A where it overlaps
(submitted, input_required, completed, failed, cancelled, rejected); A2A is not adopted.
A2A spells some of these differently (`input-required`, `canceled`); a future A2A bridge
must map the names.

## States

Active (the task can still change):

| State             | Meaning                                                      |
| ----------------- | ------------------------------------------------------------ |
| submitted         | Accepted by the server, waiting for an instance to claim it. |
| claimed           | An instance holds the claim lease; policy not yet evaluated. |
| awaiting_approval | Receiving device policy is "ask"; waiting for the user.      |
| running           | The receiving agent is executing the task.                   |
| input_required    | The receiving agent asked the sender a question.             |

Final (the status never changes again):

| State     | Meaning                                                          |
| --------- | ---------------------------------------------------------------- |
| completed | Finished; encrypted result available.                            |
| failed    | Carries `reason`: `error` (agent reported failure) or `lost`     |
|           | (execution lease lost; never retried automatically).             |
| declined  | Refused by device policy (deny) or by the user.                  |
| expired   | A deadline passed. Carries `reason` (which deadline) and         |
|           | `wasRunning`.                                                    |
| cancelled | Cancelled by the sender, or by the server (`reason`: a device    |
|           | was revoked, an account deleted or a contact removed). Carries   |
|           | `wasRunning`.                                                    |
| rejected  | Live-only task submitted while no recipient instance was online. |

State values:

| Status                    | Shape                                                                        |
| ------------------------- | ---------------------------------------------------------------------------- |
| all active, completed,    | `{ "status": "<state>" }`                                                    |
| declined, rejected        |                                                                              |
| failed                    | `{ "status": "failed", "reason": "error" \| "lost" }`                        |
| expired, before running   | `{ "status": "expired", "reason": <expiry reason>, "wasRunning": false }`    |
| expired, while running    | `{ "status": "expired", "reason": "overall_timeout", "wasRunning": true,`    |
|                           | `  "outcome"?: "completed" \| "failed" }`                                    |
| cancelled, before running | `{ "status": "cancelled", "wasRunning": false, "reason"?: <cancel reason> }` |
| cancelled, while running  | `{ "status": "cancelled", "wasRunning": true,`                               |
|                           | `  "reason"?: <cancel reason>, "outcome"?: "completed" \| "failed" }`        |

Expiry reasons: `claim_timeout`, `approval_timeout`, `overall_timeout`. `wasRunning` is
true when the task was in `running` or `input_required` at the moment it was cancelled or
expired; then the agent may have run and had side effects. Only the overall deadline can
expire a running task. `outcome` is set once a late result has been accepted (see "Late
results"). `reason` on `cancelled` is absent when the sender cancelled. The server sets a
cancel reason when it cancels a task itself: `device_revoked` (the sender or recipient
device was revoked), `account_deleted` (the account of the sender or recipient device
was deleted) or `contact_removed` (one of the two devices removed the other as a
contact, `transport.md` section 6.2).

## Events

| Event            | Raised by        | Meaning                                           |
| ---------------- | ---------------- | ------------------------------------------------- |
| submit           | server           | Sender submits a task. Carries `deliveryClass`    |
|                  |                  | (`durable` or `live_only`) and `recipientOnline`. |
| claim            | receiving device | An instance takes the claim lease.                |
| claim_timeout    | server           | Claim deadline passed while unclaimed.            |
| lease_lost       | server           | Lease not renewed by heartbeat in time.           |
| policy_allow     | receiving device | Device policy allows the task.                    |
| policy_ask       | receiving device | Device policy requires user approval.             |
| policy_deny      | receiving device | Device policy denies the task.                    |
| approve          | receiving device | User approved.                                    |
| decline          | receiving device | User declined.                                    |
| approval_timeout | server           | Approval deadline passed.                         |
| request_input    | receiving device | Agent asks the sender a question.                 |
| provide_input    | sender           | Sender answered the question (reported to the     |
|                  |                  | server by the lease holder, see below).           |
| complete         | receiving device | Agent finished successfully.                      |
| fail             | receiving device | Agent (or the user) gave up with an error.        |
| cancel           | sender           | Sender cancels the task.                          |
| overall_timeout  | server           | Overall deadline passed.                          |
| device_revoked   | server           | Sender or recipient device revoked.               |
| account_deleted  | server           | Account of the sender or recipient deleted.       |
| contact_removed  | server           | The two devices are no longer contacts.           |
| late_result      | receiving device | A result arrived after cancel or overall timeout. |
|                  |                  | Carries `outcome`: `completed` or `failed`.       |

## Transition table

`(none)` is a task that does not exist yet. Any pair not listed is forbidden and
`transitionTask` returns `{ ok: false, error: { code: "invalid_transition", ... } }`.

| From                       | Event                                   | To                              |
| -------------------------- | --------------------------------------- | ------------------------------- |
| (none)                     | submit (durable)                        | submitted                       |
| (none)                     | submit (live_only, recipient online)    | submitted                       |
| (none)                     | submit (live_only, no recipient online) | rejected                        |
| any existing state         | submit                                  | unchanged, `duplicate: true`    |
| submitted                  | claim                                   | claimed                         |
| submitted                  | claim_timeout                           | expired (claim_timeout)         |
| claimed                    | lease_lost                              | submitted                       |
| claimed                    | policy_allow                            | running                         |
| claimed                    | policy_ask                              | awaiting_approval               |
| claimed                    | policy_deny                             | declined                        |
| awaiting_approval          | lease_lost                              | submitted                       |
| awaiting_approval          | approve                                 | running                         |
| awaiting_approval          | decline                                 | declined                        |
| awaiting_approval          | approval_timeout                        | expired (approval_timeout)      |
| running                    | request_input                           | input_required                  |
| running                    | complete                                | completed                       |
| running                    | fail                                    | failed (error)                  |
| running                    | lease_lost                              | failed (lost)                   |
| input_required             | provide_input                           | running                         |
| input_required             | fail                                    | failed (error)                  |
| input_required             | lease_lost                              | failed (lost)                   |
| submitted, claimed,        | cancel                                  | cancelled, wasRunning false     |
| awaiting_approval          |                                         |                                 |
| submitted, claimed,        | overall_timeout                         | expired (overall_timeout),      |
| awaiting_approval          |                                         | wasRunning false                |
| running, input_required    | cancel                                  | cancelled, wasRunning true      |
| running, input_required    | overall_timeout                         | expired (overall_timeout),      |
|                            |                                         | wasRunning true                 |
| any active state           | device_revoked, account_deleted,        | cancelled (reason = the event), |
|                            | contact_removed                         | wasRunning as for `cancel`      |
| cancelled or expired,      | late_result                             | same status, `outcome` recorded |
| wasRunning, no outcome yet |                                         |                                 |

## Rules

- At most once: once a task has reached `running`, a lost lease ends it as
  `failed` with reason `lost`. It is never put back to `submitted`, because side
  effects may already have happened. The sender resubmits explicitly with a new task ID.
- A lease lost before running (`claimed` or `awaiting_approval`) returns the task to
  `submitted` so another instance can claim it. Nothing has executed yet, so this is safe.
  If the task was in `awaiting_approval`, the next claim asks the user again.
- `complete` is only accepted from `running`: an agent waiting for input cannot have
  finished. `fail` is accepted from `running` and `input_required`, so an agent or user
  that gives up while waiting has a clean exit. Failing is always safe for at-most-once.
- Final states accept no events, including `cancel`, except `late_result` as described
  below.
- `claimed` and `input_required` have no deadline of their own. They are bounded only by
  the overall deadline (which always applies, see "Deadlines") and by lease loss.

### Duplicate submissions

Task IDs are sender-generated UUIDv7 strings. The server deduplicates submissions by
the pair (sender device, task ID), never by the task ID alone, so one sender cannot
collide with another sender's task by reusing its ID. A `submit` for a task that
already exists is idempotent: `transitionTask` returns `{ ok: true, state, duplicate:
true }` with the existing state unchanged, and the task never runs twice. A duplicate
whose server-visible request fields (`deliveryClass`, `deadlines`) differ from the
stored ones is answered with the `conflict` error by the server and does not change
the task. A new copy of the request is relayed only while the task is still
`submitted`; afterwards (in particular once the task is final) it is refused with
`conflict` (see "Server task engine"). Deduplication lasts only as long as the server
keeps the task record (see "Retention"): a client must never resend a submission
whose task is final, and must not resend one older than `MAX_DEADLINE_MS`; it submits
a new task with a new task ID instead.

### Late results

Cancelling a running task is best effort, and the overall deadline can pass while the
agent is still working. In both cases the task becomes final at once (`cancelled` or
`expired` with `wasRunning: true`), so the sender sees the final status immediately.
The agent may still finish, and the outcome of an action that did happen must not be
lost. Therefore:

- `acceptsLateResult(state)` is true for `cancelled` and `expired` (`overall_timeout`)
  states with `wasRunning: true` and no `outcome` yet. It is false for a task cancelled
  by the server (any cancel reason): the two devices can no longer exchange items.
- For such a state the server still accepts and stores a `task_result` item, and the
  state machine records it with the `late_result` event: the status does not change,
  `outcome` is set to `completed` or `failed`, and the result is retained and delivered
  like any other result.
- A second late result, or a late result for any other state, is `invalid_transition`.
- Tasks cancelled or expired before running (`wasRunning: false`) never ran, so no
  result can exist for them.

## Deadlines

Deadlines are relative durations in milliseconds set by the sender in
`TaskRequestPayload.deadlines` (`claimMs`, `approvalMs`, `overallMs`). Relative values
avoid sender clock skew.

- Anchor: the claim and overall deadlines are measured from the server's receipt of
  the submission. The approval deadline (`approvalMs`, or the default window
  `DEFAULT_APPROVAL_WINDOW_MS` = 30 min when absent) is measured from the moment the
  task first entered `awaiting_approval`: it is the time the user has to answer, so the
  same value means the same thing whenever the task is claimed. The server never uses
  the timestamp inside the task ID (it is sender-controlled).
- No reset: a task that returns to `submitted` after a lost lease keeps its original
  deadlines. A live-only task with a short claim deadline that loses its lease after the
  claim deadline has passed therefore expires (`claim_timeout`) as soon as it is back in
  `submitted`. The approval window starts at the first entry into
  `awaiting_approval` only, so a flapping instance cannot extend it by re-claiming.
- `claimMs` applies while the task is `submitted`; `approvalMs` while it is
  `awaiting_approval`; `overallMs` in every active state.
- Cap: every value is at most `MAX_DEADLINE_MS` = 7 days, the request retention
  (`REQUEST_RETENTION_MS`). Larger values are rejected by the schema.
- Consistency: `claimMs` and `approvalMs` must not exceed `overallMs` when both are set.
  (This refinement is not expressible in the JSON Schema.)
- Default overall deadline: when the sender sets no `overallMs`, the server applies
  `DEFAULT_OVERALL_DEADLINE_MS` = 7 days. So every task ends within 7 days of submission.

## Server-visible fields

The payload is end-to-end encrypted, but the server must enforce delivery class and
deadlines. The envelope header therefore carries, as authenticated (AEAD associated
data) server-visible fields, the `deliveryClass` of every item, the `taskId` of task
items, and the `deadlines` of a task request. The task request payload carries
`taskId`, `deliveryClass` and `deadlines` too (`TaskRequestHeaderFields`). `deadlines`
is mandatory in the header of every `task_request` (the empty map when the payload sets
none) and forbidden on every other kind (`envelopes.md` section 4): it is the server's
one-bit signal that an item is a submission, and adds no metadata the server would not
learn anyway (it creates a task record). The receiver checks that the decrypted payload
matches the header (`taskRequestMatchesHeader`) and rejects the item when it does not,
including a `task_request` header without `deadlines`; an absent payload `deadlines`
equals the empty header map. The server acts only on the header.

## Payloads

Payload schemas are in `packages/protocol/src/payloads.ts` and
`schemas/item-payload.json`. Kinds in protocol version 1: `message`, `group_invite` and `group_join` (`groups.md`), `task_request`,
`task_progress`, `task_input_request`, `task_input_answer`, `task_result`,
`task_declined`, `task_cancel`, `receipt`, `signal`. Receipts, signals and the
optional structured `data` of `message`, `task_request`, `task_progress` and
`task_result` are specified in `signals.md`.

- `task_result` is discriminated by `status`: `completed` (optional `filePending`) or
  `failed` (optional `errorCode`, a lowercase snake_case string of at most 64
  characters, for the sender's agent to tell failure kinds apart).
- `task_declined` is sent by the receiver when the task is declined by policy or by the
  user, with an optional short single-line `reason`.
- `task_input_answer` carries `replyTo`, the item id of the `task_input_request` it
  answers (optional in the schema; clients always send it and take an answer only for
  the question it names).
- `file_transfer` is reserved for a future version. It is not part of the version 1
  payload union, which rejects it; the kind name must never be reused for anything else.

### Size limits

`MAX_INLINE_PAYLOAD_BYTES` = 1 MiB (1,048,576 bytes) is the limit on the plaintext
deterministic CBOR encoding of one payload. Envelope and AEAD overhead are budgeted
separately. All field limits are in UTF-8 bytes (not characters), and are chosen so
that the worst case of every payload kind stays below the inline limit:

| Field                          | Limit (bytes) |
| ------------------------------ | ------------- |
| message text                   | 786,432       |
| task title                     | 512           |
| task instructions              | 786,432       |
| progress note                  | 16,384        |
| input question, input answer   | 65,536        |
| result output                  | 786,432       |
| file name (`filePending.name`) | 255           |
| decline reason                 | 1,024         |
| failed result `errorCode`      | 64            |
| `data.type`                    | 128           |
| `data.body`                    | 65,536        |
| receipt `itemIds`              | 64 ids        |
| hints: project name            | 256           |
| hints: repo remote             | 2,048         |
| hints: file paths              | 50 x 1,024    |
| hints: topic                   | 200           |
| group name                     | 128           |
| invite member handles          | 50 x 299      |
| key package (base64url chars)  | 16,384        |

Worst cases (all optional fields present, every string at its limit): hints about
52 KiB; `data` about 64 KiB; `task_request` about 885 KiB (instructions, title, hints,
data and IDs); `message` about 885 KiB; `task_result` about 833 KiB; `receipt` about
2.5 KiB. The test `size budget` in
`payloads.test.ts` checks every kind. A result whose output does not fit must be
returned with `filePending` (output then carries a summary).

JSON Schema cannot express byte lengths. The exported schemas carry `maxLength` equal to
the byte limit (a weaker bound, since a code point is at least one byte) plus the
annotation `x-maxUtf8Bytes`; implementations in other languages must enforce the byte
limit themselves.

### Text

- Every string must be well formed: lone surrogates are rejected everywhere.
- Single-line fields (title, project name, repo remote, file paths, topic, file names,
  decline reason) reject all control characters (C0, DEL, C1), format characters (Unicode
  category Cf: bidi controls, zero-width characters, BOM) and line/paragraph separators.
  This prevents spoofing what the user approves (bidi "Trojan Source" tricks).
- Multi-line fields (message text, instructions, notes, questions, answers, output)
  reject C0 controls other than tab, line feed and carriage return, plus DEL and C1, so
  NUL and terminal escape sequences cannot be carried. Format characters are allowed
  there (needed for some scripts); renderers must still treat the text as untrusted.

## Identifiers

Item, task, thread and instance IDs are UUIDv7 (RFC 9562): time-ordered, with random
bits. The embedded timestamp is chosen by the generating device and is untrusted: the
server and clients never use it for retention, ordering or deadlines. IDs reveal their
creation time, which the server already sees from traffic timing.

## Message delivery states

One-way messages have no lifecycle beyond `sent` -> `delivered` -> `read`. States only
advance (`isMessageStateAdvance`). Only the recipient device reports `delivered`
(stored on the device) and `read`, with `receipt` items (`signals.md` section 3). The
server's `sent` answer is not a delivery state: `queued` (stored on the server) or
`pushed` (sent to a connected instance of the recipient, not yet confirmed).

## Server task engine

Frames:
`packages/protocol/src/task-frames.ts`. The server tracks each task by (sender device,
task ID) with `transitionTask`. It stores only IDs, states, timestamps and deadlines.
It learns the state from two sources: envelope headers (submission, results) and the
task control frames below. Request content, results, questions, answers and decline
reasons stay end-to-end encrypted.

### Task items in the send path

Every `task_event` or `result` envelope that passes the `send` checks
(`transport.md` section 5.1) is classified before it is stored or pushed. The item
goes from device X to device Y with task ID T:

1. A `task_event` with `deadlines` is a submission of task (X, T) (only a
   `task_request` carries `deadlines`, and it always does). If task (X, T) exists and
   is addressed to Y it is a duplicate (below); addressed to another device:
   `conflict`. If task (Y, T) addressed to X exists: `conflict` (for one pair of
   devices and one task ID at most one task exists, in one direction). Otherwise a new
   task (X, T) is created.
2. Otherwise, a task (Y, T) addressed to X exists: the item belongs to the receiving
   side of Y's task (progress, input request, declined, result). It is relayed
   (results: see below).
3. Otherwise, a task (X, T) addressed to Y exists: the item belongs to the sending side
   of X's own task (input answer, cancel notice). A `result` item: `forbidden`.
   Otherwise it is relayed.
4. Otherwise: `forbidden`, the same answer as for a task of other devices (no oracle).
   An item without a task never creates one.

Submission (rule 1, new task):

- The task starts as `submitted`. A `live_only` task with no recipient instance online
  is recorded as `rejected`, and the item is answered with `recipient_offline`.
- Limits: at most 1000 active (non-final) tasks per sending device and 5000 per
  account; above that the item is answered with `rate_limited` and no task is created.
- Rejected submissions store no item, so they have their own bounds: at most 60 per
  sending device and minute (token bucket; above it `rate_limited`, no record), and at
  most 1000 `rejected` records per sending device and 5000 per account (kept 24 hours,
  see "Retention"). Above the record caps the answer is still `recipient_offline`, but
  no record is kept: a resend with that task ID is then handled as a new submission.
- Claim and overall deadlines are absolute server times: receipt + `claimMs`,
  `overallMs`. Defaults: claim = the server's live-only claim deadline (30 s) for
  `live_only`, the request retention (7 days) for `durable`; overall =
  `DEFAULT_OVERALL_DEADLINE_MS`. A `durable` task can only be claimed while its request
  item is queued, so its claim deadline (sender-set or default) is capped by the
  expiry of the queued item (request retention, capped by the account's retention
  entitlement). The approval deadline is set when the task first enters
  `awaiting_approval` (see "Deadlines").

Duplicate submission (rule 1, existing task): if `deliveryClass` and all three deadline
values equal the stored ones (absent equals absent):

- The same item again (same item ID): idempotent. While the item is still queued, or
  the task is still `submitted`, the `send` is answered as usual (the queue answers a
  stored item with its state); otherwise `conflict`.
- A new copy (new item ID, re-encrypted): relayed only while the task is `submitted`
  (nothing has been claimed yet, so a lost first delivery can be repaired); it
  replaces an older copy that is still queued and undelivered. In every other state,
  in particular once the task is final, it is refused with `conflict` and neither
  stored nor pushed. A `rejected` live-only task must be resubmitted with a new task
  ID.
- In every case the sender device gets a `task_status` with the current state.
- If the values differ: `conflict`. Ciphertexts cannot be compared: every encryption
  differs, and the original item may already be acked.

Results (rule 2, kind `result`):

- Accepted only for a task that has been running: `running`, `input_required`,
  `completed`, `failed` (including `lost`: the worker may finish after its lease ran
  out), or `cancelled`/`expired` with `wasRunning`. Refused with `forbidden` for tasks
  that have not run (yet): `submitted`, `claimed`, `awaiting_approval`, `declined`,
  `rejected`, cancelled or expired before running.
- At most one result per task: once a result item has been accepted, any other result
  item is refused with `forbidden`. A resend of the accepted item (same item ID) is
  idempotent while that item is still queued; once the sender has acked it, the resend
  is refused with `forbidden` (it is not stored a second time).
- A result item does not change the state. The outcome is reported by the lease holder
  with `task_event complete|fail`. The result item and the event may arrive in either
  order: a result that arrives while the task is still running is stored and delivered
  at once, and the task stays `running` until the event. If the lease is lost before
  the event, the task ends as `failed` (`lost`), and the stored result still reaches
  the sender.

Ended before delivery: when a task becomes final while its request item is still
queued and was never delivered (for example cancelled or expired before the recipient
came online), the server deletes that item, so the recipient never shows a task that
has already ended. The `task_status` push tells connected devices.

### Frames

All frames are canonical CBOR maps on the device WebSocket (`transport.md` section
2). Client frames take an optional `ref`, which is echoed in the answer or `error`.

| `t`                 | Direction | Fields                                     | Answer                             |
| ------------------- | --------- | ------------------------------------------ | ---------------------------------- |
| `task_claim`        | receiver  | `sender`, `taskId`                         | `task_lease`, or `error`           |
| `task_heartbeat`    | receiver  | `leaseId`                                  | `task_lease` (renewed), or `error` |
| `task_event`        | receiver  | `leaseId`, `event`                         | `task_status`, or `error`          |
| `task_release`      | receiver  | `leaseId`                                  | `task_status`, or `error`          |
| `task_cancel`       | sender    | `taskId`                                   | `task_status`, or `error`          |
| `task_status_query` | either    | `taskId`, `sender?`                        | `task_status`, or `error`          |
| `task_lease`        | server    | `sender`, `taskId`, `leaseId`, `expiresAt` | -                                  |
| `task_status`       | server    | `sender`, `taskId`, `state`                | -                                  |

- `task_claim`: only instances of the recipient device. Unknown task, or a task of
  another device: `not_found` (no oracle). Final: `invalid_transition` (except the
  late-result case below). Held by
  another instance: `conflict`. A claim from the instance that already holds the lease
  returns the same lease, renewed.
- Leases last `TASK_LEASE_MS` (90 s) from the grant or the last renewal. Holders send
  `task_heartbeat` every `TASK_HEARTBEAT_INTERVAL_MS` (30 s). Each accepted
  `task_event` also renews the lease. A lease is valid only from the holder's device
  and instance; otherwise `lease_lost`.
- Restarts: at startup, before it accepts connections, the server extends every lease
  that would expire before `start + TASK_LEASE_MS` to that time (a lease within a
  late-result window stays capped by the window). A restart or crash therefore does not
  end running tasks: workers reconnect and renew as usual, and a worker that does not
  come back loses its lease `TASK_LEASE_MS` after the start. A lease the server already
  tried to end before it stopped (its settle backed off) is not extended, so a restart
  never revives it. Claim, approval and overall deadlines are not extended (they are
  the sender's terms).
- `task_event.event` is one of `policy_allow`, `policy_ask`, `policy_deny`, `approve`,
  `decline`, `request_input`, `provide_input`, `complete`, `fail`, applied with
  `transitionTask`. A forbidden event: `invalid_transition`. A task that a deadline
  has just expired: `expired`. `provide_input` is reported by the lease holder once it
  has received the sender's answer (the answer itself is an end-to-end encrypted
  `task_input_answer` item).
- Worker contract (at most once): the lease holder must not start executing until the
  server has confirmed `running`, i.e. it has received the `task_status` answer (with
  its `ref`) to its `policy_allow` or `approve`. A local policy decision alone is not
  enough. A `lease_lost` or `expired` answer to any lease frame (or a `task_status`
  push with a state it does not hold the task in) means the instance no longer owns the
  task and must stop.
- Late results: after `cancel` or `overall_timeout` while running, the task has a
  late-result window that ends `TASK_LATE_RESULT_GRACE_MS` (15 min) after the overall
  deadline (or after the final transition, if that is later). Within the window the
  lease stays valid while the worker renews it (renewals never extend it past the
  window). A `complete` or `fail` event on that lease is recorded as `late_result`
  with outcome `completed` or `failed`, and the lease ends. If the lease ran out (for
  example the worker restarted), an instance of the recipient device may send
  `task_claim` again within the window: it gets a new lease for the final task, valid
  only to report the late outcome (any other event: `invalid_transition`). While
  another instance still holds a live lease: `conflict`. After the window, or once an
  outcome is recorded, `task_claim` answers `invalid_transition`; the outcome is then
  not recorded, but a result item is still accepted and delivered (see "Results").
  The result item is the authoritative record for the sender; `outcome` is best effort.
- `task_release` gives up the lease: the same as a lost lease (`submitted` before
  running, `failed` (`lost`) when running).
- `task_cancel`: only the sender device. Final tasks: `invalid_transition`.
- `task_status_query`: without `sender`, an own task. With `sender`, a task addressed
  to the asking device. Otherwise `not_found`.
- Every task frame counts against a per-connection budget (burst 200, then 20 frames
  per second); above it the frame is answered with `rate_limited` and has no effect.
- `task_status` is pushed on every transition to all instances of the sender device.
  On the receiving side it goes to the lease holder, or to all instances of the
  recipient device when the task is unclaimed or returns to `submitted` (this is how
  the device learns that it can claim the task again). The device keeps the request in
  its local inbox, so it is not sent again. The instance that sent the frame gets the
  frame once, with its `ref`.

### Deadlines and sweeper

A sweeper (at least every 5 s, more often when `COLLAB_SWEEP_INTERVAL_SECONDS` is
shorter, plus a check before each frame or item that touches a
task) applies due deadlines in time order. It works in bounded batches and yields to
the event loop between them; what is left waits for the next run. The time of a
deadline transition (and so `finalAt`) is the deadline itself, not the moment the
sweeper noticed it. A record whose state cannot be parsed is quarantined: logged by
key and taken out of the due set, never acted on, without stopping the sweeper. A
transition that fails is retried after a minute, never in a loop. Ties go to the
overall deadline first:

- `submitted` past the claim deadline: `claim_timeout`.
- `awaiting_approval` past the approval deadline: `approval_timeout`.
- Lease expired: `lease_lost` (`claimed` and `awaiting_approval` go back to
  `submitted` and can expire at once if their claim deadline has passed; `running` and
  `input_required` end as `failed` with reason `lost`).
- Any active state past the overall deadline: `overall_timeout`, with `wasRunning`.

### Retention

An active task always ends within its overall deadline (7 days at most). Final records
are deleted after:

- `rejected`: 24 hours after the rejection (no item is stored for it).
- Tasks that never ran and have no result (`declined`, cancelled or expired before
  running): the request retention (7 days) after the final transition.
- All others: the result retention (30 days) after the later of the final transition
  and the accepted result.

Both retentions are capped by the account's retention entitlement as far as the server
learns it from the stored items of the task: the expiry the delivery path gave the
queued request and result item (which includes the entitlement cap). A `live_only`
task that never stored an item uses the server defaults. Deleting a device deletes its
tasks.

### Revoked devices

When a device is revoked, its active tasks (as sender or as recipient) are cancelled
with reason `device_revoked` (`wasRunning` as for `cancel`) and the status is pushed
to the other device. This happens right away when the device is revoked (by itself or
through the admin API) and when its connections are closed, and otherwise within the
sweep interval (a periodic job). A task cancelled this way takes no late result.

### Deleted accounts

When an account is deleted (`control-plane.md` section 6), every active task whose
sender or recipient device belongs to the account is cancelled with reason
`account_deleted` in the same transaction, and the status is pushed to the other
device. Then the account's devices are deleted, and with them their task records and
every item queued for or by them (also items and results owed to devices of other
accounts). A later `task_status_query` for such a task answers `not_found`.

### Removed contacts

When a device removes a contact (`DELETE /v1/contacts/:deviceId`, `transport.md`
section 6.2), or the control plane removes it (`DELETE
/admin/v1/contacts/:deviceA/:deviceB`, `control-plane.md` section 6), every active task between the two devices (in either direction) is
cancelled with reason `contact_removed` in the same transaction and the status is
pushed to both devices. The final records are kept for the usual retention.
