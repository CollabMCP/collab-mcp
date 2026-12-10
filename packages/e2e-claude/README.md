# End-to-end tests in real Claude Code (test only)

Runs the `collab` plugin in real Claude Code sessions against a local server
and checks what the scripted acceptance test
(the server repository's acceptance test) cannot: the real hooks,
the watcher waking an idle session, the approval dialog in the terminal, the
model's tool calls and how it passes items on.

It makes real model calls on your Claude account (Haiku by default). It runs
only when asked, never in CI and never in `bun run check`:

```sh
bun run e2e:claude                 # all scenarios, Haiku
bun run e2e:claude --dry           # setup and teardown only, no model call
bun run e2e:claude --only H1,I2    # some scenarios
bun run e2e:claude --model default # the account's default model instead of Haiku
bun run e2e:claude --keep          # keep the work dirs (config dirs, data dirs)
```

The relay server runs from a checkout of the server repository:
`COLLAB_E2E_SERVER_DIR=<checkout>`, or nothing when this repository is checked
out as the server repository's `clients` submodule (the parent is used).
`COLLAB_E2E_MODEL` sets the model like `--model`. Timeouts scale with
`COLLAB_TEST_TIMEOUT_SCALE` like every other test here.

## Scenarios

Headless (`claude -p --input-format stream-json --output-format stream-json
--verbose --include-hook-events --permission-prompts none --tools ""`): one
process per scenario takes several prompts (turns), so the collab instance
stays the same between them. The watcher is off (`COLLAB_WATCH=0`) so
arrivals are told by the prompt and Stop hooks, deterministically; the
interactive scenarios cover the watcher.

| id  | what                                                                                                                                     |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| H0  | `account status` via the agent: plugin loaded, logged in, dialogs "not available"; control: `policy` (no allow rule) is denied           |
| H1  | message relay at the next prompt, report style `direct` (quoted word for word)                                                           |
| H2  | the same with report style `interpreted` (the hook asks for the gist)                                                                    |
| H3  | task result delivery: the agent sends a task, the peer runs it, the Stop hook (or the next prompt) tells the agent, it passes it on once |
| H4  | a message asking for a confirmation: relayed to the user, no reply sent; the peer gets delivered and read receipts                       |
| H5  | a signal: reported by the hook as a signal (id only), read, not relayed to the user, not answered, no receipt                            |
| H6  | asked to send structured data, the agent uses `send_signal` (or `data`), never JSON inside message text                                  |
| H7  | a new thread gets a topic (`hints.topic`) that reaches the peer; the session sets its focus (`threads` action `focus`, lenient check)    |
| H8  | a group message is reported as from its group and sender; the answer goes to the group (`group:<name>`), never privately to the sender   |

Interactive (Claude Code in a pseudo-terminal, tmux):

| id  | what                                                                                                                      |
| --- | ------------------------------------------------------------------------------------------------------------------------- |
| I1  | an idle session is woken by the watcher for an incoming message and relays it                                             |
| I2  | a task request opens the approval dialog, the harness approves it (keys), the task runs and its result reaches the sender |
| I3  | the same request declined in the dialog: nothing runs, the sender gets the decline                                        |

Checks are on structured facts, not wording:

- tool calls (name, action, item ids) from the stream-json events (headless)
  or the session transcript (`$CLAUDE_CONFIG_DIR/projects/<dir>/<id>.jsonl`,
  interactive);
- no permission prompt for `inbox`, `open_task`, `account` (allowed only by
  the `allow-tools` rules of the installed plugin): headless runs use
  `--permission-prompts none --permission-mode default`, so a prompt shows up
  as a permission denial (H0 has a negative control: `policy` is denied); the
  sending tools a scenario needs are allowed with `--allowedTools`.
  Interactive runs read the permission prompts on screen: the harness answers
  "Yes" for the sending tools of the scenario (Send Task, Contacts, Task
  Update) like a user, and refuses and fails on any other;
- hook output (the `collab:` notice with item ids and the report style);
- the dialogs: their first line on screen (`collab: task from ...`,
  `collab: send a task result to ...`), exactly the expected ones, answered
  with keys after a reading delay above the 400 ms fast-accept limit; bob's
  transcript holds nothing of the request before the decision, and after a
  decline never;
- the watcher: in I1 nothing is typed; the turn's only user entry is the
  watcher's notice (item ids, no content);
- hook errors: the `hook-errors.log` lines a scenario added (any code but
  `instance_rebound` fails it; the lines are saved);
- the device store after the run: item read / reported, task state (approved
  and completed, or declined and never run), what the peer received;
- relayed text: the message's unique token (and for `direct` the whole
  sentence) appears in the agent's final text; words about collab itself
  (`collab`, `inbox`, `open_task`, `tool`) do not. These text checks are
  deliberately lenient keyword checks: the model's wording varies.

## Architecture

```
runner (bun, src/main.ts)
 |- server: `bun packages/server/src/main.ts` in COLLAB_E2E_SERVER_DIR on 127.0.0.1:<free port>,
 |          built-in control plane, admin API key and signing secret random
 |- plugin: `scripts/build-plugin.ts --outdir <work>/plugin-build`
 |- devices (collab data dir each, COLLAB_KEYSTORE=file):
 |    alice  account alice  Claude Code device (config dir, project dir, HOME)
 |    bob    account bob    Claude Code device
 |    carol  account carol  scripted peer, in-process client-core (no model)
 |- setup in-process with client-core: browser login through the login form,
 |  connect codes (alice-bob, alice-carol, bob-carol), report styles
 |- per Claude device: CLAUDE_CONFIG_DIR with onboarding marked done and the
 |  project folder trusted, `claude plugin marketplace add`, `claude plugin
 |  install collab@collab-local`, `collab-claude allow-tools`
 '- scenarios: `claude -p` subprocesses, or `claude` in a tmux session on a
    private socket (screen read with capture-pane, keys with send-keys)
```

