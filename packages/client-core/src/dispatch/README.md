# Dispatcher

Decides which running instance (agent session) of this device gets an incoming
item. Pure local logic over the shared device store; no networking. Every write
runs in one `BEGIN IMMEDIATE` transaction, so the processes of a device never
race. All time comes from the injected clock (`now`).

## Receiving

`receive(item, policy)` takes the policy engine's decision for the item.
Whether the item needs a dialog with the user is derived from it
(`deriveNeedsDialog`): `ask`, and `allow` with a result check. A `deny`
decision is rejected (`invalid_item`); denied items never reach the
dispatcher.

Safety filters apply in both modes (`canTake`):

- an item that needs a dialog only goes to an instance that can prompt;
- a task only goes to an instance that can prompt, or to one registered with
  `acceptsUnattendedTasks: true` (an opt-in for user-configured workers,
  default false). Messages go to headless instances normally.

## Modes

Chosen per device: the stored setting `mode` wins, else the connector's
`defaultMode`. Fixed for the life of a dispatcher object: once the stored mode
differs, every write (and `heartbeat`) of an older process throws
`dispatch_mode_changed: restart session`.

- `direct`: one consumer receives every item it may take as it arrives. A
  second registration is rejected (`consumer_already_registered`) while the
  first has a fresh heartbeat; a stale one is replaced and its waiting items
  move to the new consumer. No rules, reassignment, pins or timeouts.
- `routed`: instance registry with profiles and heartbeats, ranked rules,
  thread history, pins and reassignment (below).

## Pause

The user's switch to keep collab quiet (`pause.ts`), in both modes:

- `setInstancePaused(id, true)` (`dispatch_instances.paused_at`, schema 10):
  the instance takes no new items. Its `assigned` items move to other live,
  unpaused instances or wait unassigned (event reason `paused`); what it
  acknowledged or claimed stays. For the rules a paused instance counts as
  not running: an instance pin to it, or a folder pin whose only session it
  is, holds the thread's items. Kept across re-registration; a newer
  instance taking over the same harness session id inherits it; otherwise it
  ends with the instance. Resuming places waiting items (reason `resumed`).
- `setDevicePaused(true)` (`dispatch_settings` key `paused_at`, kept across
  restarts): no instance takes anything (rule `paused`); items are received
  and wait unassigned; already assigned items stay. Resuming places them.
  A damaged value counts as paused. The receiver sends no desktop
  notifications while the device is paused.
- `pauseOf(id)` / `devicePausedAt()` for connectors, which also keep a
  paused session's hooks and watchers from reporting anything.

## Routed mode

- Registry: `register` (friendly name = folder name, `-2`, `-3`, ... on a
  case-insensitive clash, shortened to fit 64 characters; kept on
  re-registration; `renameInstance`), `heartbeat`, `reportActivity`,
  `unregister`. An optional opaque `harnessSessionId` (unique per device; the
  newest registration wins) lets other processes of the same session (hooks)
  find their instance with `findInstanceByHarnessSession`. An optional `harnessPid` (the
  harness process id, not unique) finds it with `findInstanceByHarnessPid`
  (newest responding registration first) when the session id changed
  (e.g. Claude Code `/clear`); stored since schema version 7.
  A hook that found its instance that way moves the new session id over
  with `rebindHarnessSession`.
- Liveness survives a suspended machine. Connectors heartbeat and `tick` about
  every `heartbeatIntervalMs` (a third of `staleAfterMs`, default 30 s). Each
  process remembers when it was last called: after a gap of more than two
  intervals (a clock jump, e.g. laptop sleep) it refreshes its own instances
  and expires nobody in that call. An instance only counts as silent for the
  time the deciding process was continuously awake, and a process always
  refreshes the instances it registered first.
- An instance silent for `staleAfterMs` stops responding (`goneAt` is set):
  it is no longer a candidate, and its `assigned` items move on (except items
  of threads pinned to it, which wait for it). It keeps its friendly name,
  instance pins and acknowledged items. `heartbeat` returns false; registering
  again with the same instance id restores the same row. After `GONE_GRACE_MS`
  (10 min, again counted while awake) it is removed: its instance pins expire
  (`pin_expired`) and its remaining items move.
- Rules (`rules.ts`, defined in one place): the safety filters `needs_dialog`
  and `unattended_tasks` (always first), then `manual_pin`, `git_remote`,
  `thread_affinity`, `project_name`, `file_in_workspace`, `topic`,
  `recent_activity`;
  ties after all rules go to the lowest instance id. Each rule only narrows the
  candidates the previous ones left. The deciding rule is the first after which
  one candidate is left; its name and explanation are stored on the item and in
  the event.
- Reassignment:
  - instance ended or stopped responding -> next best (checked on every write
    of a process that has been awake long enough);
  - `assigned` (not acknowledged) for `ignoreTimeoutMs` (default 10 min,
    counted while awake) -> next best excluding every instance that already
    ignored it; only in `tick()`. Items of a thread pinned to their current
    instance are exempt;
  - `takeItem` on request.
    Claimed and done items never move. Connectors call `acknowledge` when an item
    is shown to the model, replied to or taken; otherwise it moves after the
    ignore timeout even in an active session.
