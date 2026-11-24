import {
	HOOK_EVENTS,
	type HookAdapter,
	type HookEventName,
	type HookHandler,
} from "./types.ts";

/**
 * Name of the adapter the CLI ships. Handlers still run when no adapter is
 * selected, but their output is only printed with an explicit `--adapter`
 * or COLLAB_HOOK_ADAPTER, so a hooks.json that forgets the adapter never
 * injects the neutral JSON as raw text.
 */
export const NEUTRAL_ADAPTER_NAME = "neutral";
/** Selects the adapter when `--adapter` is not given. */
export const HOOK_ADAPTER_ENV = "COLLAB_HOOK_ADAPTER";

/**
 * The neutral adapter: no payload mapping; prints nothing for an empty result,
 * otherwise `{"event", "context"?, "continueReason"?}` as one JSON line.
 */
export const neutralAdapter: HookAdapter = {
	name: NEUTRAL_ADAPTER_NAME,
	format(event, result) {
		const out: Record<string, string> = {};
		if (result.context) out.context = result.context;
		if (result.continueReason) out.continueReason = result.continueReason;
		if (Object.keys(out).length === 0) return undefined;
		return `${JSON.stringify({ event, ...out })}\n`;
	},
};

/** Placeholder until the client core can summarize incoming items. */
const emptyHandler: HookHandler = () => ({});

/**
 * Event handlers and harness adapters used by `collab hook`. Handlers come
 * from client-core-based code (harness-neutral); adapters from connectors.
 */
export interface HookRegistry {
	setHandler(event: HookEventName, handler: HookHandler): void;
	handler(event: HookEventName): HookHandler;
	/** Adds an adapter. Throws when the name is taken. */
	addAdapter(adapter: HookAdapter): void;
	adapter(name: string): HookAdapter | undefined;
	adapterNames(): string[];
}

export function createHookRegistry(): HookRegistry {
	const handlers = new Map<HookEventName, HookHandler>(
		HOOK_EVENTS.map((e) => [e, emptyHandler]),
	);
	const adapters = new Map<string, HookAdapter>([
		[neutralAdapter.name, neutralAdapter],
	]);
	return {
		setHandler(event, handler) {
			if (!handlers.has(event))
				throw new Error(`unknown hook event "${event}"`);
			handlers.set(event, handler);
		},
		handler: (event) => handlers.get(event) ?? emptyHandler,
		addAdapter(adapter) {
			if (!/^[a-z][a-z0-9-]*$/.test(adapter.name)) {
				throw new Error(`invalid hook adapter name "${adapter.name}"`);
			}
			if (adapters.has(adapter.name)) {
				throw new Error(`hook adapter "${adapter.name}" is already registered`);
			}
			adapters.set(adapter.name, adapter);
		},
		adapter: (name) => adapters.get(name),
		adapterNames: () => [...adapters.keys()],
	};
}
