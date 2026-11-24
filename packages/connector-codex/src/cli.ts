// Command line of the `collab-codex` binary: the collab CLI commands plus
// `install`. The MCP server (`collab-codex mcp`) is started by main.ts
// before this loads. Codex's hooks call the MCP server's `session_hook`
// tool, so there is no hook command here.

import {
	type CommandRegistry,
	createDefaultRegistry,
	createHookRegistry,
	type HookRegistry,
	type RunCliOptions,
	runCli,
} from "@collab-mcp/cli";
import { installCommand } from "./install.ts";

export const BINARY_NAME = "collab-codex";

export interface ConnectorCli {
	registry: CommandRegistry;
	hooks: HookRegistry;
}

export function createConnectorCli(): ConnectorCli {
	const registry = createDefaultRegistry();
	registry.register(installCommand);
	return { registry, hooks: createHookRegistry() };
}

export function runConnectorCli(
	argv: readonly string[],
	options: Omit<RunCliOptions, "registry" | "hooks"> &
		Partial<ConnectorCli> = {},
): Promise<number> {
	const base =
		options.registry && options.hooks
			? { registry: options.registry, hooks: options.hooks }
			: createConnectorCli();
	return runCli(argv, { ...options, ...base });
}
