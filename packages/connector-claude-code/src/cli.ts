// Command line of the `collab-claude` binary: the collab CLI commands plus
// the Claude Code hook adapter and handlers and the status line segment.
// The MCP server (`collab-claude mcp`) is started by main.ts before this loads.

import {
	type CommandRegistry,
	createDefaultRegistry,
	createHookRegistry,
	type HookRegistry,
	type RunCliOptions,
	runCli,
} from "@collab-mcp/cli";
import { allowToolsCommand } from "./allow-tools.ts";
import { doctorCommand } from "./doctor.ts";
import { registerClaudeCodeHooks } from "./hooks/index.ts";
import { watchCommand } from "./hooks/watch.ts";
import { withSessionWatcher } from "./status.ts";
import { statuslineCommand } from "./statusline.ts";
import { statuslineSetupCommand } from "./statusline-setup.ts";

export const BINARY_NAME = "collab-claude";

export interface ConnectorCli {
	registry: CommandRegistry;
	hooks: HookRegistry;
}

/** Registries of the connector binary; callers may register more commands. */
export function createConnectorCli(): ConnectorCli {
	const registry = createDefaultRegistry();
	registry.register(statuslineCommand);
	registry.register(allowToolsCommand);
	registry.register(statuslineSetupCommand);
	registry.register(watchCommand);
	registry.register(doctorCommand);
	const status = registry.get("status");
	if (status) registry.replace(withSessionWatcher(status));
	const hooks = createHookRegistry();
	registerClaudeCodeHooks(hooks);
	return { registry, hooks };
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
