// Public API of the Claude Code connector: the shared connector
// (@collab-mcp/connector-core) with the Claude Code profile bound, plus the
// Claude Code parts (hook adapter, launcher, status line, channels, CLI).

export * from "@collab-mcp/connector-core";
export * from "./channels/index.ts";
export * from "./cli.ts";
export * from "./hooks/adapter.ts";
export {
	type ClaudeCodeAdapterOptions,
	type ClaudeCodeHookHandlers,
	createClaudeCodeHookHandlers,
	type HookHandlerOptions,
	type RegisterHooksOptions,
	registerClaudeCodeHooks,
} from "./hooks/index.ts";
export * from "./hooks/launcher.ts";
export {
	createCollabMcpServer,
	type McpServerOptions,
	type StartMcpServerOptions,
	startMcpServer,
} from "./mcp/server.ts";
export { claudeCodeProfile, mapError } from "./profile.ts";
export {
	type ClaudeCodeEnv,
	ENV,
	type Env,
	HARNESS_NAME,
	openRuntime,
	type RuntimeOptions,
	readClaudeCodeEnv,
	reportActivity,
} from "./runtime/index.ts";
export {
	STATUSLINE_STDIN_TIMEOUT_MS,
	type StatuslineCount,
	statuslineCommand,
	statuslineCount,
} from "./statusline.ts";

export const packageName = "@collab-mcp/connector-claude-code";
