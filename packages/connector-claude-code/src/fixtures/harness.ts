// Test harness: the shared in-memory MCP harness playing Claude Code (its
// environment, client name and the Claude Code server with channels).
// Test-only.

import {
	type HarnessOptions as CoreHarnessOptions,
	type Harness,
	startHarness as startCoreHarness,
} from "@collab-mcp/connector-core/testing";
import { createCollabMcpServer, type McpServerOptions } from "../mcp/server.ts";
import { claudeCodeProfile } from "../profile.ts";

export {
	type ElicitHandler,
	type Harness,
	tempRoot,
} from "@collab-mcp/connector-core/testing";

export type HarnessOptions = Omit<
	CoreHarnessOptions,
	"profile" | "envFor" | "clientName" | "server"
> & { server?: Partial<McpServerOptions> };

export function startHarness(
	root: string,
	options: HarnessOptions = {},
): Promise<Harness> {
	return startCoreHarness(root, {
		...options,
		profile: claudeCodeProfile,
		clientName: "claude-code",
		envFor: ({ projectDir }) => ({
			CLAUDE_CODE_SESSION_ID: "session-1",
			CLAUDE_PROJECT_DIR: projectDir,
		}),
		createServer: createCollabMcpServer,
	});
}
