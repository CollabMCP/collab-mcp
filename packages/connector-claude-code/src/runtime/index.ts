// The runtime of a Claude Code session: the shared runtime with the Claude
// Code profile bound, plus the Claude Code environment.

import {
	type ConnectorRuntime,
	type RuntimeOptions as CoreRuntimeOptions,
	openRuntime as openCoreRuntime,
	type ReportActivityResult,
	reportActivity as reportCoreActivity,
} from "@collab-mcp/connector-core";
import { claudeCodeProfile } from "../profile.ts";

export {
	type ConnectorRuntime,
	ConnectorSetupError,
	DEFAULT_DISPATCH_MODE,
	foldersFromRoots,
	GIT_TIMEOUT_MS,
	type GitRemoteReader,
	KEYSTORE_ENV,
	MAX_WORKSPACE_FOLDERS,
	openConnectorDispatcher,
	openConnectorKeystore,
	openConnectorStore,
	type ReportActivityResult,
	type RuntimePrompter,
	readGitRemote,
	resolveWorkspace,
} from "@collab-mcp/connector-core";
export {
	type ClaudeCodeEnv,
	ENV,
	type Env,
	HARNESS_NAME,
	readClaudeCodeEnv,
} from "./env.ts";

export type RuntimeOptions = Omit<CoreRuntimeOptions, "profile"> & {
	profile?: CoreRuntimeOptions["profile"];
};

export function openRuntime(
	options: RuntimeOptions,
): Promise<ConnectorRuntime> {
	return openCoreRuntime({
		...options,
		profile: options.profile ?? claudeCodeProfile,
	});
}

/** Records user activity for the instance of this Claude Code session. */
export function reportActivity(
	options: Omit<Parameters<typeof reportCoreActivity>[0], "profile">,
): Promise<ReportActivityResult> {
	return reportCoreActivity({ ...options, profile: claudeCodeProfile });
}
