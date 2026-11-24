# @collab-mcp/connector-codex

collab for the OpenAI Codex CLI: the shared connector
(`@collab-mcp/connector-core`) with a Codex profile, a hook tool for Codex's
lifecycle hooks, an idle watcher and an installer. Everything runs from one
binary, `collab-codex` (`src/main.ts`; `bun run build:binary` builds
`dist/bin/collab-codex`). Verified against the Codex 0.170 source and docs.

## Install

Run in your own terminal (refused inside an agent harness):

```sh
collab-codex install            # or: bun packages/connector-codex/src/main.ts install
collab-codex install --dry-run  # print the changes only
collab-codex install --remove   # undo
```

Then open Codex, run `/hooks` and trust the four collab hooks, and restart
Codex. `install` edits files in `$CODEX_HOME` (default `~/.codex`), only
inside blocks between `# >>> collab` and `# <<< collab` markers:

- `config.toml`:
  - `default_permissions = "collab"` (only when no profile is selected yet)
    and `[permissions.collab]`: the built-in `:workspace` profile plus a deny
    rule for the collab data dir. With another profile selected, install
    prints the deny line to add to it; with `sandbox_mode` set (Codex then
    ignores profiles) or `approvals_reviewer = "auto_review"` it warns.
  - `[mcp_servers.collab]`: `collab-codex mcp` with `COLLAB_DATA_DIR` set to
    the folder the deny rule covers (Codex passes servers only a few
    variables), every tool `prompt` except
    `inbox`, `open_task`, `account` and `session_hook` (`approve`): reading
    and opening a task approval never stop at Codex's prompt, sending does.
- `hooks.json`: `mcp_tool` hooks for `SessionStart`, `UserPromptSubmit`,
  `Stop` and `Interrupt` that call the server's `session_hook` tool.

A `[mcp_servers.collab]` or `[permissions.collab]` of your own stops the
install; nothing else in the files changes.

## MCP server

`collab-codex mcp` is the shared server (same twelve tools, dialogs, texts)
with the Codex profile (`src/profile.ts`):

- Session: Codex starts one server per thread with a cleared environment
  (no session id) in the session's working directory, so the instance
  registers without a session id and without a harness pid (the parent is
  the app-server daemon). Every tool call carries `_meta.sessionId` (the
  root session, the same id the hooks see) and `_meta.threadId`: the
  instance binds to the session id; a process whose thread is not the root
  (a subagent) retires: it unregisters and takes no items.
- Dialogs: Codex renders form elicitations in the TUI; `codex exec` cancels
  them at once and `approval_policy = "never"` (or granular
  `mcp_elicitations = false`) declines them at once, and both mark the
  session headless. Every model tool call (it carries `sessionId` and
  `callId` in `_meta`) is checked before the tool runs (`src/meta.ts`);
  dialogs are only shown when all of these hold:
  - the thread's sandbox denies the agent the collab data dir: the server
    declares the experimental capability `codex/sandbox-state` and reads the
    permission profile from `_meta`. A plain path deny rule must cover the
    data dir (the most specific covering rule wins, deny on a tie), no read
    or write rule may reach into it (special paths are placed: `root`,
    `tmpdir`, `slash_tmp`, `project_roots` against the sandbox cwd; an
    unknown special path or a read/write glob fails the check). Deny globs
    do not count: Codex matches them once when a command starts, so files
    created later (dialog review files) would stay readable;
  - approvals are not routed to a reviewer model
    (`x-codex-turn-metadata.auto_review_enabled` must be `false`);
  - not Windows (the Codex sandbox there was not verified).
    Anything else (no sandbox state, full access, an external sandbox, an
    unexpected shape) keeps dialogs off: the instance registers with
    `canPrompt: false` (approval items go to other sessions; until the first
    tool call of a session it still counts as able to prompt, but no dialog
    opens before the check), no dialog opens
    (the shared bridge also refuses any form without a required field),
    `account status` says why, and the next tool result tells the agent to
    tell the user once. A non-hook call without these facts blocks dialogs
    for that call. Codex's own sandboxes also mask the app-server daemon's
    socket from sandboxed commands (Linux bwrap mask, macOS Seatbelt deny;
    source `linux-sandbox/src/daemon_mounts.rs`,
    `sandboxing/src/seatbelt_daemon.rs`), so the agent cannot answer a form
    through the daemon either.
- Hook tool `session_hook` (`src/session.ts`): called by the hooks over the
  session's own MCP connection (no separate process, no guessing the
  instance). Hook calls carry only `_meta.threadId`, so they change neither
  the session binding from model calls nor the dialog state; a model
  calling the tool itself gets an empty answer and changes nothing; a hook
  whose thread is not the hook's session (a subagent) retires the process. It runs the shared hook handlers for this instance and answers
  in Codex's output format: `hookSpecificOutput.additionalContext` for
  SessionStart and UserPromptSubmit, `{"decision":"block","reason":...}` for
  Stop (once per batch; never with `stop_hook_active`), nothing otherwise.
  Like the Claude Code hooks it reports metadata only. Codex turns the Stop
  reason into a new user prompt, so it contains our own text only (counts,
  instructions, item ids).
- Idle watcher: every 2 s, when the session is bound, idle (after Stop or
  Interrupt, before the next prompt) and has new items, it claims them and
  runs `codex queue --thread <session id> --message <text>` (the Codex CLI
  from `_meta["codex/sandbox-launcher"]`, else `codex` on PATH). Codex starts
  a turn with it when the thread is idle. The text is ours only. When the
  queue fails, the items are released for the hooks; after 3 failures the
  watcher stops. `COLLAB_WATCH=0` in the server's `env` turns it off.
  Both are logged to `hook-errors.log` in the data dir (`watch queue_failed
  session=<first 8 chars> ran=<s>s`, `watch disabled`), as is an unexpected
  error of a pass (`watch error_<code>`, once per code); never content.

Environment: the server gets `COLLAB_*` variables only through `env` /
`env_vars` in `[mcp_servers.collab]` (Codex clears the rest).

## Security boundary

As for Claude Code, dialogs are "outside the model" only while the agent
cannot change what answers them or the data they protect. For Codex:

- never run Codex with the collab checkout or the folder of the
  `collab-codex` binary as a writable root (the agent could replace the code
  behind the dialogs); install the binary outside your projects;
- keep the sandbox on (workspace-write) with the `collab` profile (or your
  own with the deny rule); never add the data dir or `~/.codex` as a
  writable root;
- never approve an escalation that runs `collab`, `collab-codex`,
  `codex queue` or touches the data dir;
- keep `approvals_reviewer = "user"`: with `auto_review` a reviewer model
  answers the tool prompts of the sending tools;
- the CLI's terminal prompts refuse to ask when `CODEX_THREAD_ID` or
  `CODEX_SESSION_ID` is set (defense in depth only).

Tests: `src/server.test.ts` (in-memory client sending Codex `_meta`),
`src/meta.test.ts`, `src/install.test.ts`, `src/main.test.ts` (stdio from
source, single binary build).