- Pins (`moveThreads`): a folder pin survives restarts and holds the thread's
  items unassigned while no session is open in that folder; an instance pin
  (by id or friendly name) ends with that instance (`pin_expired` event) and
  holds the thread's items while that instance is not responding. Unclaimed
  items of moved threads move at once; the handoff note is stored on the pin
  and carried by the events. A session registering in a pinned folder only
  pulls items that are not already with a running session satisfying the pin.
  Folder pins match the exact folder path (no subfolders; case-sensitive).

## Session focus and topics

See `spec/topics.md`. `setInstanceFocus(id, { text, by, lock })` sets or
clears an instance's focus (one line, 1 to 200 bytes) in `dispatch_focus`
(schema 13); each change is a `focus_set` event. An agent (`by: "agent"`)
cannot change a locked focus or lock it (`focus_locked`) and makes at most
`MAX_AGENT_FOCUS_CHANGES` changes per hour (`focus_rate_limited`); the user
can. `focusOf(id)` also reports `exposedAt`, when the session was first shown
contact content: `acknowledge`, `takeItem` and claiming set it; connectors call
`markExposed` for any text with an untrusted-data frame they show (tool results,
hook text, live mode events). Asking the user before an exposed session's agent changes its
focus is the connector's job. The focus, lock and exposure move to a newer
instance of the same harness session and are deleted with the instance.

The `topic` rule (`topic.ts`) scores attended candidates only (can prompt,
not an unattended worker): per distinct word of the item's `hints.topic`, 2
when it is a word of the focus, else 1 when it is a non-generic word of a
folder or repository name; the best scores remain. Words: NFKC, lowercase,
split on non-alphanumerics and camelCase, at least 3 characters (numbers
excepted), no stop words. Migration 13 inserts `topic` before
`recent_activity` in a stored custom rule order.

## Threads

Thread ids are chosen by the sender, so a thread is always keyed by
`(senderDeviceId, threadId)` (`ThreadRef`): history, affinity, pins, moves and
events. One contact can never join or steer another contact's thread.

## Events

Writes append to `dispatch_events`; after the commit each dispatcher delivers
new rows to its subscribers, marked `local` (this process) or `remote`
(another process, picked up by `poll()` / `tick()`). Delivery is exactly once
per subscriber and process, in log order, also when a subscriber writes while
being called (the cursor advances before callbacks run; a nested write's
events are delivered by the running delivery, so a write called from a
subscriber returns no events). `onUnassigned` fires only for local events, so
"open a session" is shown once per device. `pendingFor(instanceId)` is the
polling alternative.

## Retention

`tick()` (both modes) prunes events after a day, and `done` items and thread
history after 30 days.

## Tables (schema version 3)

| table                     | purpose                                                                                                                                                                                                  |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dispatch_settings`       | per-device overrides: `mode`, `rule_order`, `ignore_timeout_ms`, `stale_after_ms` (JSON values)                                                                                                          |
| `dispatch_instances`      | registry: instance id, friendly name (+ lowercase key, unique), folders, git remotes (JSON), can prompt, accepts unattended tasks, harness, harness session id (unique), activity, heartbeat, gone since |
| `dispatch_items`          | one row per incoming item, keyed by (`sender_device_id`, `item_id`) like the inbox: thread key, kind, needs dialog, hints (JSON), state, assignment, deciding rule, explanation, ignored by, done at     |
| `dispatch_thread_history` | which instance handled which item of which thread `(sender_device_id, thread_id)`, and when (`assigned`, `acknowledged`, `claimed`, `taken`, `handled`)                                                  |
| `dispatch_pins`           | `(sender_device_id, thread_id)` -> folder or instance, label as the user named it, handoff note, created, created by                                                                                     |
| `dispatch_focus`          | per instance: focus text, locked, set at/by, exposed at, agent rate limit window (schema 13)                                                                                                             |
| `dispatch_events`         | shared event log (assigned, reassigned, unassigned, pin_expired, focus_set)                                                                                                                              |

Item states: `unassigned`, `assigned`, `acknowledged` (the instance engaged:
no inactivity move), `claimed` (set by the task engine via `markClaimed`;
`releaseClaim` when the lease is lost, announced as `assigned` /
`claim_released` when the claimer is still there), `done`.

## Untrusted input

Instance ids, thread ids, item ids and sender device ids are validated, as are
hints (protocol `TaskHints`). Hint text is untrusted: explanations quote it
JSON-escaped and shortened to 80 code points. Hinted file paths are accepted
only as relative paths (absolute ones are ignored), normalized, without `..`;
existence is checked with `lstat` on each component under the realpath of the
workspace folder, and a symlink is only followed when it stays inside. Nothing
is read. The checks run before the write lock is taken (the rules only look the
results up), at most `MAX_FILE_CHECKS_PER_ITEM` (200) per item.
