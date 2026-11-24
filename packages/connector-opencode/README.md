# @collab-mcp/connector-opencode

collab for OpenCode 2 (2.3 or later; OpenCode 1.x plugins do not run in 2.x):
the shared connector (`@collab-mcp/connector-core`) with an OpenCode
profile, the `opencode` hook adapter, an idle watcher and an installer, plus
the OpenCode plugin in `packages/opencode-plugin`
(`@collab-mcp/opencode-plugin`). Everything runs from one binary,
`collab-opencode` (`src/main.ts`; `bun run build:binary` builds
`dist/bin/collab-opencode`). Verified against the OpenCode 2.3.2 source and
docs and loaded into a real OpenCode 2.3.0 server (plugin load, MCP server
start, prompt hook binding the session by pid ancestry).

## Install

Run in your own terminal (refused inside an agent harness):

```sh
collab-opencode install               # or: bun packages/connector-opencode/src/main.ts install
collab-opencode install --dry-run     # print the changes only
collab-opencode install --remove      # undo
collab-opencode install --no-dialogs  # policy only (see below)
```

It writes, in OpenCode's global config folder (`$OPENCODE_CONFIG_DIR`, else
`$XDG_CONFIG_HOME/opencode`, else `~/.config/opencode`):

- `plugins/collab.js`: the self-contained plugin (`collabPlugin.toString()`)
  and this install's options (the binary, the data dir, the dialog mode). A
  `collab.js` that install did not write is never replaced.
- global `policies` in `opencode.json` (created when missing): deny rules
  that keep OpenCode's file and shell tools away from the collab data
  folder, OpenCode's own config (`edit` of `.opencode/`, `opencode.json*`,
  the global folder) and the collab binaries (`shell:collab*`). Project
  config cannot relax global policies. A JSONC config is never rewritten:
  install prints the rules to add by hand (exit code 1). The installed rules
  are recorded in the plugin file, so `--remove` takes exactly those out.

Restart OpenCode afterwards.

## Approvals: dialogs on, a convenience, not a security boundary

Dialogs (task approvals, result and question checks, held messages,
connect) are on by default, shown by OpenCode's TUI, desktop and web clients
(MCP form elicitation; review files as in Claude Code). The installer prints
this once, and it is the honest limit:

> In OpenCode the agent runs an unsandboxed shell with your rights. It can
> technically answer collab's approval dialogs itself (OpenCode's server
> password is readable from /proc by your processes) and read pending
> requests in the collab data folder. Approvals in OpenCode are a
> convenience: they protect against accidents and naive prompt injection,
> not against a deliberately misbehaving agent.

A probe against OpenCode 2.3.0 confirmed it: a same-user process read the
password from `/proc/<pid>/environ` and answered a form in the session
`"global"` (where OpenCode puts MCP elicitations) over the HTTP API. The
global policies above make an accidental read or edit less likely; they do
not stop a shell command. Unlike Codex, collab does not require (and cannot
confirm) that the data folder is hidden from the agent in OpenCode.

`install --no-dialogs` (`COLLAB_OPENCODE_DIALOGS=0` for the MCP server) is
policy only: the instance registers with `canPrompt: false` and
`acceptsUnattendedTasks: true`; requests and held messages that need the
user's decision wait for a Claude Code or Codex session (the inbox says so),
tasks the policy allows without asking and without a result check run here,
messages and updates are relayed as usual.

## Pieces

- MCP server (`collab-opencode mcp`): registered by the plugin through
  OpenCode's MCP transform as server `collab` (`codemode: false`, so the
  tools are native and named `collab_<tool>`; `protocol: "legacy"`,
  `pool: false` pinned). OpenCode starts one process per OpenCode server and
  project directory, shared by its sessions: it is one collab instance,
  registered with the OpenCode server process as harness pid.
- Permissions (plugin `evaluate` hook): `collab_inbox`, `collab_open_task`,
  `collab_account` never ask; every other collab tool asks, also when a rule
  or a saved "always" says allow (OpenCode's default is allow-all). Like
  dialogs, these asks can be answered by the agent through OpenCode's server
  and only guard against mistakes. A
  configured deny stays a deny.
- Hooks (plugin): at a prompt of a root session the plugin runs
  `collab-opencode hook user-prompt-submit --adapter opencode` with
  `{"session_id", "cwd"}` on stdin; the shared handlers find the instance
  (session id, then pid ancestry together with the folder: the hook
  descends from the OpenCode server that started the MCP server, which runs
  one MCP server per project folder; then workspace) and bind the session to
  it. Hook and watcher processes get the install's environment (data dir).
  The summary is added as system text to that turn's model requests (session
  `context` hook). When the session is about to go idle
  (`experimental.idle`), `hook stop` may continue the turn once per batch
  with a synthetic message (our own text: counts, instructions, item ids).
  Subagent child sessions are left alone.
- Idle watcher: one long-lived `collab-opencode watch` child per OpenCode
  server and folder. The plugin writes the state of the last prompted root
  session as JSON lines; while it is idle (or its turn ran for more than 30
  minutes without going idle, e.g. after an interruption), new items are
  claimed and reported as one line, and the plugin wakes the session with a
  synthetic message. When the wake cannot be delivered the plugin sends the
  item keys back and they are new again. The watcher retries opening the
  store until it exists and restarts after its daily budget. Every end
  other than the budget is logged to `hook-errors.log` in the data dir
  (`watch harness_gone|aborted|error_<code> session=<first 8 chars>
  ran=<s>s`; `harness_gone`: the plugin closed its stdin, i.e. OpenCode
  ended); `COLLAB_WATCH_DEBUG=1` logs the budget end too. Never content.
- Status: no status line (a TUI plugin slot could show one later).

## Limits

- One collab instance per OpenCode server and project folder: with several
  sessions open there, items go to the session the user prompted last, and
  a late idle of one session can move the watcher back to it.
- OpenCode 1.x is not supported.
- Windows: pid ancestry is not available, the hooks fall back to the
  workspace folder.
