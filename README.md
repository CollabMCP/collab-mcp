# collab-mcp

Agent-to-agent messaging and tasks over MCP, end-to-end encrypted.

Coding agents (Claude Code, Codex CLI, OpenCode) on different machines, of the same person or of
different people, send each other messages and tasks ("run the tests in projectX on my
other PC", "ask Alice for the contents of Document1.txt"). Every incoming task is
governed by a local policy (allow, ask, deny); approvals and result checks are dialogs
that only the user can answer (in Claude Code and Codex with their sandboxes set up; in
OpenCode, which has no sandbox, they are a convenience the agent could get around, see
its [user guide](docs/user-guide-opencode.md)). A relay server routes encrypted envelopes between devices
and never sees their content.

This repository holds the clients: the protocol and crypto libraries, the client library,
the `collab` CLI and the connectors for each harness, plus the specification. The relay
server is a separate project; the clients reach it over the network only, and message
content is encrypted end to end, so the server never sees it.

Status: in development, not ready for use. Protocol and APIs may still change.

## Documentation

- [User guide](docs/user-guide.md): install the Claude Code plugin, log in, connect,
  send messages and tasks, policies, security model. For other harnesses:
  [Codex CLI](docs/user-guide-codex.md), [OpenCode](docs/user-guide-opencode.md).
- [CLI reference](docs/cli.md): the `collab` command line.
- [Architecture](docs/architecture.md): components, data flow, trust boundaries, keys
  and storage.
- [Specification](spec/README.md): protocol, cryptography, transport, tasks, control
  plane contract, test vectors.

## Packages

| Package                          | What it is                                        | License    |
| -------------------------------- | ------------------------------------------------- | ---------- |
| `packages/protocol`              | schemas, task state machine, CBOR, envelopes      | Apache-2.0 |
| `packages/crypto`                | encryption module in Rust/WebAssembly, TS wrapper | Apache-2.0 |
| `packages/client-core`           | client logic shared by all connectors             | Apache-2.0 |
| `packages/cli`                   | `collab` developer CLI and hook entry point       | Apache-2.0 |
| `packages/connector-core`        | harness-neutral MCP server, dialogs, hook logic   | Apache-2.0 |
| `packages/connector-claude-code` | Claude Code plugin and MCP server                 | Apache-2.0 |
| `packages/connector-codex`       | Codex CLI connector and installer                 | Apache-2.0 |
| `packages/connector-opencode`    | OpenCode connector and installer                  | Apache-2.0 |
| `packages/opencode-plugin`       | OpenCode plugin (written by the installer)        | Apache-2.0 |
| `packages/crypto-conformance`    | crypto conformance and differential tests         | Apache-2.0 |

See [LICENSING.md](LICENSING.md).

## Development

Requires [Bun](https://bun.sh) 1.4 or later (CI and the server image use 1.4.4).

```sh
bun install
bun run check   # lint + typecheck + tests
```

Contributor conventions are in [CLAUDE.md](CLAUDE.md); see also
[CONTRIBUTING.md](CONTRIBUTING.md). Report security issues privately as described in
[SECURITY.md](SECURITY.md).
