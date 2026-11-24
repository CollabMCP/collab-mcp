// Read access to the shared device store for short-lived processes (hooks,
// status line). Never creates a store: a machine where the connector never
// ran has nothing to report.

import { existsSync } from "node:fs";
import { join } from "node:path";
import {
	type ContactBook,
	createContactBook,
	createDispatcher,
	createInbox,
	createTaskLog,
	DB_FILE_NAME,
	type Dispatcher,
	type DispatchItem,
	type Inbox,
	type InboxItem,
	openStore,
	resolveDataDir,
	type Store,
} from "@collab-mcp/client-core";
import { DEFAULT_DISPATCH_MODE } from "../runtime/device.ts";
import { hookStateDir } from "./state.ts";
import { UPDATE_ITEM_KINDS } from "./summary.ts";

/** Busy timeout for hook processes: they have a few seconds in total. */
export const HOOK_BUSY_TIMEOUT_MS = 1_000;

export interface DeviceView {
	readonly store: Store;
	/** The hook state folder of the harness (hookStateDir). */
	readonly stateDir: string;
	/** Harness id of the process (instances of other harnesses are not ours). */
	readonly harnessId: string;
	readonly dispatcher: Dispatcher;
	readonly inbox: Inbox;
	readonly contacts: ContactBook;
	close(): void;
}

export interface OpenDeviceViewOptions {
	harnessId: string;
	env: Readonly<Record<string, string | undefined>>;
	platform: string;
	now?: () => number;
}

/** Wraps an open store (tests and in-process callers). */
export function deviceViewOf(
	store: Store,
	options: { harnessId: string; now?: () => number },
): DeviceView {
	const now = options.now ?? Date.now;
	return {
		store,
		stateDir: hookStateDir(store.dataDir, options.harnessId),
		harnessId: options.harnessId,
		dispatcher: createDispatcher({
			store,
			defaultMode: DEFAULT_DISPATCH_MODE,
			now,
		}),
		inbox: createInbox(store, { now }),
		contacts: createContactBook(store, { now }),
		close: () => store.close(),
	};
}

/**
 * Items assigned to the instance that it has not engaged with yet (not
 * acknowledged, i.e. not shown to the model by a tool). The hooks report
 * these and the status line counts them.
 */
export function waitingFor(
	view: DeviceView,
	instanceId: string,
): DispatchItem[] {
	return view.dispatcher.pendingFor(instanceId, { includeAcknowledged: false });
}

/**
 * Unread updates (results, questions, declines) on tasks the instance sent,
 * oldest first. The hooks announce them like new messages (metadata only).
 */
export function updatesFor(view: DeviceView, instanceId: string): InboxItem[] {
	const log = createTaskLog(view.store.db);
	const out: InboxItem[] = [];
	for (const kind of Object.keys(UPDATE_ITEM_KINDS)) {
		for (const item of view.inbox.list({ unread: true, kind, limit: 200 })) {
			if (!item.taskId) continue;
			const task = log.get({
				direction: "out",
				peerDeviceId: item.senderDeviceId,
				taskId: item.taskId,
			});
			if (task?.instanceId === instanceId) out.push(item);
		}
	}
	return out.sort((a, b) => a.receivedAt - b.receivedAt);
}

/**
 * Opens the device store when it exists; undefined when the connector never
 * ran on this machine. Store errors (permissions, newer schema) propagate.
 */
export async function openDeviceView(
	options: OpenDeviceViewOptions,
): Promise<DeviceView | undefined> {
	const env = { ...options.env };
	const dir = resolveDataDir({ env, platform: options.platform });
	if (!existsSync(join(dir, DB_FILE_NAME))) return undefined;
	const store = await openStore({
		env,
		platform: options.platform,
		busyTimeoutMs: HOOK_BUSY_TIMEOUT_MS,
	});
	try {
		return deviceViewOf(store, {
			harnessId: options.harnessId,
			...(options.now !== undefined ? { now: options.now } : {}),
		});
	} catch (error) {
		store.close();
		throw error;
	}
}
