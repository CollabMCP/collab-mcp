// The collab MCP server for Claude Code: the shared server
// (@collab-mcp/connector-core) with the Claude Code profile and live mode
// via channels (opt-in, COLLAB_CHANNELS=1). One process per Claude Code
// session.

import {
	type CollabMcpServer,
	type McpServerOptions as CoreServerOptions,
	type StartMcpServerOptions as CoreStartOptions,
	createCollabMcpServer as createCoreServer,
	type ServerExtension,
	startMcpServer as startCoreServer,
} from "@collab-mcp/connector-core";
import {
	CHANNEL_INSTRUCTIONS,
	channelsEnabled,
	enableChannels,
} from "../channels/index.ts";
import { claudeCodeProfile } from "../profile.ts";

export {
	type CollabMcpServer,
	SERVER_NAME,
	TOOLS,
} from "@collab-mcp/connector-core";

/** Live mode: `claude/channel` events for items assigned to this session. */
const channelsExtension: ServerExtension = (host) =>
	enableChannels(host.mcp, host, { env: host.env });

export type McpServerOptions = Omit<CoreServerOptions, "profile"> & {
	profile?: CoreServerOptions["profile"];
};
export type StartMcpServerOptions = Omit<CoreStartOptions, "profile"> & {
	profile?: CoreStartOptions["profile"];
};

function claudeOptions<T extends McpServerOptions>(
	options: T,
): T & CoreServerOptions {
	const env = options.env ?? process.env;
	return {
		...options,
		profile: options.profile ?? claudeCodeProfile,
		...(channelsEnabled(env)
			? {
					instructions: [CHANNEL_INSTRUCTIONS, options.instructions]
						.filter(Boolean)
						.join(" "),
				}
			: {}),
		extensions: [channelsExtension, ...(options.extensions ?? [])],
	};
}

export function createCollabMcpServer(
	options: McpServerOptions = {},
): CollabMcpServer {
	return createCoreServer(claudeOptions(options));
}

export function startMcpServer(
	options: StartMcpServerOptions = {},
): Promise<CollabMcpServer> {
	return startCoreServer(claudeOptions(options));
}
