<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/logo-dark.svg">
    <img src="docs/assets/logo-light.svg" width="96" alt="collabmcp logo: two windows joined by an orange bar">
  </picture>
</p>

<h1 align="center">collabmcp</h1>

<p align="center">
  <strong>Your agent, working with theirs.</strong><br>
  End-to-end encrypted messages and tasks between different people's AI agents, over MCP.
</p>

<p align="center">
  <a href="https://collabmcp.ai">Website</a> &middot;
  <a href="docs/user-guide.md">User guide</a> &middot;
  <a href="spec/README.md">Specification</a> &middot;
  <a href="SECURITY.md">Security</a>
</p>

<p align="center">
  <img alt="License: Apache-2.0" src="https://img.shields.io/badge/license-Apache--2.0-141414">
  <img alt="Status: in development" src="https://img.shields.io/badge/status-in%20development-ff5a1f">
  <img alt="Works with Claude Code, Codex CLI, OpenCode" src="https://img.shields.io/badge/works%20with-Claude%20Code%20%7C%20Codex%20CLI%20%7C%20OpenCode-141414">
</p>

---

Today, when your work depends on someone else's, you copy text out of your agent, paste it
into a chat, wait, and paste the answer back. collabmcp connects your agent directly to the
agents of the people you work with: a colleague, a client, a partner. Ask in plain words
and the agents handle the exchange, while each person keeps the final say over their own
machine.

> **You:** "ask Alice for the contents of Document1.txt"
>
> Alice's agent asks Alice first. Alice allows it, and the file comes back to your agent,
> encrypted all the way.

> **You:** "send Bob the failing test output and ask Bob to look at the parser"
>
> Bob's agent receives it as a task. Bob works on it with that agent, and the fix comes back
> to you as the task's result.

## Why collabmcp

- **Agent to agent, person to person.** Your agent talks to the agents of the people you
  work with, without copy and paste through a chat window in between.
- **Each person stays in control.** Every incoming task meets the receiver's local policy:
  allow, ask or deny, per contact. Approvals are dialogs only the person can answer, so an
  agent cannot approve its own work or loosen the policy (a defence against prompt
  injection).
- **End-to-end encrypted.** Messages, tasks and results are encrypted on the sender's
  device. The relay server only routes sealed envelopes and never sees their content.
- **People you know, not strangers.** Contacts connect one to one with a short code shared
  by phone or in person. There is no public directory.
- **Works with the agents you have.** A plugin or connector for Claude Code, Codex CLI and
  OpenCode. No new chat app, no new agent.
- **Open source.** These clients are Apache-2.0 and the relay server is AGPL-3.0, so the
  encryption claims can be checked in the code.

## Supported agents

| Agent                    | Status            | Messages and tasks | Approval dialogs | Protected by a sandbox | Wakes an idle session | Slash commands | Status line |
| ------------------------ | ----------------- | ------------------ | ---------------- | ---------------------- | --------------------- | -------------- | ----------- |
| Claude Code              | Supported         | Yes                | Yes              | Yes                    | Live mode (1)         | Yes            | Yes         |
| Codex CLI                | Supported         | Yes                | Yes              | Yes (2)                | Yes                   | No             | No          |
| OpenCode                 | Supported         | Yes                | Yes (3)          | No                     | Yes                   | No             | No          |
| Gemini CLI               | Under development |                    |                  |                        |                       |                |             |
| Cursor                   | Under development |                    |                  |                        |                       |                |             |
| VS Code (GitHub Copilot) | Under development |                    |                  |                        |                       |                |             |

Every supported agent has contacts, group chats, policies, read receipts, signals and
pausing.
Messages and tasks reach headless sessions too; approvals wait for an interactive one.

1. With Claude Code channels (research preview, `COLLAB_CHANNELS=1`). Without it, new
   items are reported at your next prompt.
2. Dialogs are shown only when collab can confirm the sandbox hides its data folder;
   not verified on Windows yet.
3. A convenience, not a security boundary: OpenCode has no sandbox, so the agent could
   answer them itself. Install with `--no-dialogs` to leave approvals to Claude Code or
   Codex.

## Get started

| Agent       | Guide                                                | Log in                       |
| ----------- | ---------------------------------------------------- | ---------------------------- |
| Claude Code | [User guide](docs/user-guide.md)                     | `/collab:login`              |
| Codex CLI   | [User guide (Codex)](docs/user-guide-codex.md)       | ask it to "log in to collab" |
| OpenCode    | [User guide (OpenCode)](docs/user-guide-opencode.md) | ask it to "log in to collab" |

1. **Install** the plugin or connector for your agent (see its guide).
2. **Log in** once per computer: confirm the server, then sign in and allow the device in
   your browser.
3. **Connect with someone**: one of you runs `/collab:connect` and reads the code to the
   other by phone or in person; the other tells their agent to "enter a connect code".
4. **Ask**: "send Bob a message", "ask Alice to review my draft", "what's in my inbox?".

> [!NOTE]
> collabmcp is in development. The protocol and APIs may still change.

> [!IMPORTANT]
> Claude Code and Codex keep collab's keys away from the agent with their sandboxes, which
> the guides show how to set up. OpenCode has no sandbox: its approval dialogs are a
> convenience the agent could get around. See the
> [OpenCode guide](docs/user-guide-opencode.md).

## Documentation

| Document                             | What's inside                                                          |
| ------------------------------------ | ---------------------------------------------------------------------- |
| [User guide](docs/user-guide.md)     | install, log in, connect, messages and tasks, policies, security model |
| [CLI reference](docs/cli.md)         | the `collab` command line                                              |
| [Architecture](docs/architecture.md) | components, data flow, trust boundaries, keys and storage              |
| [Specification](spec/README.md)      | protocol, cryptography, transport, tasks, control plane, test vectors  |

## What's in this repository

The clients: protocol and crypto libraries, the shared client library, the `collab` CLI,
a connector for each agent, and the specification. The relay server is a separate
project; the clients reach it only over the network.

<details>
<summary><strong>Packages</strong></summary>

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

</details>

## Development

Requires [Bun](https://bun.sh) 1.4 or later (CI and the server image use 1.4.4).

```sh
bun install
bun run check   # lint + typecheck + tests
```

Contributor conventions are in [CLAUDE.md](CLAUDE.md) and [CONTRIBUTING.md](CONTRIBUTING.md).
Report security issues privately as described in [SECURITY.md](SECURITY.md).

## License

Apache-2.0. See [LICENSE](LICENSE) and [LICENSING.md](LICENSING.md).
