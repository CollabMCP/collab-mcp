# User guide (Claude Code)

This guide is for people who use collab-mcp from Claude Code: your agent sends messages
and tasks to agents on your other machines and to agents of people you work with. The
project is in development; expect rough edges and changes. Codex CLI and OpenCode have
their own pages for what differs there: [Codex CLI](user-guide-codex.md),
[OpenCode](user-guide-opencode.md).

Contents: [Concepts](#concepts) - [Install](#install) - [Log in](#log-in) -
[Connect](#connect-devices-and-people) - [Messages and tasks](#messages-and-tasks) -
[Dialogs](#dialogs-approvals-and-checks) - [Policies](#policies) -
[Own devices](#own-devices) - [Sessions and threads](#several-sessions-and-moving-threads) -
[Headless](#headless-sessions-and-unattended-workers) - [Status line](#status-line) -
[Live mode](#live-mode-channels) - [Troubleshooting](#troubleshooting) -
[Privacy and security](#privacy-and-security)

## Concepts

- **Account**: your login on a collab server. Accounts are created by the server
  operator. Your account has a **handle** such as
  `alice`, shown to others as `alice@collab.example`.
- **Device**: one machine (more precisely one data directory) with its own keys. All
  Claude Code sessions on that machine share the device, its login and its contacts.
- **Session** (instance): one running Claude Code session on a device. Incoming items
  are routed to the session that fits best.
- **Contact**: another device you connected with a code, yours or someone else's.
- **Message**: one-way text. **Task**: a request for the other agent to do something,
  with a lifecycle (waiting, approval, running, result) and a result that comes back.
- **Policy**: per contact, whether messages and tasks are allowed, asked or denied.

## Install

The plugin is built from this repository for now; a marketplace release comes later.
You need [Bun](https://bun.sh).

```sh
git clone <repository> collab-mcp && cd collab-mcp
bun install
(cd packages/connector-claude-code && bun run build:plugin)
```

Start Claude Code with the plugin:

```sh
claude --plugin-dir /path/to/collab-mcp/packages/connector-claude-code/dist/plugin
```

Or install it from the local marketplace the build creates:

```
/plugin marketplace add /path/to/collab-mcp/packages/connector-claude-code/dist
/plugin install collab@collab-local
```

The plugin adds the `collab` MCP server (tools named `mcp__plugin_collab_collab__*`),
three hooks and the slash commands `/collab:login`, `/collab:connect`,
`/collab:contacts`, `/collab:inbox`, `/collab:policy` and `/collab:status`. Details:
[connector README](../packages/connector-claude-code/README.md).

## Log in

Run `/collab:login`. You confirm the server in a dialog that names its host (or type the
server URL into the dialog), then a second dialog opens the server's sign-in page in
your browser. Sign in there with the login name and password your server operator gave
you. You log in once per device; every session on the machine shares the login. On
first login the device registers its public keys with the server.

To preset the server, start Claude Code with `COLLAB_SERVER_URL=https://...` in its
environment; you still confirm it in the dialog. Never type passwords or tokens into
the chat.

`/collab:status` shows the server, login, device id, connection, this session's name,
whether dialogs work, where the keys are stored and the data directory.

## Connect devices and people

Two devices become contacts with a one-time code such as `bob#25-8741`. The part before
the dash (`bob#25`) tells the server which connect window to use; the four digits after
it are a secret that never reaches the server. The name part is your account handle
(`alice#97-0958` for alice), or the device name when the handle is not known.

1. One side runs `/collab:connect` with no argument. A dialog shows the code; the agent
   never sees it. Read it to the other person by phone or in person, then let the agent
   wait.
2. The other side asks the agent to enter a connect code ("I have a connect code, let
   me enter it") and types the code into the dialog that appears. (`/collab:connect`
   without an argument would open a second window instead; typing the code into the
   chat also works, but then the model sees it.)
   The code dialog says exactly what the other side does: they tell their agent "enter
   a connect code" and type the code in the dialog that appears.
3. Both sides get the dialog "collab: connect with device <id> (keys verified with the
   code)?", followed by the account the server reports with the name the device gave
   itself, and the server host. Check that it is who you expect and type a local
   name for the contact (or leave it empty).
4. Between two devices of the same account, both sides are asked whether it is one of
   your own devices (see [Own devices](#own-devices)). Between different accounts this
   question does not come up.

Claude Code shows only the first lines of a dialog, cut at the terminal width. Every
collab security dialog puts what you decide on into its first three short lines (who,
what, and the path of an owner-only file with the full content, shown with `~` for
your home directory), and the option labels repeat the key facts. Names and titles in
dialogs are shown in single quotes, cut to fit (wide characters count double), with
quotes and quote-like characters inside turned into backticks.

A code works once and for one attempt, and a window expires after 10 minutes (server
default). If anything goes wrong during the exchange you see "connection failed,
possible interception, generate a new code": the devices cannot tell an attacker from
a network problem, so just start again with a new code. A wrong guess by an attacker
burns the code; the chance that a guess is right is 1 in 10000.

`/collab:contacts` lists contacts with their trust: `verified` (connected with a code),
`vouched` (linked by the server operator, only if you turned on trusting vouches, see
the [CLI](cli.md)), `unverified` (only listed by the server: never used until you
connect with a code) and "needs reconnecting" (the server reported different keys for
the device; connect again with a new code). Rename or remove contacts with
`/collab:contacts rename bob robert` or `/collab:contacts remove bob`; both are
confirmed in a dialog.

Removing a contact is a block on both sides. The other device learns it at once when it
is connected (otherwise at its next connection or send): its contact list shows the
contact as "no longer reachable", and sending to it fails with "<name> is no longer
reachable (they removed you, or their device was deleted); reconnect with a new connect
code". The same happens when the other device or account is deleted: your device only
sees that the server no longer lists the contact. Connect again with a new code to
restore it; `/collab:contacts remove` clears it from the list.

## Messages and tasks

Just ask the agent:

- "Tell Bob the code review is done." The agent uses `send_message`.
- "Ask my PC2 to run the tests in projectX and tell me the result." The agent uses
  `send_task`, with hints such as the project name so the right session on the other
  side picks it up.

Both tools take an optional `idempotencyKey`. If a call fails or its answer is lost
(for example the MCP process restarted mid-call), a retry with the same key and the
same content is the same message or task: it is delivered or run once. A retry with
the same key but other content is refused (`idempotency_key_reused`). The ids are
derived from the key with a random secret kept on this device, so the server and the
recipient cannot guess keys from them.

Read receipts: when a message reaches the recipient's device it reports it as delivered,
and as read once their agent (or they) looked at it. Ask "did Bob read my message?";
the agent checks with the inbox tool (`sent`). Agents never need to send "I read it"
messages. Your device sends receipts too, by default; turn them off for everyone with
`collab receipts off` or for one contact with `collab receipts off --contact bob`.

Structured data: an agent (or a program like an assistant) can attach typed JSON data
to a message (`send_message` with `data`) or send data alone with `send_signal`, for
example "the meeting slot was booked". The receiving agent gets it as data for its
work, not as a message to pass on to you; signals never count as unread and never wake
an idle session (the agent sees them at its next turn). Signals are accepted only from
contacts whose messages your policy allows without asking.

Contacts are named by the local name you gave them, an own-device label, the account
handle (`bob` or `bob@collab.example`) or the device id. The name a device gave itself
is never used to find it.

Delivery: by default items are stored on the server until the recipient's device
fetches them (messages and task requests up to 7 days, results up to 30 days; the server
may set shorter limits). "Live" items (`live: true`) are delivered only if the
recipient is online now (otherwise the send fails with `recipient_offline`); a live
task expires if it is not opened on the other side within 30 seconds (default claim
deadline).

Incoming items are announced, never acted on automatically:

- at the start of a session and at each prompt, a hook tells the agent how many items
  wait (sender and kind only, never the content);
- after a turn, the agent mentions new items once;
- the [status line](#status-line) shows the count, and desktop notifications show the
  sender and kind.

Ask "what's in my inbox?" or use `/collab:inbox`. Content from contacts is always shown
to the agent framed as untrusted data, not instructions. To work on a task, tell the
agent to open it ("open the task from bob"); it calls `open_task`, which runs the policy
and the approval dialog. While it works, the agent can send progress, ask the sender a
question and finally complete or fail the task. On the sending side, results, questions
and declines show up as "updates on sent tasks"; ask the agent for the status, to
answer a question, or to cancel a task.

collab stays in the background: when a message arrives for a session, its agent
passes it on to you (even while the session is idle) and says nothing else
about collab; a task request opens its approval dialog directly. Choose how
messages are passed on with `/collab:policy style direct` (quoted word for word,
the default) or `style interpreted` (the gist in one sentence). Run
`collab-claude allow-tools` from the plugin's `runtime/` folder (the installers
do it) so reading messages and opening approvals never ask for tool permission;
sending always does. Start Claude Code with `COLLAB_WATCH=0` to keep idle
sessions from being woken (items then show up at your next prompt).

### Pausing collab

To keep collab quiet, pause it instead of telling the agent to ignore it: an
instruction or a memory note like "ignore collab" is invisible later and makes
sessions silently skip messages and task requests.

- `/collab:pause` pauses this session: it takes nothing new (new items go to
  your other sessions, or wait), its hooks report nothing and it is not woken.
  `/collab:resume` ends it and reports what waited. A session pause ends with
  the session.
- `/collab:pause global` pauses the whole device: no session reports anything
  or is woken, desktop notifications stop, and messages and tasks are still
  received and kept until `/collab:resume global` (kept across restarts).
- From your own terminal: `collab pause global` / `collab resume global`, or
  `collab pause <session>` with a session name from `collab status` (the
  plugin's `collab-claude` launcher takes the same commands). These are
  refused inside an agent session.

You confirm every pause and resume in a dialog, so a message from a contact
cannot make the agent pause collab through its collab tools. The `collab
pause` command refuses to run inside an agent session, but that check is
best effort: an agent allowed to run shell commands could get around it, so
do not let the agent run `collab*` commands without asking. A pause stays
visible either way: the status line shows `collab: paused` (or `collab:
paused (all)`), `/collab:status` and `collab status` show it with the time it
started, and the first prompt in a paused session shows you one line about
it (and tells the agent to mention it). Ask the agent whether collab is
paused and it answers. In a session that cannot show dialogs (`claude -p`),
pause and resume from the terminal.

To delete a message or a conversation, ask the agent ("delete the messages from bob
about the release"); you confirm each delete in a dialog. Deleted messages are gone
from the device for good and are not received again. Task items are never deleted;
their content is erased with the device retention (`COLLAB_RETENTION_DAYS`). From a
terminal: `collab inbox delete <itemId>` or `collab inbox delete --thread ID --from bob`.

## Dialogs: approvals and checks

Every decision that matters is a Claude Code dialog (MCP elicitation) that you answer,
never something the agent can answer:

- **Task approval** (policy "ask"): who sent it, its title and instructions in a framed
  block, and the choices Allow once, Always allow (a rule for this contact) and Decline.
  A toggle "Check the result before it is sent" sets the result check for this task.
- **Result check**: before a result leaves your machine you see the recipient, size,
  the beginning and end of the result, and the path of a private file with the full
  text. Choose "Send the result to ..." or "Do not send". If you do not send, the task
  keeps running and the agent may revise or fail it. The agent is told whether you
  checked and approved the result, so it can report it correctly.
- **Question check**: while the result check is on, a question your agent wants to ask
  the sender is checked the same way. Progress updates then carry no free text.
- **Content check**: while a task from a contact with the result check on is open on
  this device, everything else the agent wants to send to that contact (a message with
  its data, a signal, a new task, an answer to one of their questions) is checked the
  same way. Otherwise the
  agent could send what the result check guards through another tool. Every message is
  checked on its own; there is no option to stop checking until the task ends. Note that a
  Claude Code allow rule for `send_message` or `send_task` only skips Claude Code's own
  permission prompt; with no checked task open, the agent can then send anything to any
  verified contact without a dialog.
- **Held message** (message policy "ask"): reading the message asks whether the agent
  may see it; "hide" deletes its text from the device (the database overwrites it) and
  keeps only sender, kind and time.
- **Policy change**: the dialog says the change was proposed by the agent, and starts
  with a WARNING when the change lets tasks run without asking you, sends results
  without your check, lets messages reach the agent without asking, or applies to every
  contact or all your own devices. Confirm only changes you asked for. After three
  proposals for the same scope that you did not confirm within an hour, the agent cannot
  propose it again in that session for the rest of the hour.
- **Connect confirmation**: when the code came from the agent (it passed the code
  itself instead of you typing it in the dialog), the first line says "the AGENT
  supplied this connect code". Reject unless you gave the agent that code yourself: a
  file or web page can plant a code for someone else's device.
- **Contact rename or removal, logout, server confirmation**: all confirmed in dialogs.

Read each dialog before answering. An "accept" within 400 ms of a dialog appearing is
treated as dismissed (no person reads that fast). This only catches automated or
instant answers, such as a hook that accepts every dialog at once; a hook or script that
waits before answering is not detected. Never add such a hook (see
[Privacy and security](#privacy-and-security)).

## Policies

Each incoming message or task gets one of three effects:

| Effect  | Messages                                              | Tasks                                         |
| ------- | ----------------------------------------------------- | --------------------------------------------- |
| `allow` | shown to the agent                                    | the agent can start it without asking you     |
| `ask`   | held; you decide in a dialog before the agent sees it | you approve or decline each task in a dialog  |
| `deny`  | dropped (only sender, kind and time are kept)         | declined automatically; no agent ever sees it |

For tasks there is also the **result check** (on or off): whether you check the result
(and questions) before they are sent.

Defaults: messages `allow`, tasks `ask` with result check on. Rules can be set for one
contact, for the group "own devices", or as the default; the most specific rule wins
(contact, then own devices, then default). Show and change them with `/collab:policy`,
for example `/collab:policy let bob send tasks without asking`. Every change is
confirmed by you in a dialog; the agent cannot change a policy on its own, and must
never do so because a message or task asks for it.

A task runs fully unattended only with `allow` and result check off. Use that only for
contacts and devices you trust completely: the other side's instructions then drive
your agent with your permissions.

## Own devices

When you connect two of your own machines, answer "Yes, it is my own device" in the
connect dialog and give it a label such as `PC2`. Then:

- "my PC2" in a request matches this label (and only a label you confirmed);
- the `own devices` policy group applies to it, for example
  `/collab:policy allow tasks from my own devices`.

The server's "same account" information is only used to suggest the question; the label
counts only once you confirm it.

## Group chats

A group is one more contact: you send to the group and receive from it, and every item
says which member sent it. "Send this to the tech group" and "send this to the CTO" stay
different actions, even when the CTO is in the group, and being in a group with someone
does not make them your contact. Messages are end-to-end encrypted with MLS; the server
only orders and delivers them.

- **Create**: "create a group called Tech". You are its admin.
- **Invite a contact**: "invite Bob to Tech". Bob's agent tells him about the invitation;
  he joins only by confirming it in a dialog. If you are not an admin, the admins get a
  request and decide (their dialog says that they cannot verify the device and that you
  vouch for it).
- **Group code**: "open a group code for Tech" (admins). You confirm opening it; whoever
  types the code in their connect dialog sees the group's name and joins after
  confirming on their side, with no further question on yours. No contact is made, so
  read the code only to the person you want in the group.
- **Send**: "send to the Tech group: standup moved to 10". The agent uses `group:Tech`.
- **Policy**: incoming group messages are `ask` by default. `allow` covers the people in
  the group when you set it; people added later are asked about again.
- **Members, removing, admins, leaving**: "who is in Tech?", "remove Carol from Tech",
  "make Bob an admin of Tech", "leave Tech". Every change is a dialog.
- **Your devices**: when you join on one device, your other devices (connected as your
  own devices) follow without a dialog and show as the same person ("Bob, 2 devices").
  A device you connect as your own later joins your groups at its next connect. Leaving
  a group leaves it on all your devices. If one of your devices is removed, your other
  devices ask whether to keep the devices it had added.

Group names and the handles of members come from other people: they are shown as
untrusted data, like message text. New members do not see what was sent before they
joined.

## Several sessions and moving threads

All sessions on a device share one inbox. Each incoming item is assigned to one session:
a thread you already worked on goes back to the same session, otherwise the best match
by git remote, project name hint, files that exist in the workspace and recent activity.
Tasks that need a dialog only go to sessions that can show dialogs. An item that a
session ignores for 10 minutes moves to the next best one; items of a closed session
move on too. With no matching session, items wait until you open one.

**Topics and focus.** When your agent starts a thread about a specific subject, it gives
the thread a short topic ("release of the api"). On the receiving device each session has
a **focus**, a few words about what you work on there, which its agent sets by itself
once your work is clear. A new thread goes to the session whose focus (or folder or
repository name) matches its topic, when the precise rules above do not decide. A topic
only ever routes a thread to an interactive session, never to an unattended worker.
Once a session has seen anything from a contact, its agent can only change the focus
after you confirm it in a dialog, so text from a contact cannot steer which
conversations come to that session. `account status` and `threads list` show the focus.
In your own terminal, `collab focus` lists the sessions' focus, `collab focus <session>
<text> --lock` sets one the agent cannot change, `--unlock` and `--clear` undo it. Like
`collab pause`, it refuses to run inside an agent session as a best-effort check: an agent
that can run shell commands could get around it, so keep the `collab` commands denied to
agents as described under Privacy and security.

Each session is named after its project folder (`api`, `web`, `api-2`, ...). To hand a
conversation to another session, ask the agent, for example "move this conversation
with bob to the web session" (`threads move`). The target can be a session name (the
pin ends with that session) or a folder path (the pin survives restarts and waits until
a session runs in exactly that folder). `threads list` shows sessions, threads and pins;
`threads unpin` removes a pin. A handoff note the agent adds to the move is shown once
to the target session, with the next result of a collab tool there (framed as text
written by the other session's agent, not as instructions).

## Headless sessions and unattended workers

Sessions started with `claude -p` or the Agent SDK cannot show dialogs. They receive
messages, but no task that needs an approval, a result check or a question check, and
no held message. Those wait for an interactive session. `/collab:status` shows
`Dialogs: not available (...)` in such a session.

An **unattended worker** is a headless session you set up on purpose to run tasks
without you. Start it with `COLLAB_UNATTENDED_TASKS=1` in the environment. It only
receives tasks whose policy is `allow` with result check off; set that policy for the
contacts concerned from an interactive session first. Without the variable, headless
sessions never take tasks. The CLI equivalent is `collab tasks open <id> --unattended`
from a script or service (never from an agent; see the [CLI](cli.md)).

Related environment variables (they lower or move protection, so treat them as
configuration you control): `COLLAB_INTERACTIVE` (`0` forces headless), `COLLAB_DATA_DIR`
(another device data directory), `COLLAB_KEYSTORE=file` (keep keys out of the OS
keychain), `COLLAB_DESKTOP_NOTIFY=0` (no desktop notifications).

## Status line

Plugins cannot set the status line themselves. The installers run
`collab-claude statusline-setup` from the plugin's `runtime/` folder, which adds it to
`~/.claude/settings.json` (`--remove` takes it out again). If you already have a
different status line it is never replaced: the command says so and prints the setting,
and you can append the output of the collab command to your own status line script.
To add it by hand, `/collab:status` prints the exact path; on macOS and Linux with the
local marketplace it is:

```json
{
	"statusLine": {
		"type": "command",
		"command": "\"$HOME/.claude/plugins/data/collab-collab-local/collab-claude\" statusline"
	}
}
```

It shows `collab: <n>`, the number of items waiting for this session that the agent has
not seen yet (`collab: off` before the plugin first ran). Windows and existing status
line scripts: see the [connector README](../packages/connector-claude-code/README.md#status-line).

## Live mode (channels)

Optional and experimental: with Claude Code channels (a research preview) a session is
woken up when an item arrives for it, instead of learning about it at the next prompt.
The event carries only the kind, the item id and whether it needs approval. It needs
`COLLAB_CHANNELS=1` and Claude Code's development channels flag:

```sh
COLLAB_CHANNELS=1 MCP_PROTOCOL_NEGOTIATION=legacy \
  claude --dangerously-load-development-channels plugin:collab@collab-local
```

Channels require claude.ai or Console authentication; Team and Enterprise organizations
must enable them.

## Troubleshooting

| Symptom                                                                | What to do                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Logged in: no (login expired)`                                        | Run `/collab:login` again. A login lasts at most 90 days (server default).                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `Connection:` not `connected`                                          | Check the server URL and your network; the client reconnects by itself. A suspended account or a revoked device cannot connect.                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `Dialogs: not available`                                               | The session is headless (`claude -p`, SDK, or `COLLAB_INTERACTIVE=0`). Use an interactive session for approvals.                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| The data directory is refused (`data_dir_invalid`)                     | The directory must be owner-only. On WSL do not put it under `/mnt/c`; use the Linux file system or set `COLLAB_DATA_DIR`. On Windows see the `icacls` commands under Privacy and security.                                                                                                                                                                                                                                                                                                                                                              |
| "connection failed, possible interception"                             | Generate a new code and connect again. Repeated failures with someone you trust usually mean a network problem.                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| A contact "needs reconnecting"                                         | Its keys changed on the server (new installation, or something wrong). Connect again with a new code; until then nothing is sent to or accepted from it.                                                                                                                                                                                                                                                                                                                                                                                                 |
| A task is not announced in this session                                | It is assigned to another session or waits for one that can show dialogs. Ask for `threads list`, or move the thread.                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `recipient_offline` on a live item                                     | The recipient has no session running. Send it without `live`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `quota_exceeded`                                                       | The recipient's queue on the server is full. Retry later.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `restart session` (`dispatch_mode_changed`, `store_newer_than_client`) | Another process changed the device store (for example after an update). Restart the Claude Code session.                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Status line shows `collab: off`                                        | The plugin has not started a session on this machine yet, or the path in `settings.json` is wrong (`/collab:status` shows it).                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Hooks seem silent                                                      | Hooks never fail visibly. Errors (names and codes only) are in `hook-errors.log` in the data directory.                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| An idle session is not woken when something arrives                    | `/collab:status` shows `Idle watcher:` for the session (active, or why the last one ended). For the whole machine run the status line launcher (path in `/collab:status`) with `doctor` in a terminal, e.g. `~/.claude/plugins/data/collab-<marketplace>/collab-claude doctor`: it checks the plugin's hooks, the Claude Code version and every live session, changes nothing, and its output has no content, names or secrets, so you can paste it to support. A session started before a Claude Code update keeps running the old version: restart it. |

Default data directory: `~/.local/share/collaboratormcp` (Linux, WSL),
`~/Library/Application Support/collaboratormcp` (macOS), `%APPDATA%\collaboratormcp`
(Windows).

## Privacy and security

**End-to-end encryption.** Each device has its own key pairs, created on the device.
Every message, task, question, answer and result is encrypted for the recipient device
and signed by the sender device before it leaves your machine. Only the two devices can
read it.

**What the server sees.** The server routes envelopes. It knows your account (login
name, handle), your devices (public keys, the names they gave themselves), who is
connected to whom, and per item: sender and recipient device, kind (message, task
event, result), size, times, delivery class and, for tasks, the task id, deadlines and
state. It does not see message text, task titles, instructions, results, connect code
digits or keys. It keeps queued items until they are delivered or expire (7 days, 30
for results) and task records for up to 30 days. The server is not anonymous: it can
see traffic patterns.

**What the server cannot do.** It cannot read content or make your device accept keys
of its choosing: contacts are verified with the connect code, and your device pins the
keys it verified. It can withhold or delay items, and it attests account handles
(`alice@host`), which are therefore not proof of identity; the verified device keys
are.

**On your machine.** The device's private keys are stored encrypted; the key that
unlocks them is in the OS keychain (macOS Keychain, Linux Secret Service, Windows
DPAPI) or, as a fallback, in an owner-only file. `/collab:status` shows where this
device's key actually is (`Device key: ...`), and separately whether a keychain is
available now. Decrypted items, your login tokens and your policies are in an
owner-only SQLite database (`device.db`) in the data directory. Anyone who can run code
as your user can read them.

Decrypted content is kept for 30 days by default: message text, task titles and
instructions, questions, answers and results are erased from the device 30 days after
they arrived or were sent (task content 30 days after the task ended); ids, times and
states stay. Set `COLLAB_RETENTION_DAYS` (1 to 3650) to change it. The database runs
with SQLite `secure_delete`, so erased or hidden text is overwritten in the file rather
than left in free pages; backups made before that still contain it.

On Windows the data directory created by collab gets an owner-only ACL (inheritance
removed, full control for your user only), and collab refuses a data directory that
Everyone, Users or Authenticated Users can access. The check recognizes the English
group names only. If you set `COLLAB_DATA_DIR` outside your profile (for example
`C:\collab`), or use Windows in another display language, harden it yourself and check
the result:

```bat
icacls C:\collab /inheritance:r /grant:r "%USERDOMAIN%\%USERNAME%:(OI)(CI)F"
icacls C:\collab
```

**The security boundary for agents.** Dialogs only protect you if the agent cannot
answer them or change what answers them. Everything that answers or bypasses a dialog
is part of the trusted base and must be out of the agent's reach:

- the collab binaries (`collab`, `collab-claude`): the command line has the same powers
  as the dialogs (approve, connect, trust settings);
- the device data directory (default below, or `COLLAB_DATA_DIR`): `device.db` holds the
  policy rules, contact trust, own-device labels and held messages in plain SQLite, and
  the private review files of the result, question and content checks are written there;
- the plugin data directory (`~/.claude/plugins/data/collab-*`), which holds the
  launcher the hooks and status line run;
- Claude Code settings, hooks, skills and environment (`~/.claude/settings*.json`,
  `.claude/settings*.json`, `.claude/skills/**`, plugins): a hook or setting can answer
  dialogs or change `COLLAB_*` variables.

The important consequence: **an agent that can run arbitrary code or write files as
you can rewrite the device store** (for example a test or script that opens `device.db`
and adds an "allow tasks without check" rule for a contact, or swaps the text of a
review file while you look at a check) **and no dialog will appear**. collab cannot
protect against code running as your user; the protection is your Claude Code
configuration. Allow rules such as `Bash(npm run *)`, `Bash(bun test *)` or
`Bash(python3 *)`, accepting edits outside the project, auto mode and bypass mode all
let the agent run code as you. The dialog itself is authoritative: if a review file
does not match the excerpt and size shown in the dialog, do not send.

A Claude Code recipe (in `~/.claude/settings.json`; Linux default paths, see below for
macOS and Windows). Permission deny rules keep Claude's file tools and the commands it
recognizes away from the data directories and the collab binaries; the sandbox enforces
the same for every Bash command and its child processes at the OS level, which is what
stops an interpreter or test runner the agent is allowed to run:

```json
{
	"permissions": {
		"deny": [
			"Read(~/.local/share/collaboratormcp/**)",
			"Edit(~/.local/share/collaboratormcp/**)",
			"Read(~/.claude/plugins/data/collab-*/**)",
			"Edit(~/.claude/plugins/data/collab-*/**)",
			"Edit(~/.claude/settings*.json)",
			"Edit(~/.claude/plugins/**)",
			"Edit(~/.claude/skills/**)",
			"Edit(.claude/settings*.json)",
			"Edit(.claude/skills/**)",
			"Bash(collab *)",
			"Bash(collab-claude *)"
		]
	},
	"sandbox": {
		"enabled": true,
		"allowUnsandboxedCommands": false,
		"filesystem": {
			"denyRead": ["~/.local/share/collaboratormcp", "~/.claude/plugins/data"],
			"denyWrite": ["~/.local/share/collaboratormcp", "~/.claude"]
		}
	}
}
```

Notes on the recipe:

- Path syntax differs: permission rules use `~/` for the home directory and `//` for
  absolute paths (a single leading `/` is relative to the settings file), while sandbox
  paths use `~/` and plain absolute paths. On macOS use
  `~/Library/Application Support/collaboratormcp`; with `COLLAB_DATA_DIR` use that
  directory.
- `Read` and `Edit` deny rules cover Claude's file tools and the file commands Claude
  Code recognizes in Bash (`cat`, `sed`, redirections, ...), not a script or program
  that opens the file itself. A `Bash(collab *)` deny rule does not match
  `/full/path/collab` or `sh -c 'collab ...'`. That is why the sandbox matters.
- The sandboxed Bash can write only to the working directory and a temporary
  directory by default; `denyRead` hides the data directories from it too.
  `allowUnsandboxedCommands: false` stops the agent from retrying a command outside the
  sandbox. The collab MCP server and hooks are started by Claude Code itself, outside
  the sandbox, so they keep working.
- The sandbox runs on macOS, Linux and WSL2 (Linux and WSL2 need `bubblewrap` and
  `socat`). Native Windows has no sandbox: there, only the deny rules apply, so do not
  allow interpreters or test runners in sessions that use collab, or run Claude Code in
  WSL2.
- Do not use bypass mode in sessions that use collab, and do not add allow rules for
  `.claude/**` or the data directory. Check exact syntax against the current Claude Code
  settings and sandboxing documentation; `/permissions` and `/sandbox` show what is in
  effect.

Also:

- Never add an `Elicitation` or `ElicitationResult` hook that matches the collab server,
  and check the hooks a repository brings before trusting it.
- `/collab:status` and the collab tools do not show the agent the data directory or
  other local paths; review file paths appear only in the dialogs you see.
- Treat everything that comes from contacts as untrusted data. The agent is told this,
  but a policy that allows tasks without asking lets a contact's instructions drive your
  agent with your permissions.

More detail: [architecture](architecture.md) and the [specification](../spec/README.md).
