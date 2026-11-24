# User guide (OpenCode)

collab in OpenCode 2 (2.3 or later; OpenCode 1.x is not supported). Accounts, contacts,
messages, tasks, policies and dialogs work as in the [Claude Code guide](user-guide.md);
this page covers what is different in OpenCode. Details:
[connector README](../packages/connector-opencode/README.md).

## Approvals in OpenCode: a convenience, not a security boundary

collab shows its dialogs in OpenCode (task approvals, result and question checks, held
messages, connect confirmations), in the TUI, the desktop app and the web client. Read
this before you rely on them:

> In OpenCode the agent runs an unsandboxed shell with your rights. It can technically
> answer collab's approval dialogs itself (OpenCode's server password is readable from
> /proc by your processes) and read pending requests in the collab data folder.
> Approvals in OpenCode are a convenience: they protect against accidents and naive
> prompt injection, not against a deliberately misbehaving agent.

We tested this: a process of the same user read the password of OpenCode's local server
and answered a form over its HTTP API. In Claude Code and Codex, with their sandboxes set
up as described, the agent cannot do that; collab even refuses dialogs in Codex when it
cannot confirm the sandbox hides its data. OpenCode has no sandbox, so there collab
shows the dialogs and tells you what they are worth instead.

If you need a hard boundary for a contact, handle its requests in Claude Code or Codex,
or install with `--no-dialogs` (below).

## Install

You need [Bun](https://bun.sh) and a checkout of this repository (`bun install`). In your
own terminal (never from an agent):

```sh
bun packages/connector-opencode/src/main.ts install --dry-run   # print the changes
bun packages/connector-opencode/src/main.ts install
```

Or build the single binary first (`(cd packages/connector-opencode && bun run build:binary)`),
copy it outside your projects and run `<copy>/collab-opencode install`. `install` writes
`plugins/collab.js` and adds deny rules to the global `policies` in `opencode.json`
(in `~/.config/opencode`, or `$OPENCODE_CONFIG_DIR` / `$XDG_CONFIG_HOME/opencode`). It
prints the warning above. Restart OpenCode. `install --remove` undoes both. After
updating collab, run `install` again: the plugin file holds the options it was written
with (an older install stays as it was, e.g. without dialogs or policies).

The plugin starts collab's MCP server (tools named `collab_<tool>`), makes collab's
sending tools always ask you (OpenCode allows every tool by default; like the dialogs,
these asks only guard against mistakes) and lets reading tools run without asking. The
global policies keep OpenCode's file and shell tools away from the collab data folder,
OpenCode's config and the collab binaries; they make accidents less likely but do not
stop a shell command.

### Without dialogs (`--no-dialogs`)

`install --no-dialogs` is policy only:

- task requests that need your approval, tasks with the result check on, and messages
  your policy holds for your decision are not taken by OpenCode sessions: they wait for a
  Claude Code or Codex session on this device;
- tasks your policy allows without asking and without a result check run in OpenCode;
- messages, task results, questions and declines are passed on as usual;
- logging in and connecting need dialogs: do them in Claude Code, Codex or with the
  `collab` CLI in your own terminal.

## Using it

Ask the agent ("what came in on collab?", "send Bob a message", "log in to collab"). New
messages and updates are reported at your next prompt and when the agent's turn ends;
when the session is idle, the plugin wakes it with a short message. Subagent sessions are
left alone. With several sessions in one project folder, collab reports to the one you
prompted last.

Read receipts and structured data (signals) work as in Claude Code
([user guide](user-guide.md#messages-and-tasks)): receipts are sent by themselves, the
agent never sends "I read it" messages, and incoming signals never wake an idle session;
the agent sees them with its next turn (your next prompt, or when its current turn
ends).

### Pausing collab

To keep collab quiet, pause it instead of telling the agent to ignore it (such an
instruction or memory note is invisible later and makes sessions silently skip
messages and task requests). Ask the agent to "pause collab" (this project folder's
collab instance, i.e. the sessions of this folder) or "pause collab globally" (the whole
device); you confirm in a dialog. While paused nothing new is reported and the session is
not woken; items are still received and kept. "Resume collab" ends it and reports what
waited. `account status` shows `Paused:`, and the first prompt while paused gets one line
about it. With `--no-dialogs`, pause and resume in your own terminal:
`collab-opencode pause global`, `collab-opencode resume global`, or `pause <session>` with
a name from `collab-opencode status`. As everything else in OpenCode, this protects
against accidents and naive prompt injection, not a deliberately misbehaving agent (it
could run these commands itself).

## Security

Nothing in OpenCode keeps the agent away from your files or the collab data folder: an
agent with shell access acts with your full authority. It can read pending requests and
held messages in the data folder, answer collab's dialogs and even rewrite your collab
policies there. So:

- for contacts you do not fully trust, install with `--no-dialogs` (their requests then
  wait for Claude Code or Codex) or handle them in Claude Code or Codex;
- make policy decisions in Claude Code or Codex when it matters;
- install the collab binary outside your projects, where the agent does not write.
