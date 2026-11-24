// The collab MCP server for Codex: the shared server with the Codex profile,
// the `session_hook` tool for Codex's hooks and the idle watcher. One
// process per Codex thread.

import {
	type CollabMcpServer,
	createCollabMcpServer,
	type McpServerOptions,
	type StartMcpServerOptions,
	startMcpServer,
} from "@collab-mcp/connector-core";
import { codexProfile } from "./profile.ts";
import {
	type CodexSession,
	type CodexSessionOptions,
	createCodexSession,
} from "./session.ts";

export type CodexServerOptions = Omit<McpServerOptions, "profile"> & {
	session?: CodexSessionOptions;
};

export interface CodexMcpServer extends CollabMcpServer {
	/** The hook tool's and watcher's state (tests: `pollOnce`). */
	readonly codex: CodexSession;
}

function codexOptions<T extends CodexServerOptions>(
	options: T,
): { options: T & McpServerOptions; session: CodexSession } {
	const session = createCodexSession({
		...(options.env ? { env: options.env } : {}),
		...options.session,
	});
	return {
		session,
		options: {
			...options,
			profile: codexProfile,
			tools: [...(options.tools ?? []), session.tool],
			extensions: [session.extension, ...(options.extensions ?? [])],
		},
	};
}

export function createCodexMcpServer(
	options: CodexServerOptions = {},
): CodexMcpServer {
	const { options: o, session } = codexOptions(options);
	return Object.assign(createCollabMcpServer(o), { codex: session });
}

export async function startCodexMcpServer(
	options: Omit<StartMcpServerOptions, "profile"> & {
		session?: CodexSessionOptions;
	} = {},
): Promise<CodexMcpServer> {
	const { options: o, session } = codexOptions(options);
	return Object.assign(await startMcpServer(o), { codex: session });
}
