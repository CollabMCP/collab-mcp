// What is new for a session: items assigned to its instance and updates on
// tasks it sent that its hooks (or its watcher) have not reported yet. Shared
// by the hook handlers and the watcher so both report an item exactly once.

import {
	type InboxItem,
	isPaused,
	type PauseState,
} from "@collab-mcp/client-core";
import {
	claimKeys,
	itemKey,
	readHookState,
	sessionConnected,
} from "./state.ts";
import { type DeviceView, updatesFor, waitingFor } from "./store.ts";
import {
	fromDispatchItem,
	fromUpdateItem,
	type SummaryItem,
} from "./summary.ts";

export interface NewItems {
	items: SummaryItem[];
	/** Hook state keys of `items`, to mark reported once they are told. */
	keys: string[];
}

export interface NewItemsOptions {
	now: number;
	/** Updates could not be read (logged by the caller); the rest still counts. */
	onUpdatesError?: (error: unknown) => void;
	/**
	 * For callers that wake an idle session (watchers, live mode): signals
	 * are left out, since status traffic must not wake a session. They stay
	 * unreported and come with the session's next turn (prompt or stop hook).
	 */
	wake?: boolean;
}

function inboxKind(
	view: DeviceView,
	senderDeviceId: string,
	itemId: string,
): string | undefined {
	try {
		return view.inbox.get(senderDeviceId, itemId)?.kind;
	} catch {
		return undefined;
	}
}

/**
 * The pauses that apply to the instance, or undefined when they cannot be
 * read right now (e.g. the store is busy). Callers then report nothing in
 * this run (nothing is claimed, so it is reported later) and claim no pause.
 */
export function pauseOf(
	view: DeviceView,
	instanceId: string,
): PauseState | undefined {
	try {
		return view.dispatcher.pauseOf(instanceId);
	} catch {
		return undefined;
	}
}

export function newItemsFor(
	view: DeviceView,
	instanceId: string,
	options: NewItemsOptions,
): NewItems {
	const t = options.now;
	// Paused (this session or the whole device): nothing is reported, so no
	// hook, watcher or live push tells the agent; it waits for the resume.
	const pause = pauseOf(view, instanceId);
	if (!pause || isPaused(pause)) return { items: [], keys: [] };
	const state = readHookState(view.stateDir, instanceId, t);
	const isNew = (i: { senderDeviceId: string; itemId: string }) =>
		!Object.hasOwn(state.reported, itemKey(i));
	// Offline: task requests need the server to open, so they are held back
	// (not reported) until the session is connected again. Messages and
	// updates are in the local inbox and readable offline.
	const online = sessionConnected(view.stateDir, instanceId, t);
	const fresh = waitingFor(view, instanceId)
		.filter((i) => isNew(i) && (online || i.kind !== "task"))
		.map((i) => ({
			dispatch: i,
			summary: fromDispatchItem(i, inboxKind(view, i.senderDeviceId, i.itemId)),
		}))
		.filter((i) => !(options.wake && i.summary.kind === "signal"));
	let updates: InboxItem[] = [];
	try {
		updates = updatesFor(view, instanceId).filter(isNew);
	} catch (error) {
		options.onUpdatesError?.(error);
	}
	return {
		items: [
			...fresh.map((i) => i.summary),
			...updates
				.map(fromUpdateItem)
				.filter((i): i is SummaryItem => i !== undefined),
		],
		keys: [...fresh.map((i) => i.dispatch), ...updates].map(itemKey),
	};
}

/**
 * The new items of the session, claimed atomically: marked reported under
 * the state lock, so the stop hook, the watcher and live mode never tell the
 * agent about the same item twice. Returns only what this caller claimed.
 */
export function claimNewItems(
	view: DeviceView,
	instanceId: string,
	options: NewItemsOptions,
): SummaryItem[] {
	const found = newItemsFor(view, instanceId, options);
	if (found.items.length === 0) return [];
	const claimed = new Set(
		claimKeys(view.stateDir, instanceId, found.keys, options.now),
	);
	return found.items.filter((_, i) => claimed.has(found.keys[i] ?? ""));
}
