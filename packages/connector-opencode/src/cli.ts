// Command line of the `collab-opencode` binary: the collab CLI commands, the
// `opencode` hook adapter with the shared handlers, the idle watcher and
// `install`. The MCP server (`collab-opencode mcp`) is started by main.ts
// before this loads.

import {
	type CommandRegistry,
	createDefaultRegistry,
	createHookRegistry,
	type HookRegistry,
	type RunCliOptions,
	runCli,
} from "@collab-mcp/cli";
import { createHookHandlers } from "@collab-mcp/connector-core";
import { opencodeAdapter } from "./adapter.ts";
import { installCommand } from "./install.ts";
import { HARNESS_ID, RESOLVE } from "./profile.ts";
import { watchCommand } from "./watch.ts";

export const BINARY_NAME = "collab-opencode";

export interface ConnectorCli {
	registry: CommandRegistry;
	hooks: HookRegistry;
}

export function createConnectorCli(): ConnectorCli {
	const registry = createDefaultRegistry();
	registry.register(installCommand);
	registry.register(watchCommand);
	const hooks = createHookRegistry();
	hooks.addAdapter(opencodeAdapter);
	const handlers = createHookHandlers({
		harnessId: HARNESS_ID,
		resolve: RESOLVE,
		resumeHint:
			'ask the agent to resume collab (the user confirms in a dialog) or run "collab-opencode resume global" or "collab-opencode resume <session>" in a terminal',
	});
	for (const [event, handler] of Object.entries(handlers)) {
		hooks.setHandler(event as keyof typeof handlers, handler);
	}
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
