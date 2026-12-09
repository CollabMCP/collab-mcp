// Public API of the harness-neutral connector: the MCP server and its tools
// (mcp/), the per-session runtime (runtime/) and the hook side (hooks/):
// handlers on the neutral hook model, summary texts, the per-session report
// state and what is new for a session. Connector packages add a
// HarnessProfile and their harness's formats.

export const packageName = "@collabmcp/connector-core";

export * from "./harness.ts";
export * from "./hooks/handlers.ts";
export * from "./hooks/instance.ts";
export * from "./hooks/pending.ts";
export * from "./hooks/state.ts";
export * from "./hooks/store.ts";
export * from "./hooks/summary.ts";
export * from "./hooks/watch-log.ts";
export {
	defineTool,
	type ServerState,
	type ToolContext,
	type ToolSpec,
} from "./mcp/context.ts";
export {
	createElicitationBridge,
	DIALOG_HEAD_LINES,
	type ElicitationBridge,
	type ElicitationBridgeOptions,
	FAST_ACCEPT_MS,
	FAST_CANCEL_MS,
	type FormRequest,
	formLabels,
	HEAD_LINE_WIDTH,
	LABEL_WIDTH,
	renderConnectPrompt,
	renderPolicyPrompt,
} from "./mcp/elicitation.ts";
export {
	type MappedError,
	mapError,
	OFFLINE_HINT,
	ToolError,
} from "./mcp/errors.ts";
export {
	hasUntrustedFrame,
	MAX_RESULT_CHARS,
	noteExposure,
} from "./mcp/format.ts";
export {
	type CollabMcpServer,
	createCollabMcpServer,
	type McpServerOptions,
	SERVER_NAME,
	type ServerExtension,
	type ServerExtensionHandle,
	type ServerExtensionHost,
	type StartMcpServerOptions,
	startMcpServer,
	TOOLS,
} from "./mcp/server.ts";
export {
	type ReportActivityResult,
	reportActivity,
} from "./runtime/activity.ts";
export {
	ConnectorSetupError,
	DEFAULT_DISPATCH_MODE,
	KEYSTORE_ENV,
	openConnectorDispatcher,
	openConnectorKeystore,
	openConnectorStore,
} from "./runtime/device.ts";
export {
	type ConnectorRuntime,
	openRuntime,
	type RuntimeOptions,
	type RuntimePrompter,
} from "./runtime/runtime.ts";
export {
	foldersFromRoots,
	GIT_TIMEOUT_MS,
	type GitRemoteReader,
	MAX_WORKSPACE_FOLDERS,
	readGitRemote,
	resolveWorkspace,
} from "./runtime/workspace.ts";
