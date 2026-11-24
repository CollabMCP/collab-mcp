// Public API of the CLI package, for packages that plug in commands or hook
// adapters (see README.md).

export const packageName = "@collab-mcp/cli";

export {
	CommandLineError,
	type CommandLineErrorReason,
	GLOBAL_FLAGS,
	type GlobalFlags,
	type ParsedCommandLine,
	parseCommandLine,
} from "./args.ts";
export { browserCommand, isOpenableUrl, openBrowser } from "./browser.ts";
export {
	builtinCommands,
	createDefaultRegistry,
	isHookInvocation,
	type RunCliOptions,
	runCli,
} from "./cli.ts";
export type {
	ArgSpec,
	CliContext,
	CliIo,
	Command,
	FlagSpec,
	FlagValue,
	FlagValues,
	InputStream,
	ParsedInput,
	Writer,
} from "./command.ts";
export {
	createHookCommand,
	DEFAULT_HOOK_BUDGETS,
	type HookCommandOptions,
	HookFailure,
} from "./commands/hook.ts";
export { plannedCommand } from "./commands/planned.ts";
export { createPolicyCommand } from "./commands/policy.ts";
export {
	createCliKeystore,
	KEYSTORE_ENV,
	KEYSTORE_ENV_VALUES,
	openCliStore,
	toCliError,
} from "./device.ts";
export { CliError, EXIT, type ExitCode, UsageError } from "./errors.ts";
export { helpJson, PROGRAM_NAME, renderHelp } from "./help.ts";
export { type FrameOptions, frameUntrusted } from "./hook/frame.ts";
export {
	installHookGuard,
	isHookProcess,
	logUncaughtHookError,
} from "./hook/guard.ts";
export {
	appendHookLog,
	describeError,
	HOOK_LOG_FILE,
	HOOK_LOG_MAX_BYTES,
	type HookLogEntry,
	type HookLogOptions,
} from "./hook/log.ts";
export {
	createHookRegistry,
	HOOK_ADAPTER_ENV,
	type HookRegistry,
	NEUTRAL_ADAPTER_NAME,
	neutralAdapter,
} from "./hook/registry.ts";
export {
	DEFAULT_HOOK_STDIN_LIMIT,
	DEFAULT_HOOK_STDIN_TIMEOUT_MS,
	HookInputError,
	type HookInputErrorCode,
	parseHookPayload,
	readHookPayload,
	readStdinCapped,
} from "./hook/stdin.ts";
export * from "./hook/types.ts";
export { createOutput, type Output, toJsonLine } from "./output.ts";
export {
	AGENT_ENV_VARS,
	agentEnvironmentVar,
	type CliPrompter,
	createTerminalPrompter,
	sanitizeForTerminal,
	type TerminalPrompterOptions,
	untrustedBlock,
} from "./prompt/terminal.ts";
export { type CommandRegistry, createRegistry } from "./registry.ts";
export {
	type CliSession,
	type ContactTrust,
	contactName,
	contactTrust,
	DEVICE_NAME_ENV,
	goOnline,
	openCliSession,
	resolveContact,
	withCliSession,
} from "./session.ts";
export { CLI_VERSION } from "./version.ts";
