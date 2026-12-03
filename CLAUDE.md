# collab-mcp

Monorepo for an end-to-end encrypted agent-to-agent messaging/task system exposed to
agent harnesses via MCP. This repository is public: never add business, pricing,
strategy or customer material here.

## Layout

- `packages/protocol` (Apache-2.0): Zod schemas, task state machine, deterministic CBOR,
  envelopes. Shared by server and clients.
- `packages/crypto` (Apache-2.0): encryption module, implemented in Rust (`crate/`), compiled
  to WebAssembly (`src/generated`, committed) and wrapped in TypeScript. No I/O. Private keys
  are opaque handles and only leave the module wrapped (encrypted). Only audited crates
  (dalek, RustCrypto) and standard constructions.
- `packages/crypto-conformance` (Apache-2.0, private, test only): conformance suite for
  crypto and a TypeScript reference implementation on `@noble/*` for differential tests.
  Depends on `crypto` only; nothing depends on it.
- `packages/client-core` (Apache-2.0): harness-independent client logic (device store,
  networking, contacts, tasks, policies, dispatch). Must never refer to a specific harness.
- `packages/cli` (Apache-2.0): developer CLI and entry point for harness hooks.
- `packages/connector-core` (Apache-2.0): harness-neutral connector: MCP server and tools,
  dialogs (elicitation), per-session runtime, hook handlers, summary texts, report state.
  Harness specifics come in through a `HarnessProfile`; must never name a harness.
- `packages/connector-claude-code` (Apache-2.0): Claude Code plugin. Only translates
  between Claude Code and connector-core (hook formats, plugin, status line, channels).
- `packages/connector-codex` (Apache-2.0): Codex CLI connector (`collab-codex`: MCP server
  with the Codex profile and hook tool, installer). Only translates between Codex and
  connector-core.
- `packages/connector-opencode` (Apache-2.0): OpenCode connector (`collab-opencode`: MCP
  server with the OpenCode profile, hook adapter and idle watcher for the plugin,
  installer). Only translates between OpenCode and connector-core.
- `packages/opencode-plugin` (Apache-2.0, `@collab-mcp/opencode-plugin`): the OpenCode
  plugin; moves text between OpenCode and `collab-opencode`, never opens the device store.
- `packages/e2e-claude` (Apache-2.0, private, test only): end-to-end test with real Claude Code
  sessions (`bun run e2e:claude`); never part of CI or `bun run check`, costs model calls.
  Runs the relay from a checkout of the server repository (`COLLAB_E2E_SERVER_DIR`).
- `spec/`: protocol and control plane contract specification, test vectors.
- `scripts/release/`: builds the npm tarballs of the published packages (`protocol`,
  `crypto`, `client-core`, `cli`, `connector-core`): compiled JavaScript and declarations,
  one version for all. Published by `.github/workflows/release.yml` on a `v<semver>` tag;
  see `docs/releasing.md`. A new import of another package's `src/` file from a published
  package, or a new `exports` entry, must keep `bun run release:pack` working.

The relay server, its integration tests and the control plane contract tests live in a
separate (private) server repository, which includes this one as its `clients` submodule.
Nothing here may depend on the server; it is reached over the network only.

## Dependency rules

- Internal dependency direction: `crypto` depends on no internal package; `protocol` may
  depend on `crypto`; `client-core` depends on `protocol` and `crypto`; `cli`
  depends on `client-core` and `protocol` (and `crypto` if needed); `connector-core`
  depends on `client-core`, `protocol`, `crypto` and `cli`; `connector-claude-code`,
  `connector-codex` and `connector-opencode` depend on `connector-core` (and on what it
  depends on); `connector-opencode` also on `opencode-plugin`, which depends on no
  internal package.
- Import other packages by package name (`@collab-mcp/protocol`), never by relative path
  into another package's `src`.
- Adding a workspace dependency: add `"@collab-mcp/x": "workspace:*"` to the package's
  `package.json` AND a `{ "path": "../x" }` reference in its `tsconfig.json`.
- Adding an npm dependency: `bun add <pkg>` inside the package directory.

## Conventions

- Use bun: `bun install`, `bun add`, `bun run`, `bunx`, `bun test`. Never npm/npx.
- The Rust toolchain is only needed to change `packages/crypto/crate`: then run
  `bun run build:wasm`, `bun run check:rust` and `bun run check:wasm` in `packages/crypto`
  and commit `src/generated`.
- Runtime code in protocol, crypto, client-core, cli and connector must stay
  Node-compatible (no Bun-only APIs there unless behind an adapter).
- TypeScript strict with `erasableSyntaxOnly`: no enums, no namespaces, no parameter
  properties. Use `as const` objects and union types instead of enums.
- Relative imports always include the `.ts` extension (Biome enforces it).
- Lint/format with Biome (`bun run lint`, `bun run format`). Tabs, double quotes.
- Tests with `bun test`, next to the code as `*.test.ts`. One package:
  `bun test packages/<name>`. Test files may use Bun APIs; source files of Node-compatible
  packages may not (Biome enforces it).
- Multi-process tests use `@collab-mcp/client-core/testing` (start barrier, `killWorkers` in
  afterEach). Timeouts and deadlines in tests are scaled by `COLLAB_TEST_TIMEOUT_SCALE`
  (default 1) through `scaled(ms)`; never rely on fixed sleeps for ordering.
- Test vectors live in `spec/test-vectors/*.json`; tests load them with a path relative to
  the test file (`new URL("../../../spec/test-vectors/x.json", import.meta.url)`).
- Run `bun install` and `bun run check` from the repository (or worktree) root.
- Before finishing any change: `bun run check` must pass.
- Plain ASCII in code, comments and docs: no em/en dashes, curly quotes, ellipsis
  character or fancy arrows.
- Commits: one-line, imperative mood ("add envelope codec"). No body, no Co-Authored-By
  or any attribution trailer.
- Security-sensitive code (crypto, auth, key storage, network input) must validate all
  untrusted input and fail closed.
