# Policy engine

Decides what happens with an incoming message or task from a contact device
(`allow`, `ask`, `deny`, plus whether the user checks a task result before it is
sent), and is the only code that changes those rules after a user confirmation.

## Trust boundary

Trusted:

- Code in this process that holds a `Store`. It can write `policy_rules`
  directly through `store.db`; the guarantees below only hold for writes made
  through this module.
- The `UserPrompter` the connector passes in. It must show a real dialog that
  only the user can answer (e.g. MCP elicitation), never a tool result or a
  message the model can produce.
- The `ContactDirectory`. It must be backed by local, user-confirmed contact
  records.

Never trusted:

- The model (agent) and anything it says, including names it supplies.
- Contacts and the text they send (task titles, instructions).
- Results produced by the agent while following contact instructions.
- The server, including its same-account hint.

So "the policy only changes after a user confirmation" holds only if:

1. Connectors never expose raw store access, SQL, or a rule writer as a tool.
2. The prompter shows a dialog the model cannot answer.
3. The contact directory reports `ownDevice: true` only for devices the user
   confirmed locally as their own. The server's same-account information is a
   hint for suggesting the label, never the label itself.
4. Connectors render prompts as described below.
5. The model cannot run code or write files as the user outside its project
   (in particular not in the device data dir). `device.db` is plain SQLite:
   any process of the same user can rewrite `policy_rules` or replace a
   review file, and no prompt appears. Nothing in this module can detect
   that; the harness configuration must prevent it (for Claude Code:
   permission deny rules plus the Bash sandbox, see the user guide).

## Contacts

Every API takes a device id; the own-device label and the display name are
resolved inside the core through a `ContactDirectory`
(`lookup(deviceId) -> { localName, ownDevice } | undefined`). Records must be
plain objects with own properties; anything other than an own
`ownDevice: true` counts as a stranger. The real directory comes with the
contacts work package; until then pass `emptyContactDirectory`, which fails
closed (every device is a stranger, dialogs show the device id).

## Evaluation

Precedence: contact rule, then the `own_devices` group rule (only for confirmed
own devices), then the default rule, then the built-in default. The most
specific rule wins whatever its effect.

A stored row with a known action that cannot be read makes the decision for
that action `deny` with `source: "invalid_rule"` and an `error` to show; it
never falls through to a looser rule. Rows with unknown actions or groups
(written by a newer client) are skipped.

Dispatcher note: a task runs fully automatically only when
`effect === "allow" && !resultCheck`. An auto-allowed task whose rule has
`resultCheck: true` still needs a result check prompt when it completes, so it
may only be routed to an instance that can prompt, never to a headless session.

## Writes

Only `proposePolicyChange` (after a `policy_change` prompt answered "confirm")
and `applyAlwaysAllowFromApproval` (after a task approval answered
"always_allow") write rules. Every write increments the policy revision
(`meta.policy_revision`).

- An always-allow approval expires after `APPROVAL_TTL_MS` (10 minutes), is
  single use, and is refused (`approval_stale`) if any rule changed since the
  prompt was shown.
- `proposePolicyChange` re-reads the rule and the revision inside the write
  transaction and returns `stale` without writing if anything changed while
  the prompt was open.
- Deny rules never carry a result check.

## Result check

`requestResultCheck` shows the recipient (local name and device id), the total
size, a head and a tail excerpt, and how many characters are not shown. The
full result is written to an owner-only (0600) file in
`<dataDir>/result-review/` (directory 0700) while the prompt is open; its path
is in the prompt so the user can inspect everything before sending. The file is
removed when the prompt is answered; leftovers older than a day are pruned.

A "send" answer must echo the prompt's `resultSha256`. The returned
`ResultSendApproval` is bound to that hash and the recipient: sending code must
call `assertResultSendApproved(approval, recipient, result)` right before
sending and send exactly that `result`.

Everything a result sends is covered: with an error code or a file
announcement the prompt shows them (`errorCode`, `filePending`, as untrusted
fields) and the review file and hash cover `resultCheckContent` (a fixed header
with those fields, then the output); without them the file is the output
exactly. The approval is also bound to the result status.

## Question check

While a task's result check is on, a question the agent asks the task sender
needs `requestQuestionCheck` (prompt kind `question_check`): the same layout as
the result check (recipient, size, head and tail, owner-only review file), a
"send" answer must echo `questionSha256`, and sending code calls
`assertQuestionSendApproved(approval, recipient, question)` right before
sending.

## Rendering prompts (connectors)

- Show core-generated text first: contact `display`, `notice`, `summary`,
  `description`. Contact names in it are escaped and always followed by the
  device id.
- Show contact- or agent-supplied text (title, instructions, result excerpts)
  after that, inside one clearly delimited block marked as untrusted. It must
  never appear above or among the core-generated fields.
- Never hide the "not shown" information of a partial excerpt.
- Prompt text is sanitized in the core: NFC, no control or format characters,
  no private-use, surrogate or unassigned code points, no invisible fillers, at
  most 2 combining marks per character, collapsed blank lines, at most 20 lines
  per excerpt. Confusable letters (e.g. Cyrillic in a Latin name) are not
  removed; the device id next to every name is the reliable identifier.
