# @collab-mcp/cli

The `collab` developer CLI and the entry point for harness hooks. Runs under
Node (22.18+, type stripping: `node src/main.ts`), Bun (`bun src/main.ts`) and
as a single binary (`bun run build:binary` -> `dist/bin/collab`).

## Commands

| command                                                                   | what it does                                                                         |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `status`                                                                  | store, device (created on first run), key storage, dispatch mode, account, warnings  |
| `login [--server URL] [--no-browser] [--timeout s]`                       | discovery, browser login, device registration, contact sync                          |
| `logout`                                                                  | forgets the tokens (the device stays registered)                                     |
| `connect`                                                                 | opens a connect window, prints the code, waits; confirm in the terminal              |
| `connect <code>`                                                          | connects with a code read out by the other person                                    |
| `contacts [list] [--offline] [--all]`                                     | trust (verified, vouched, unverified, needs reconnecting), server-attested handle    |
| `contacts rename <id\|name> <newName>`, `contacts remove <id\|name>`      | local name (refused when another contact has it) / removal here and on the server    |
| `contacts trust-vouches [on\|off]`                                        | trust control-plane vouches (default off); `on` needs a terminal confirmation        |
| `send <contact> <text...> [--live] [--thread ID] [--reply-to ID]`         | sends a message (durable unless `--live`); `--item-id ID` retries an unknown send    |
| `inbox [--unread] [--thread ID] [--from contact] [--limit n] [--watch]`   | fetches queued items, lists them; `--watch` streams new ones; `--offline` local only |
| `inbox read <itemId>`                                                     | one item in full, marks it read                                                      |
| `inbox delete <itemId>` / `inbox delete --thread ID --from contact`       | deletes a message or a thread's messages (both directions); never task items         |
| `tasks [list] [--active] [--offline]`                                     | sent and received tasks                                                              |
| `tasks send <contact> --title T <instructions...> [--live] [--wait]`      | sends a task; `--wait` prints events until the result; `--task-id ID` retries        |
| `tasks open <id> [--output T \| --output-file P] [--fail code] [--ask Q]` | claims a received task, approval prompt, then sends the result (see below)           |
| `tasks answer <taskId> <text...>`, `tasks cancel <taskId>`                | answers a question of / cancels a task you sent                                      |
| `tasks show <taskId> [--offline]`                                         | one task with outcome and history                                                    |
| `listen`                                                                  | stays connected, prints items and task events until Ctrl-C (manual tests)            |
| `policy show [deviceId]`                                                  | stored rules and defaults, or the effective policy for a device (\*)                 |
| `policy style [direct\|interpreted]`                                      | how agents pass incoming messages on: quoted, or their gist                          |
| `hook <event> [--adapter <name>]`                                         | harness hooks: `session-start`, `user-prompt-submit`, `stop` (\*\*)                  |
| `version`                                                                 | CLI version and runtime                                                              |

(\*) Device ids are resolved through the device's contact book (only
user-confirmed own devices count as own; unknown devices are strangers).
`createPolicyCommand(directory)` still accepts another directory.

`<contact>` is a trusted contact's local name or confirmed own-device label,
its account handle (`handle` or `handle@host`) or its device id
(client-core `find`, case-insensitive). The display name the other device
chose is never matched. Unverified contacts (only listed by the server) are
refused until connected with a code; `rename` and `remove` also take them.
Commands that read state (`inbox`, `tasks`,
`contacts`) first connect and wait until queued items have arrived; `--offline`
skips that. Everything a contact or an agent wrote is shown sanitized inside
`----- untrusted content ... -----` blocks (or quoted on one line in lists).

Prompts (connect confirmation, task approval, result check, trust-vouches
on) appear on stderr and need a terminal on stdin and stderr; without one,
connecting is refused and approvals fail with `cannot_prompt`. Inside an
agent harness (`CLAUDECODE`, `CLAUDE_CODE_ENTRYPOINT`, `AI_AGENT`, `CODEX_THREAD_ID`,
`CODEX_SESSION_ID`, `OPENCODE` or `OPENCODE_SESSION_ID` set) the
terminal prompter never asks and the error says to run the command in your
own terminal (see "Security boundary"). The connect prompt offers no default
local name: Enter keeps none (the contact is shown by its device id), so a
name the other device or the server suggests never becomes a local name.

`tasks open` details:

- The result comes from `--output`, `--output-file <path>` (at most the
  inline result size, strict UTF-8), `--output-file -` (stdin up to EOF) or,
  on a terminal, typed text ended with a line with only `.` or with Ctrl-D.
  After Ctrl-D the prompts read from the terminal opened again (`/dev/tty`,
  `CONIN$`); the end of the typed text is never taken as an answer. When
  stdin is not a terminal, `--output` or `--output-file` is required (checked
  before anything is claimed). When the request is longer than shown, the
  full text is `collab inbox read <requestItemId>`.
- When you do not send the result in the result check, the task stays
  claimed and you choose: check the result again, report the task as failed
  (a bare failure: no text, no error code), or give the task up. Giving up
  releases the claim: the task then ends as failed (lost) for the sender and
  cannot be opened again (there is no automatic retry).
