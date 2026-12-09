# CLI reference

The `collab` command line uses the same device store as the Claude Code plugin: same
login, contacts, inbox and policies. It is for developers, scripts and the settings
that are deliberately not available to the agent (for example trusting control-plane
vouches). The full reference, including flag details, hooks and how to add commands,
is [packages/cli/README.md](../packages/cli/README.md); this page is the short version.

## Running it

From a checkout (after `bun install`):

```sh
bun packages/cli/src/main.ts <command>      # or: node packages/cli/src/main.ts (Node 22.18+)
(cd packages/cli && bun run build:binary)   # single binary: packages/cli/dist/bin/collab
```

`COLLAB_OFFICIAL_SERVER_URL=https://... bun run build:binary` compiles in a default
login server.

The Claude Code plugin's binary (`runtime/collab-claude` in the plugin directory)
accepts the same commands, plus `statusline`. Both use the data directory of
`COLLAB_DATA_DIR` or the OS default (see the [user guide](user-guide.md#troubleshooting)).

Run the CLI in your own terminal only. Never let an agent run it (see
[Security](#security)).

## Commands

| Command                                                                                      | Purpose                                                                                       |
| -------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `status`                                                                                     | store, device, key storage, dispatch mode, account, warnings                                  |
| `login [--server URL] [--no-browser]`                                                        | browser login (server: flag, `COLLAB_SERVER_URL`, build default)                              |
| `logout`                                                                                     | forget the tokens (the device stays registered)                                               |
| `connect`                                                                                    | open a connect window, print the code, confirm in the terminal                                |
| `connect <code>`                                                                             | connect with a code the other person read out                                                 |
| `contacts [list] [--all]`                                                                    | contacts with trust and server-attested handle                                                |
| `contacts rename <contact> <name>`, `contacts remove <contact>`                              | local name; removal here and on the server (a block)                                          |
| `contacts trust-vouches [on\|off]`                                                           | trust control-plane vouches (default off, `on` needs confirmation)                            |
| `send <contact> <text...> [--live] [--thread ID]`                                            | send a message                                                                                |
| `send ... --data-type T [--data-body JSON]`                                                  | attach structured data for the contact's programs                                             |
| `signal <contact> <type> [JSON]` (`--thread`, `--reply-to`, `--task`, `--live`, `--item-id`) | send structured data without a message                                                        |
| `inbox [--unread] [--from contact] [--watch]`                                                | list received items; `--watch` streams new ones                                               |
| `inbox read <itemId>`                                                                        | show one item in full and mark it read                                                        |
| `inbox sent [--to contact]`                                                                  | sent items with their delivered or read state                                                 |
| `inbox delete <itemId>` or `--thread ID --from contact`                                      | delete a message or a thread's messages (never task items)                                    |
| `tasks [list] [--active]`, `tasks show <taskId>`                                             | sent and received tasks, one task with history                                                |
| `tasks send <contact> --title T <instructions...> [--wait]`                                  | send a task; `--wait` prints events until the result                                          |
| `tasks open <id> [--output T \| --output-file P] [--unattended]`                             | claim a received task, approve, send the result                                               |
| `tasks answer <taskId> <text...>`, `tasks cancel <taskId>`                                   | answer a question of / cancel a task you sent                                                 |
| `listen`                                                                                     | stay connected and print items and task events                                                |
| `policy show [deviceId]`                                                                     | stored rules, or the effective policy for a device                                            |
| `pause global \| <session>`, `resume global \| <session>`                                    | pause or resume collab (device, or a running session by name)                                 |
| `focus [<session> <text...> \| --clear] [--lock \| --unlock]`                                | list or set what a session works on; a lock (also of "none") keeps its agent from changing it |
| `receipts [on\|off\|default] [--contact contact]`                                            | send delivered and read receipts (on by default), for all or one contact                      |
| `hook <event> [--adapter name]`                                                              | entry point for harness hooks (used by the plugin)                                            |
| `version`                                                                                    | version and runtime                                                                           |

Policies are changed only in the plugin (`/collab:policy`), where each change is a
dialog. `<contact>` is a local name, a confirmed own-device label, an account handle
(`bob`, `bob@host`) or a device id; the name a device chose for itself is never
matched.

Global flags: `--json` (machine-readable output; streaming commands print one JSON
document per line), `-h`/`--help`, `--version`. Exit codes: 0 ok, 1 error, 2 usage
error. Commands that read state first connect and wait for queued items; `--offline`
skips that.

Retrying: when the server does not confirm a send, the error `send_unknown` carries the
ids. Repeat the command with `--item-id` (`send`) or `--task-id` (`tasks send`); the
item is never delivered or run twice.

Removed contacts: when the server stops listing a contact you had connected with (the
other side removed your device, or their device or account was deleted), it tells your
connected sessions and `contacts` shows that contact as "no longer reachable" (JSON
`trust: "removed_by_peer"`). Sending to it fails with `contact_removed` ("<name> is no
longer reachable (they removed you, or their device was deleted); reconnect with a new
connect code"). Only a new connect code restores it: if the server lists the device
again, it comes back as unverified. `contacts rename` and `contacts remove` work on
it; after `remove` it shows only with `--all`, like other contacts you removed.

Unattended tasks: `tasks open` needs a terminal for the approval and the result check.
With `--unattended` it runs a task without a terminal (a script, a service), but only
when your stored policy allows tasks from that contact without asking and without a
result check; without a terminal anything else is refused with `task_cannot_prompt`
(with a terminal on stdin you are prompted as usual). Give the result with
`--output`, `--output-file` or `--fail`. `--unattended` is refused inside an agent
harness (`CLAUDECODE`, `CLAUDE_CODE_ENTRYPOINT`, `AI_AGENT`, `CODEX_THREAD_ID`,
`CODEX_SESSION_ID`, `OPENCODE` or `OPENCODE_SESSION_ID` set), with no way to
override it by a flag. Like the prompt refusal this is defense in depth: an agent that
can run shell commands as you could clear those variables, so the boundary stays the
Bash deny rule below.

## Environment

| Variable                      | Meaning                                                                   |
| ----------------------------- | ------------------------------------------------------------------------- |
| `COLLAB_DATA_DIR`             | device data directory                                                     |
| `COLLAB_KEYSTORE`             | `file`: never use the OS keychain; `keychain` or unset: use it if present |
| `COLLAB_DEVICE_NAME`          | device name registered with the server (default: host name)               |
| `COLLAB_ALLOW_INSECURE_DIR=1` | accept a data directory with loose permissions (warning only)             |
| `COLLAB_RETENTION_DAYS`       | days decrypted content is kept on the device (1-3650, default 30)         |
| `COLLAB_HOOK_ADAPTER`         | default `--adapter` for `collab hook`                                     |

`COLLAB_TRUST_CONTROL_PLANE_VOUCHES`: `1` trusts contacts the control plane vouches for,
any other non-empty value does not. While it is set it overrides `contacts
trust-vouches` (nothing is stored, and the command answers `pinned`); for deployments
that start the client from a trusted parent process.

## Security

Prompts (connect confirmation, task approval, result check, trust-vouches) are your
decisions only as long as no agent can run the CLI. An agent that can run shell commands
as you could start it in a pseudo-terminal and answer them. In Claude Code, never add a
Bash allow rule for `collab` or `collab-claude`. As defense in depth, the terminal
prompts refuse to ask when `CLAUDECODE`, `CLAUDE_CODE_ENTRYPOINT`, `AI_AGENT`, `CODEX_THREAD_ID`,
`CODEX_SESSION_ID`, `OPENCODE` or `OPENCODE_SESSION_ID` is set.

The same holds for the data directory: `collab status` shows its path and the database
(`device.db`) holds policies, contact trust and held messages in plain SQLite. An agent
that can run code or write files as you can change them without any prompt. Keep the
agent away from the data directory and the binaries with Claude Code permission deny
rules and the Bash sandbox (recipe in the
[user guide](user-guide.md#privacy-and-security)).

On Windows, a data directory created by collab gets an owner-only ACL, and one that
Everyone, Users or Authenticated Users can access is refused (English group names only).
For a `COLLAB_DATA_DIR` outside your profile, set the ACL yourself:
`icacls <dir> /inheritance:r /grant:r "%USERDOMAIN%\%USERNAME%:(OI)(CI)F"`.
