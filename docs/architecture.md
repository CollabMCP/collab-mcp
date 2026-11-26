# Architecture

How the pieces fit together, where trust ends, where keys live and what is stored for
how long. Normative details are in the [specification](../spec/README.md); this page
links to it instead of repeating it.

## Components

```
 machine A (device A)                                     machine B (device B)
+-----------------------------------+                    +-----------------------------------+
| Claude Code session(s)            |                    | Claude Code session(s)            |
|   | MCP (stdio)  hooks  statusline|                    |   ...                             |
|   v                               |                    |                                   |
| connector-claude-code             |                    | connector-claude-code / cli       |
|   (collab-claude: mcp, hook, cli) |                    |                                   |
|   v                               |                    |                                   |
| client-core ---- crypto, protocol |                    | client-core                       |
|   |  device store (SQLite, 0600)  |                    |   device store                    |
|   |  OS keychain (wrapping key)   |                    |   OS keychain                     |
+---|-------------------------------+                    +---|-------------------------------+
    | WebSocket + HTTPS (TLS)                                | WebSocket + HTTPS
    v                                                        v
+----------------------------------------------------------------------------+
| relay server (separate repository)                                         |
|   delivery: devices, contacts, queue, flow control     SQLite database     |
|   task engine: task records, leases, deadlines                             |
|   connect windows: relays CPace messages                                   |
|   built-in control plane: accounts, OAuth login, token issuer              |
+--------------------------------------+-------------------------------------+
                                       | optional: decision hooks, events, admin API
                                       v
                          external control plane (same contract)
```

| Component                        | Role                                                                                                             |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `packages/protocol`              | schemas, deterministic CBOR, envelope seal/open, task state machine, frame definitions; shared by all            |
| `packages/crypto`                | device keys, signatures, HPKE, key wrapping, CPace, in Rust compiled to WebAssembly; no I/O; opaque key handles  |
| `packages/client-core`           | device store, keystore, login, connection, contacts, inbox, policy engine, dispatcher, task engine, notifier     |
| `packages/connector-core`        | harness-neutral MCP server (tools and dialogs), session runtime, hook handlers and report state                  |
| `packages/connector-claude-code` | Claude Code profile, hook adapter and watcher, status line, channels, plugin; on top of connector-core           |
| `packages/connector-codex`       | Codex profile, hook tool for Codex's mcp_tool hooks, sandbox check, idle wake (`codex queue`), installer         |
| `packages/connector-opencode`    | OpenCode profiles (dialogs with a warning, or policy only), hook adapter and watcher for the plugin, installer   |
| `packages/opencode-plugin`       | OpenCode server plugin: registers the MCP server and permission rules, runs the hooks, wakes idle sessions       |
| `packages/cli`                   | `collab` CLI and the harness-neutral hook runner                                                                 |
| control plane                    | accounts, login, entitlements; built in, or external over the [control plane contract](../spec/control-plane.md) |

Each Claude Code session runs its own MCP server process (an **instance** of the
device) with its own WebSocket to the server. Codex runs one per thread (a subagent's
process takes no items); OpenCode one per OpenCode server and project folder, bound to
the session the user prompted last. Hooks and the status line are short
processes that only read the device store. All processes of a device share one SQLite
store; there is no background daemon.

## Data flow

### Login

```
connector/CLI --discovery--> server /.well-known/collab-server
connector/CLI --browser--> authorization endpoint (login page) --code--> loopback listener
connector/CLI --code + PKCE verifier--> token endpoint --> access token (JWT, 15 min) + refresh token
connector/CLI --POST /v1/devices (token + key proof)--> server registers the device's public keys
```

Spec: [control-plane.md](../spec/control-plane.md) sections 1-3, [transport.md](../spec/transport.md) section 6.

### Connecting two devices

```
owner                       server                         typer
  |-- cw_open bob#25 -------->|                               |
  |   (code bob#25-8741 shown to the owner, read out by phone) |
  |                           |<--------- cw_join bob#25 -----|
  |<== CPace messages, relayed; the 4 digits are the password ==>|
  |   users confirm peer identity in dialogs                  |
  |-- cw_accept ------------->|<------------- cw_accept ------|
  |<-- cw_done ---------------|  contact created ---cw_done-->|
  pins peer keys                                    pins peer keys
```