- Ctrl-C withdraws an open prompt and stops the command cleanly: during the
  catch-up wait nothing is claimed; during the approval the claim is
  released (the task can be opened again); once the task runs, it is given
  up and ends as failed (lost) for the sender. A second Ctrl-C exits at once.
- `--decline-reason` is shown in the approval prompt and sent only when you
  pick Decline there; a decline by your policy never sends it.

Retries: when the server does not confirm a send, the error is `send_unknown`
with the ids as JSON fields (`itemId`, `threadId`, or `taskId`). Repeat the
same command with `--item-id` (`send`) or `--task-id` (`tasks send`): the
message or task is sent again with the same ids and never delivered or run
twice. A retry whose content differs from the stored one is refused.

Commands that read state wait after connecting until the server's queued
items arrived: the welcome announces how many (client-core
`session.catchUp`); a quiet period is only the fallback.

(\*\*) The built-in handlers print nothing; connectors set real handlers
(Claude Code: `packages/connector-claude-code`).

Global flags: `--json` (one JSON document on stdout; errors as
`{"error": {"code", "message"}}`, a missing command or subcommand included;
with `--help` the help is a JSON document too), `-h`/`--help`, `--version`.
Streaming commands (`listen`, `inbox --watch`, `tasks send --wait`) print one
JSON document per line instead. Human notes such as the login URL and the
connect code always go to stderr in `--json` mode.
Exit codes: 0 ok, 1 error, 2 usage.

Environment: `COLLAB_DATA_DIR` (data dir), `COLLAB_ALLOW_INSECURE_DIR=1` (see
client-core store README), `COLLAB_KEYSTORE` (`file`: never use the OS
keychain; `keychain` or unset: use it when available; anything else is a
usage error), `COLLAB_DEVICE_NAME` (name registered with the server; default
the host name), `COLLAB_HOOK_ADAPTER` (default adapter of `collab hook`
when `--adapter` is not given; it never makes a process a hook run, see
Hooks), `COLLAB_TRUST_CONTROL_PLANE_VOUCHES` (`1`: trust control-plane
vouches, any other non-empty value: do not; overrides `contacts
trust-vouches` while set, which then answers `pinned`; nothing is stored).

The browser is started without a shell: `open` (macOS), `rundll32.exe
url.dll,FileProtocolHandler <url>` by absolute path (Windows, and WSL via
`/mnt/c/Windows/System32`; never `wslview`), on WSL without it `cmd.exe /d /c
start` with cmd metacharacters escaped, else `xdg-open`. Only http(s) URLs
made of URL characters are opened, and every character outside
`A-Za-z0-9-._~:/?#[]@&=+%` is percent-encoded first.

Embedders and tests pass `prompter`, `signal` and `openUrl` to `runCli`. A
prompter can only be set in code, never from the environment.

## Security boundary

The prompts are the user's decisions "outside the model" only as long as the
model cannot run the CLI. The TTY check is not a security boundary: an agent
that can run arbitrary shell commands as the user can start the CLI in a
pseudo-terminal and type the answers (it could also edit the device store
directly). In Claude Code the boundary is that the agent must not be allowed
to run the collab binary through Bash: never add an allow rule for it, and
the plugin keeps its binary off PATH. As defense in depth only, the terminal
prompter refuses every prompt when `CLAUDECODE`, `CLAUDE_CODE_ENTRYPOINT`, `AI_AGENT`, `CODEX_THREAD_ID`,
`CODEX_SESSION_ID`, `OPENCODE` or `OPENCODE_SESSION_ID` is set.

## Adding a command

Each command is a `Command` object in its own module under `src/commands/`
(see `command.ts`): name, summary, flags, args, optional subcommands and a
`run(ctx, { flags, args })` that returns the exit code. Print through
`ctx.out.result(data, () => textLines)` so `--json` works; throw `CliError`
(exit 1) or `UsageError` (exit 2) for expected failures.

Parser features (`args.ts`): flags are `boolean`, `string` (optionally with
`choices`) or `int` (optionally `min`/`max`); `multiple: true` makes a flag
repeatable (the value is an array), other value flags may be given once. A
separate flag value never starts with "-" (`--name=-x` for that). The last
argument may be `variadic` (`collab send bob hello world`), and `--` ends
flag parsing. Command flags must not reuse a global flag (`--json`,
`--help`/`-h`, `--version`); the registry rejects that. Open the device store
with `openCliStore(ctx)` (maps client-core errors to clear messages) and ask the
user through `ctx.prompter()` (terminal `UserPrompter`; `canPrompt()` is false
without a TTY).

When a planned command's client-core feature lands, replace the stub module
(e.g. `src/commands/inbox.ts`) with the real command. Code outside this
package can do the same at runtime:

```ts
import { createDefaultRegistry, runCli } from "@collab-mcp/cli";

const registry = createDefaultRegistry();
registry.replace(inboxCommand); // swap a planned stub
registry.register(myCommand); // add a new top-level command
registry.register(policySetCommand, ["policy"]); // add `policy set`
registry.replace(policyShowCommand, ["policy"]); // swap `policy show`
process.exitCode = await runCli(process.argv.slice(2), { registry });
```

