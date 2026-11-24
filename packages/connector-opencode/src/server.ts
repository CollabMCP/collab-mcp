// The collab MCP server for OpenCode: the shared server with the OpenCode
// profile (dialogs, or policy only with COLLAB_OPENCODE_DIALOGS=0). One
// process per OpenCode server and project directory, shared by its sessions;
// the plugin's hooks bind it to the root session the user last prompted.

import {
	type CollabMcpServer,
	createCollabMcpServer,
	type McpServerOptions,
	type StartMcpServerOptions,
	startMcpServer,
} from "@collab-mcp/connector-core";
import { profileFor } from "./profile.ts";

export function createOpencodeMcpServer(
	options: Omit<McpServerOptions, "profile"> = {},
): CollabMcpServer {
	return createCollabMcpServer({
		...options,
		profile: profileFor(options.env ?? process.env),
	});
}

export function startOpencodeMcpServer(
	options: Omit<StartMcpServerOptions, "profile"> = {},
): Promise<CollabMcpServer> {
	return startMcpServer({
		...options,
		profile: profileFor(options.env ?? process.env),
	});
}