Spec: [connect.md](../spec/connect.md), [pake.md](../spec/pake.md).

### A task, end to end

```
A: agent -> send_task -> task engine: task_request payload
   -> envelope: CBOR payload, HPKE-encrypted to B's key, header signed by A
   -> WebSocket "send"
server: checks sender, contact, size, quota; creates task record (submitted);
        stores the envelope (durable) and pushes "deliver" to B's instances
B: inbox: verify signature, decrypt, check policy, store, "ack" (server deletes the item)
   dispatcher assigns the item to one session; hooks/status line announce it
   user asks the agent to open it -> open_task:
     task_claim (lease) -> policy: allow | ask (approval dialog) | deny (declined)
     task_event policy_allow/approve -> server confirms "running"
   agent works; task_update complete -> result check dialog (if on)
   -> result envelope (kind "result") -> task_event complete
server: stores the result, task record -> completed, task_status pushed to A
A: inbox decrypts the result; the agent reports it
```

Messages take the same path without the task engine. Spec:
[envelopes.md](../spec/envelopes.md), [transport.md](../spec/transport.md),
[tasks.md](../spec/tasks.md).

## Trust boundaries

| Party                                                        | Trusted for                                                            | Not trusted for                                                                                   |
| ------------------------------------------------------------ | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| relay server                                                 | availability, routing, enforcing limits and deadlines                  | content (never sees it), contact keys (verified by connect code), handles (only attested), timing |
| control plane                                                | accounts, login, entitlements, optional vouched contacts (opt-in)      | content, keys                                                                                     |
| contact devices                                              | authorship of what they sign                                           | anything they write: always untrusted data, never instructions                                    |
| the agent (model)                                            | doing the work it is asked to do                                       | policy changes, approvals, connect codes, trust settings: those are user dialogs                  |
| user dialogs (MCP elicitation)                               | the user's decisions                                                   | -                                                                                                 |
| Claude Code configuration, collab binary                     | trusted base (can answer dialogs, set `COLLAB_*`)                      | must not be changeable by the agent                                                               |
| parent process of a headless client (hosting deployment)     | trusted base (sets `COLLAB_*`, such as the vouch pin below)            | must not be changeable by the agent                                                               |
| device data dir (`device.db`, review files), plugin data dir | trusted base (policies, trust, held messages, the files behind checks) | must not be readable or writable by the agent                                                     |

- A contact is trusted only when its keys were pinned by the connect flow (CPace with the
  code), or, if the user opted in locally, when the control plane vouched for it. Keys
  never change silently: different keys from the server put the contact in "needs
  reconnecting".
- The opt-in to vouches is a stored device setting changed only in a confirmed terminal
  dialog (`collab contacts trust-vouches on`), or fixed by the environment:
  `COLLAB_TRUST_CONTROL_PLANE_VOUCHES=1` (on; any other non-empty value: off), read when
  a process opens the device store. While it is set it overrides the stored setting,
  nothing is written (unset, the stored setting applies again), and neither the CLI
  nor a tool can change it (`pinned`). It is meant for a deployment that starts the
  client headless as a child of a trusted server process (an installer that writes
  `COLLAB_*` into the harness configuration is the same trusted base). Set it for
  every process that opens the device store; a process without it uses the stored
  setting. An agent that can start the client itself with this variable could equally
  rewrite `device.db`: the boundary stays the harness and process configuration.
- The server's "same account" flag and the account handle are hints. The own-device
  label is set only by the user.
