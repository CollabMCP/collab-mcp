# User guide (Codex CLI)

collab in the OpenAI Codex CLI (0.170 or later). Everything about accounts, contacts,
messages, tasks and policies works as in the [Claude Code guide](user-guide.md); this page
covers what is different in Codex. Details:
[connector README](../packages/connector-codex/README.md).

## Install

You need [Bun](https://bun.sh) and a checkout of this repository (`bun install`). In your
own terminal (never from an agent):

```sh
bun packages/connector-codex/src/main.ts install --dry-run   # see what changes
bun packages/connector-codex/src/main.ts install
```

Or build the single binary first (`(cd packages/connector-codex && bun run build:binary)`),
copy it outside your projects and run `<copy>/collab-codex install`; the installed MCP
server then points at that binary.

`install` adds to `~/.codex/config.toml` (or `$CODEX_HOME`), between `# >>> collab` and
`# <<< collab` markers:

- the `collab` MCP server, with the data folder it uses;
- a permission profile `collab` (the built-in workspace profile plus a rule that denies
  the agent the collab data folder) and `default_permissions = "collab"` when you have
  not chosen a profile yet;
- approval modes: reading collab, opening task approvals and `account` (whose login
  and logout are dialogs) run without Codex's prompt; every sending tool asks you. Do
  not answer that prompt with "always allow": Codex then writes `approve` into the
  config for good.

and to `~/.codex/hooks.json` four hooks that call collab's MCP server. Then start Codex,
run `/hooks`, trust the four collab hooks, and restart Codex. `install --remove` undoes
everything.

If install warns:

- **another permission profile is selected**: add the printed deny line to that profile's
  `[permissions.<name>.filesystem]` table;
- **`sandbox_mode` is set**: Codex then ignores permission profiles; remove it (and
  `[sandbox_workspace_write]`) or collab dialogs stay off;
- **`approvals_reviewer = "auto_review"`**: a reviewer model would answer Codex's
  approval prompts for collab's sending tools; use `"user"`.

## Using it

Log in, connect and work as in Claude Code: ask the agent ("log in to collab", "connect
with a code", "send Bob a message"). There are no `/collab:*` slash commands in Codex.

- New messages and task updates are reported at your next prompt or when the agent's turn
  ends; when the session is idle, collab queues a short message for it
  (`codex queue`), so Codex starts a turn and the agent passes the item on.
- Task requests that need your approval open a dialog in the Codex TUI (the agent cannot
  answer it). Result checks, question checks, held messages and connect confirmations
  are dialogs too.
- Read receipts and structured data (signals) work as in Claude Code
  ([user guide](user-guide.md#messages-and-tasks)): receipts are sent by themselves, the
  agent never sends "I read it" messages, and incoming signals are never queued for an
  idle session; the agent sees them with its next turn (your next prompt, or when its
  current turn ends).

### Pausing collab

To keep collab quiet, pause it instead of telling the agent to ignore it (such an
instruction or memory note is invisible later and makes sessions silently skip
messages and task requests). Ask the agent to "pause collab" (this session) or "pause
collab globally" (the whole device); you confirm in a dialog. While paused nothing new is
reported or queued for the session (globally: for any session); items are still received
and kept. "Resume collab" ends it and reports what waited. `account status` shows
`Paused:` with the time, and the first prompt in a paused session gets one line about it.
Without dialogs (see below), pause and resume in your own terminal:
`collab-codex pause global`, `collab-codex resume global`, or `pause <session>` with a
session name from `collab-codex status` (refused inside an agent session; a best-effort
check, and Codex has no status line, so if collab seems quiet, ask the agent for the
collab status or run `collab-codex status`).

## When dialogs are off

collab shows a dialog only when it can confirm, for that tool call, that the agent cannot
read the collab data folder (pending task requests and the files behind open dialogs are
there) and that no reviewer model answers approvals. Otherwise `account status` says
`Dialogs: not available (...)` with the reason, the agent tells you once, and requests
that need your decision go to another session (Claude Code, or a Codex session that is
set up correctly). Typical reasons and fixes:

| Reason                                               | Fix                                                      |
| ---------------------------------------------------- | -------------------------------------------------------- |
| the permission profile does not deny the data folder | run `collab-codex install`, or add the deny line         |
| the sandbox is off (full access)                     | use a sandboxed mode (workspace-write)                   |
| Codex did not report its sandbox                     | update Codex                                             |
| approvals go to a reviewer model                     | `approvals_reviewer = "user"`                            |
| `codex exec`, `approval_policy = "never"`            | use an interactive session for approvals                 |
| Windows                                              | not verified yet; use macOS, Linux or WSL2 for approvals |

## Security

The same rules as in Claude Code apply ([Privacy and security](user-guide.md#privacy-and-security)):
dialogs only hold while the agent cannot change their answers or the data they protect.
For Codex that means: keep the sandbox and the `collab` permission profile, never add
the collab data folder or `~/.codex` as a writable root, never approve a command that
runs `collab`, `collab-codex` or `codex queue` or touches the data folder, and keep
`approvals_reviewer = "user"`. Never run Codex with the collab checkout or the folder of
the `collab-codex` binary as a writable root (the agent could replace the code that shows
the dialogs); install the binary outside your projects. The collab CLI refuses its
prompts inside Codex
(`CODEX_THREAD_ID` set), as defense in depth.
