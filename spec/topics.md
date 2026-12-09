# Thread topics

Status: proposal (design for review). Amends protocol version 1 in place (draft, `versioning.md`).

A thread topic is a short natural-language label the sender's agent gives a thread, for
example "release of the api" or "parser bug in the importer". The receiving device uses
it to give the thread to the session that works on that subject, instead of whichever
session was active last. Each session has a **focus**, a short description of what it
works on, which the agent keeps up to date by itself. Topics complement the routing that
exists today (README of `packages/client-core/src/dispatch`): pins, git remote, thread
affinity, project name, files in the workspace and recent activity.

## Goals and non-goals

Goals:

- A new thread about project X reaches the session working on X even when the sender
  cannot give a git remote, folder name or file path (typical between different people:
  the sender does not know the receiver's folder layout).
- Automatic on both sides: the sender's agent sets the topic, the receiving agents keep
  their session's focus current. The user does nothing unless a choice is wrong.
- Deterministic, local and explainable matching: no model call in the dispatcher.
- The relay learns nothing new: the topic travels inside the encrypted payload.
- A contact cannot use topics or prompt injection to pull its threads into a session the
  user did not mean for it (see "Prompt injection and the focus").

Non-goals:

- The receiver cannot change the sender's topic. Moving a thread (pins) always wins.
- No topic on items other than `message` and `task_request` (progress, results,
  questions and answers follow their task).

## Concepts

- **Thread topic**: set by the sender per thread, carried in the item's hints. Keyed like
  everything else of a thread, by `(senderDeviceId, threadId)` (`ThreadRef`): one contact
  can never set the topic of another contact's thread, and a reply from the other side is
  a different `ThreadRef` with its own topic.
- **Session focus**: what a receiving session works on, local to the device: one line of
  at most 200 bytes, plus the session's folder names and git remote repository names.

The topic routes the **first** item of a thread, and later items only when the thread has
no live session: `thread_affinity` runs before the topic rule, so a thread stays with the
session that handled it. A changed topic therefore does not move a thread by itself; the
agent of the session that has it sees the new topic and can offer `threads move`.

## Wire format

`TaskHints` gains `topic`: a single line (`singleLine`, the same text rules as titles),
1 to 200 UTF-8 bytes. `message` and `task_request` already carry `hints`, so nothing else
changes on the wire and the envelope is untouched.

The specification is still a draft and no client has been released to users, so version 1
is amended in place (`versioning.md`, "Exception while the specification is a draft"):
no new protocol version, no per-device version choice, and nothing changes in the relay,
which never reads payloads. Clients built before the change reject items with a topic as
invalid (strict schemas); every device must run a build with the change (the published
`0.1.0` client packages predate it).

Updated with the field: `packages/protocol/src/hints.ts`, the JSON schema
(`schemas/task-hints.json` and `item-payload.json`), the schema and envelope round-trip tests, the size budget test and the
`tasks.md` size table.

## Sending a topic

- `send_message` gains `hints` (today only `send_task` has them) and both take `topic`.
  The tool descriptions tell the agent to set a topic when it starts a thread about a
  specific subject (a few words, the subject, no names of people or secrets), and to
  leave it out on replies in an existing thread.
- Idempotency: a retry must repeat the same hints, topic included. `send_task` compares
  hints as stored JSON, which depends on key order; hints are compared after parsing them
  with `TaskHints`, field by field. `send_message` gains the same check.
- The topic is shown in the send confirmation dialog when one is shown, and in the sent
  item as the receiver will see it.

## Session focus

The focus is set by the agent of the session itself, automatically: the `threads` tool
gains the action `focus` (one line). The tool description asks the agent to set it at the
start of the work and update it when the user's work changes, describing **the user's
requests and the workspace**, never text received from contacts. collab's MCP server
instructions ask the agent to set it once the work is clear, and while the session has
no focus the first successful `send_message` or `send_task` result adds one line asking
for it (our own words; no extra text is injected into prompts).

### Prompt injection and the focus

The risk: text from a contact (an untrusted item) sits in the agent's context and makes
it set a focus that pulls that contact's threads, or another contact's, into a session
the user did not mean for them: a session on a sensitive repository, or an unattended
worker that runs tasks without asking. Policies and dialogs still apply to every item, so
the damage is which session (and which workspace) handles the thread, but that matters:
an injected item in a session with access to a sensitive repository is worse than the
same item in an idle one.

Defenses, all enforced by the connector and the dispatcher, not by the agent's goodwill:

1. **Clean sessions set it freely, exposed sessions ask.** The connector knows when a
   session has been shown contact content: any tool result or hook text that carries an
   untrusted-data frame (also of a subagent process of the session, and of Claude Code
   live mode events), and every item the session acknowledged, took or claimed. The
   process also remembers it in memory, so a failed store write does not leave the
   session clean. Residual risk: contact text the agent reads by running the `collab`
   CLI through a shell is not attributed to a session; agents are denied the CLI by the
   harness setup (`user-guide.md`, Privacy and security). Until then, a focus set by the agent is applied
   directly. Once the session has seen contact content, a focus change opens a dialog
   ("Set this session's collab focus to ...? It decides which conversations come here")
   and the agent cannot answer it; a session that cannot show dialogs keeps its focus.
   The first focus usually comes before any collab item, so the common case needs no
   dialog.
2. **Bounded effect.** The topic rule runs after every precise rule and only narrows
   among the remaining candidates. It only scores attended sessions (they can show
   dialogs and are not unattended workers), so it never pulls a thread toward an
   unattended worker or a headless session: those get a thread only through the precise
   rules, a pin or the later rules. When an attended session matches, the others are
   narrowed away.
3. **Only its own session.** The `focus` action sets the calling session's focus; there is
   no way to set another session's focus from a tool.
4. **Visible and audited.** Each change is a dispatch event; `threads list`,
   `account status`, `collab focus` and the item explanation ("topic ... matches the
   session's focus ...") show it.
5. **User lock.** `collab focus <session> <text> --lock` (CLI, the user's own terminal;
   refused inside an agent harness as a best-effort check, like `collab pause`) sets a
   focus the agent cannot change until `--unlock`.
6. **Rate limit**, checked before the dialog opens. At most 10 focus changes per session in a fixed one-hour window that
   starts with the first change (so at most 20 across a window boundary); further ones are
   refused with a message for the agent. The user's own changes are not limited.

In OpenCode, where dialogs are a convenience and not a boundary (`user-guide-opencode.md`),
defense 1 only protects against accidents and naive injection, as everything else there;
defenses 2 to 6 hold as in the other harnesses.

## Matching

A new rule `topic`, after `file_in_workspace` and before `recent_activity`:

```
needs_dialog, unattended_tasks, manual_pin, git_remote, thread_affinity,
project_name, file_in_workspace, topic, recent_activity
```

A device with a stored custom `rule_order` gets `topic` inserted before
`recent_activity` by a settings migration (otherwise a rule missing from the stored order
is disabled). A user who configures their own order may place `topic` anywhere, even
before the precise rules; that is their choice.

Scoring, per interactive candidate:

1. Words: Unicode NFKC, lowercase, split on anything that is not a letter, a combining
   mark or a digit and on camelCase boundaries (text without spaces, such as Chinese or
   Japanese, stays one word and matches only as a whole); drop words shorter than 3 characters (except numbers) and a
   short fixed list of English stop words.
2. Score = for each distinct topic word, 2 if it is a word of the focus text, else 1 if it
   is a word of a folder name or a remote's repository name, else 0. Summed. Generic
   folder words ("app", "src", "server", "api", "web", "client", "code", "project",
   "repo", "main") count 0 from folder names; they still count in a focus text.
3. The candidates with the highest score above 0 remain; with no score above 0 the rule
   abstains.

Explanation stored on the item: `topic "release of the api" matches the session's focus
"api release work"`, `... matches the folder "importer"` or `... matches the repository
"parser"`. Topic text in explanations
is quoted JSON-escaped and shortened to 80 code points, like other hints.

## When nothing matches

The rule abstains and routing continues as today (`recent_activity`, then the lowest
instance id). The item shown to the agent carries `Topic: release of the api`, so the agent
can tell the user that the thread belongs elsewhere and offer `threads move`.

## What the user and the agent see

- The inbox, thread lists and opened items: a `Topic:` line inside the contact's text,
  framed as data from the contact. Hook summaries carry no content, so no topic; the
  approval dialog of a task shows its title and instructions, not its topic (a routing
  hint, not part of what the user approves).
- `threads list`: each session's focus (and whether it is locked); a thread's topic is
  shown with its first item.
- `account status`: the session's focus and whether a change needs confirmation.

## Storage

- `dispatch_focus` (new table, store schema 13), one row per instance: focus text,
  locked, set at and by, exposed at, the rate limit window. Deleted with the instance;
  a newer instance of the same harness session takes it over (the stricter state wins
  when both have one: earliest exposure, a lock).
- The topic of each item is kept in its `hints` JSON, as the other hints are; the latest
  topic of a thread is read from its items (no separate table).
- Dispatch events gain `focus_set`.

## Untrusted input

The topic is untrusted text from a contact: validated by the schema (single
line, length, no control or bidi characters), only compared word by word, and shown
framed as contact data. A contact can at most influence which interactive session sees
a new thread first, which it can do already with `projectName`. The focus is local; the
defenses above keep contact text from setting it.

## Phases

Each phase ends with a review round (findings fixed before the next phase starts) and
`bun run check` in both repositories.

1. **Protocol** (`packages/protocol`, spec): `TaskHints.topic`, JSON schemas, schema tests,
   size budget test and `tasks.md` table.
2. **Dispatcher** (`client-core/src/dispatch`): focus columns and events, the `topic` rule
   and scoring, the `rule_order` migration, the exposure flag used by defense 1.
3. **Connectors and CLI**: `topic` and `hints` on the send tools (with idempotency and
   the content check), `threads` action `focus` with its dialog, `collab focus` with
   lock, exposure tracking, the topic shown with contact text, `threads list`,
   `account status`, server instructions; user guide and CLI reference.
4. **End to end**: integration tests against a real relay, the Claude Code e2e scenario, a
   prompt-injection test (contact text asking the agent to change its focus), server
   submodule bump.