- Dialogs hold only against an agent that cannot run code or write files as the user
  outside the project. Same-user code can rewrite `device.db` (policy rules, contact
  trust, own-device labels, held messages) or a review file, and no dialog appears;
  nothing in the client can prevent that. The protection is the harness configuration:
  for Claude Code, permission deny rules for the data dirs and the collab binaries plus
  the Bash sandbox. The recipe is in the
  [user guide](user-guide.md#privacy-and-security); details in the
  [connector README](../packages/connector-claude-code/README.md#security-boundary).
  For Codex the connector checks the thread's sandbox (a deny rule for the data dir, no
  reviewer model) before every tool call and keeps dialogs off when it cannot confirm
  it. OpenCode has no sandbox: dialogs are shown there with a warning that the agent can
  technically answer them (a convenience, not a security boundary), or not at all with
  `--no-dialogs`.
- Tool results never contain the data dir or other local paths; review file paths are
  shown only in the dialogs.
- While a task with the result check on is open, everything else the agent sends to
  that contact (messages, tasks, answers) goes through the same kind of check.

## Keys

| Key                                  | Where                                                                                                  |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| device signing key (Ed25519)         | private: device store, wrapped (XChaCha20-Poly1305); public: server directory and contacts' pins       |
| device encryption key (X25519)       | same as the signing key                                                                                |
| wrapping key (32 random bytes)       | OS keychain (macOS Keychain, Linux Secret Service, Windows DPAPI-protected file) or an owner-only file |
| login tokens (access, refresh)       | device store, owner-only file                                                                          |
| token issuer key (built-in, Ed25519) | server database, wrapped with `COLLAB_SIGNING_KEY_SECRET` (required unless the URL is loopback)        |
| webhook secrets, admin API key       | server configuration (external control plane only)                                                     |
| connect code digits                  | only in the dialogs of the two users and in CPace on the two devices; never stored or sent             |

Message encryption is HPKE Auth mode per item (X25519, HKDF-SHA256, ChaCha20-Poly1305)
plus an Ed25519 signature; there is no forward secrecy yet. Details and accepted
limitations: [crypto.md](../spec/crypto.md).

## What is stored, and for how long

Server:

| Data                                                                    | Kept                                                                         |
| ----------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| accounts (id, status, handle), built-in login names and password hashes | until deleted; deleted account ids stay as tombstones forever                |
| devices (public keys, display name, versions)                           | until the account is deleted (revoked devices are kept)                      |
| hashes of every device id and signing key ever registered               | forever (an id never gets other keys)                                        |
| contacts (device pairs, same-account hint, vouched flag)                | until a device's account is deleted                                          |
| queued envelopes (encrypted) with routing header                        | until acknowledged, at most 7 days (results 30 days), capped by entitlements |
| task records (ids, states, times, deadlines)                            | active at most 7 days; then 24 h (rejected), 7 days (never ran) or 30 days   |
| connect windows (routing code, devices, state)                          | 1 hour after closing                                                         |
| refresh tokens and authorization codes (hashes)                         | 30 days per token, 90 days per login; codes 60 s                             |
| outbox events (ids and counts only)                                     | delivered: 24 h; failed: dead-lettered and kept 7 days                       |
| usage counters (per account and hour)                                   | until sent as events                                                         |

The server logs no content, tokens or keys. Operators keep backups, which contain the
same data until they expire.

Device (`device.db` in the data directory, owner-only):

| Data                                                     | Kept                                                                                                |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| device keys (wrapped), account and tokens                | for the life of the device                                                                          |
| contacts (pinned keys, local names, own-device labels)   | until removed                                                                                       |
| inbox: decrypted items (denied items: metadata only)     | content erased 30 days after arrival (`COLLAB_RETENTION_DAYS`); ids, times, states stay             |
| sent items                                               | content erased 30 days after sending; ids, times, states stay                                       |
| hidden ("ask") messages                                  | content erased when hidden; metadata stays                                                          |
| task log                                                 | content (title, outcome, questions, notes) pruned 30 days after the task ended; ids and states stay |
| policy rules                                             | until changed                                                                                       |
| dispatch: sessions, assignments, pins, thread history    | events 1 day; finished items and history 30 days                                                    |
| result review files (`result-review/`)                   | removed when the check is answered; leftovers after 1 day                                           |
| hook state (`<harness>/hook-state/`, e.g. `claude-code`) | 7 days without use                                                                                  |

The device store runs with SQLite `secure_delete`, so erased or hidden content is
overwritten in the file, and the WAL is checkpointed after an erase. Backups taken before
still hold it. On Windows a data dir created by collab gets an owner-only ACL, and a data
dir open to Everyone, Users or Authenticated Users is refused (English group names only;
see the user guide for manual hardening).
