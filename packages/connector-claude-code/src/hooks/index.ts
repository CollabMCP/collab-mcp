import type { HookRegistry } from "@collab-mcp/cli";
import {
	type ClaudeCodeAdapterOptions,
	createClaudeCodeAdapter,
} from "./adapter.ts";
import {
	createClaudeCodeHookHandlers,
	type HookHandlerOptions,
} from "./handlers.ts";

export * from "./adapter.ts";
export * from "./handlers.ts";
export * from "./launcher.ts";

export interface RegisterHooksOptions
	extends HookHandlerOptions,
		ClaudeCodeAdapterOptions {}

/**
 * The single registration call for the connector binary: adds the
 * `claude-code` adapter and sets the session-start, user-prompt-submit and
 * stop handlers on a hook registry.
 */
export function registerClaudeCodeHooks(
	hooks: HookRegistry,
	options: RegisterHooksOptions = {},
): void {
	hooks.addAdapter(
		createClaudeCodeAdapter(
			options.findInstance ? { findInstance: options.findInstance } : {},
		),
	);
	const handlers = createClaudeCodeHookHandlers(options);
	for (const [event, handler] of Object.entries(handlers)) {
		hooks.setHandler(event as keyof typeof handlers, handler);
	}
}