## Hooks

`collab hook <event>` reads the harness payload (a JSON object, at most 1 MiB)
from stdin, runs the event handler and prints the adapter's output on stdout.
Each event has a total time budget for reading stdin plus the handler:
`user-prompt-submit` and `stop` 3 s, `session-start` 10 s
(`DEFAULT_HOOK_BUDGETS`).

It never blocks the harness. Any argv containing the `hook` token before
any `--` is a hook run from the start (`isHookProcess`). This is decided by
argv only: the environment never makes a process a hook run, so a
long-running server or a command that inherits `COLLAB_HOOK_ADAPTER` still
fails visibly. In a hook run every error, including a bad global flag before
`hook` (`collab --adapter x hook stop`), an unknown command or event, a
missing command (no help is printed), a throwing or hanging
handler, an uncaught exception or unhandled rejection, prints nothing and
exits 0. The error is appended as one line to `hook-errors.log` in the data
dir: the event, and the error's name and code only. Messages are never
logged (adapter, handler, JSON, Zod and SQLite errors may quote payload or
prompt text), so adapter and handler authors should give their errors a
stable `code`. The log is only written when the data dir passes the store's
checks (owner-only unless `COLLAB_ALLOW_INSECURE_DIR=1`) and the file is a
regular file owned by the user with mode 0600 (tightened when needed). It is
rotated at 256 KiB by whoever holds an O_EXCL lock file, with an atomic
rename.

The model is harness-neutral (`src/hook/types.ts`):

- `HookHandler(input, ctx) -> HookResult`: what to tell the agent
  (`context`, and for `stop` a `continueReason`). Handlers will be built on
  client-core (inbox summaries, dispatch) and set with
  `hooks.setHandler(event, handler)`. The built-in handlers return `{}`.
  - `ctx.limits.maxContextChars` (from the adapter) is the most characters
    the harness accepts. The CLI never cuts text: a longer `context` or
    `continueReason` is dropped and logged. Handlers size their output and
    frame untrusted text with `frameUntrusted(text, budget, { origin })`,
    which truncates the inside and always keeps the closing delimiter.
  - `input.alreadyContinued` (stop only, otherwise false): this stop follows
    a continuation a stop hook already requested. A `stop` handler then
    returns no `continueReason` unless new items arrived since.
- `HookAdapter`: one per harness. `limits` declares the harness limits;
  `normalize(event, payload)` maps the raw payload to neutral fields
  (`instanceId`, `harnessSessionId`, `workspace`, `interactive`,
  `alreadyContinued`); handlers resolve `harnessSessionId` with the
  dispatcher's `findInstanceByHarnessSession` when `instanceId` is unset;
  `format(event, result, input)` returns the stdout text, or undefined for
  nothing. The CLI ships only the `neutral` adapter (a JSON line when there is
  something to say, nothing otherwise). Output is only printed when an
  adapter is selected explicitly (`--adapter` or `COLLAB_HOOK_ADAPTER`), so a
  hooks.json that forgets it never injects raw JSON.

Harness-specific output shapes belong to the connector. For Claude Code,
`packages/connector-claude-code` implements a `claude-code` adapter
(`hookSpecificOutput.additionalContext` for SessionStart, UserPromptSubmit
and Stop; on Stop it continues the turn as non-error feedback, `limits: { maxContextChars:
10_000 }`, `alreadyContinued` from `stop_hook_active`) and builds its own
binary entry. Install the guard from `@collab-mcp/cli/hook-guard` (Node
builtins only) before loading anything else:

```ts
import { installHookGuard, isHookProcess } from "@collab-mcp/cli/hook-guard";

if (isHookProcess(process.argv.slice(2))) installHookGuard();
const { createHookRegistry, runCli } = await import("@collab-mcp/cli");
const hooks = createHookRegistry();
hooks.addAdapter(claudeCodeAdapter);
process.exitCode = await runCli(process.argv.slice(2), { hooks });
```

`hooks/hooks.json` in the plugin then runs (exec form, no shell)
`collab-claude hook session-start --adapter claude-code`.
Keeping the adapter in the connector means this package never depends on a
harness.

## Single binary

`bun run build:binary [-- --target bun-linux-x64 --outfile path]` compiles
`src/main.ts` with Bun (the target is checked against Bun's compile
targets). The binary always uses `bun:sqlite`. The client-core Node driver
loads `node:sqlite` lazily with `process.getBuiltinModule`, so the bundle
never resolves it and the build needs no plugin. CI builds the binary and
runs `collab version` and `collab status --json` with it.

`COLLAB_OFFICIAL_SERVER_URL` at build time compiles in the default login
server (client-core `OFFICIAL_SERVER_URL`, validated like `--server`; empty
when unset). `collab login` uses `--server`, then `COLLAB_SERVER_URL`, then
that default, and fails with a usage error when none is set; a configured
server is reused by later logins.