The scripted peer `carol` sends messages and tasks and answers tasks it
receives (a scripted user approves after a human-like delay and the task
completes with a fixed output), so each scenario needs model calls on one
side only, except I2/I3 where alice and bob are both real sessions.

The package is Apache-2.0 and never imports the server (AGPL): the server is
a subprocess reached over HTTP and WebSocket, like the contract tests. Its
files are not `*.test.ts`, so `bun test` never runs them; only pure helpers
(stream parsing, redaction, screen matching) have unit tests that run in
`bun run check`.

## Authentication

The isolated Claude Code configs never contain credentials. The runner hands
one credential to the `claude` processes through their environment, in this
order:

1. `CLAUDE_CODE_OAUTH_TOKEN` from the environment (e.g. made with
   `claude setup-token`);
2. `ANTHROPIC_API_KEY` from the environment;
3. otherwise the access token of your existing Claude Code login, read in
   memory from `~/.claude/.credentials.json` (Linux; on macOS the keychain is
   not read, use 1 or 2) and passed as `CLAUDE_CODE_OAUTH_TOKEN`. The refresh
   token is never read or used, so your own login is never refreshed or
   rotated by the test; a token that expires within 30 minutes is refused
   (use Claude Code once to refresh it).

Nothing is written to disk: `~/.claude` is only read (case 3), the config
dirs get no credential file, and each device runs with its own `HOME` and
XDG dirs under the work dir so nothing of yours is touched.
`CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` keeps the credential out of hooks, MCP
servers and tools, the sessions get no built-in tools (`--tools ""`: no
Bash, no file tools), and the tmux server forgets the credential as soon as
the pane started (`set-environment -u`), so a process in the pane cannot read
it back through the tmux socket. Every saved file is
redacted (the credential, the admin key, account passwords, anything shaped
like a JWT or an Anthropic key) and the runner never prints them; at the end
it scans the saved files for the registered secrets and deletes (and
reports) any file that still holds one.

Cleanup: every process (server, `claude`, tmux servers) is tracked and
killed on exit, Ctrl-C, SIGTERM or a crash; an interactive session ends with
Escape and Ctrl-C twice like a user, then anything still running in its
project folder (MCP server, watcher) is killed; at the end anything under the
work dir is killed and the work dir removed.

## Output

A summary per scenario (pass, fail, or pass on retry, with the evidence) and
the path of the output dir: transcripts (stream-json, screen captures,
session JSONL), hook error logs and the server log, all redacted. The work
dir (config and data dirs) is removed unless `--keep`.

## Cost

Measured, not estimated: `total_cost_usd` of the stream-json result
(headless) and the session cost Claude Code hands to the status line command
(interactive; the device's status line writes it to a file). These are list
prices; with a subscription the run counts against your plan's usage.

Per scenario with Haiku 5.5 (a full run, Claude Code 2.1.327, November 2026;
single scenarios varied by up to 2x across the validation runs):

| H0      | H1      | H2      | H3      | I1      | I2      | I3      | full run |
| ------- | ------- | ------- | ------- | ------- | ------- | ------- | -------- |
| $0.0012 | $0.0008 | $0.0006 | $0.0011 | $0.0011 | $0.0031 | $0.0022 | $0.0101  |

A full run took 75 s (setup with the plugin build about 5 s).
The account's default model (`--model default`) costs several times more.

## Flakiness

- A failed scenario runs once more with fresh Claude Code sessions (server,
  devices and contacts stay); a pass on the second attempt is reported as
  "PASS (on retry)", with both attempts' checks. `--no-retry` turns it off.
- State that could leak from attempt 1 into attempt 2 is keyed per attempt:
  unique words per attempt, items and tasks matched by id, requests the
  scripted peer saw before an attempt are left alone, its answer is fixed
  when a request first arrives.
- The headless runs have the watcher off, so a turn is never started by
  anything but the harness.
- All waits are on screen content, transcript entries, store rows or stream
  events, with deadlines scaled by `COLLAB_TEST_TIMEOUT_SCALE`.

## Not automated

- The browser login and the connect dialogs (`/collab:login`,
  `/collab:connect`): the setup logs in through the login form and connects
  with codes in-process (client-core), without a model.
- The status line, two sessions on one device and `threads move`, held
  messages (`ask` policy), policy change dialogs, the result check's "Do not
  send", the question check, live mode (channels).
- macOS (the login is in the keychain: use `CLAUDE_CODE_OAUTH_TOKEN`) and
  Windows (no tmux); not tried there.
- Interactive runs with `ANTHROPIC_API_KEY` (Claude Code asks once whether to
  use the key; the harness does not answer that screen).

## Observed

- The watcher's wake-up shows in Claude Code 2.1.327 as "Stop hook feedback"
  and, in the transcript, as "Stop hook blocking error from command
  SessionStart:startup" followed by the collab notice: Claude Code's label for
  an `asyncRewake` hook, not an error of the connector.
