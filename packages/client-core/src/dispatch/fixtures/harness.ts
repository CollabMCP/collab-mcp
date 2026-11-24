// Test fixture (not part of the public API): a store in a temp dir, a fake
// clock and a fake file system for the dispatcher tests.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newId } from "@collab-mcp/protocol";
import { openStore, type Store } from "../../store/store.ts";
import {
	createDispatcher,
	type DirectDispatcher,
	type DispatcherOptions,
	type RoutedDispatcher,
} from "../dispatcher.ts";
import type { DispatchEvent, IncomingItem, ReceivePolicy } from "../types.ts";

export const SENDER = "AAAAAAAAAAAAAAAAAAAAAA";
export const T0 = 1_700_000_000_000;
/** Heartbeat interval for the default stale period (30 s). */
export const BEAT = 10_000;

/** Policy decisions as the policy engine hands them over. */
export const ALLOW: ReceivePolicy = { effect: "allow", resultCheck: false };
export const ASK: ReceivePolicy = { effect: "ask", resultCheck: false };

export interface Harness {
	root: string;
	dataDir: string;
	store: Store;
	clock: { t: number };
	files: Set<string>;
	events: DispatchEvent[];
	/**
	 * Lets `ms` pass in steps of at most `BEAT` (the processes stay awake),
	 * calling `onStep` after each step (heartbeats, ticks).
	 */
	advance(ms: number, onStep?: () => void): void;
	routed(extra?: Partial<DispatcherOptions>): RoutedDispatcher;
	direct(extra?: Partial<DispatcherOptions>): DirectDispatcher;
	/**
	 * A routed dispatcher in a simulated second process: its own store
	 * connection and process state, the same clock and fake files. Closed
	 * with the harness.
	 */
	otherProcess(
		extra?: Partial<DispatcherOptions>,
	): Promise<{ d: RoutedDispatcher; events: DispatchEvent[] }>;
	close(): void;
}

export async function harness(): Promise<Harness> {
	const root = mkdtempSync(join(tmpdir(), "collab-dispatch-"));
	const dataDir = join(root, "d");
	const store = await openStore({ dataDir });
	const clock = { t: T0 };
	const files = new Set<string>();
	const events: DispatchEvent[] = [];
	const stores: Store[] = [];
	const make = (
		extra: Partial<DispatcherOptions>,
		mode: "routed" | "direct",
	) => {
		const d = createDispatcher({
			store,
			defaultMode: mode,
			now: () => clock.t,
			hintedFileExists: (folder, rel) => files.has(join(folder, rel)),
			...extra,
		});
		d.subscribe((e) => events.push(e));
		return d;
	};
	return {
		root,
		dataDir,
		store,
		clock,
		files,
		events,
		advance(ms, onStep) {
			let left = ms;
			while (left > 0) {
				const step = Math.min(BEAT, left);
				clock.t += step;
				left -= step;
				onStep?.();
			}
		},
		routed(extra = {}) {
			const d = make(extra, "routed");
			if (d.mode !== "routed") throw new Error("expected routed");
			return d;
		},
		direct(extra = {}) {
			const d = make(extra, "direct");
			if (d.mode !== "direct") throw new Error("expected direct");
			return d;
		},
		async otherProcess(extra = {}) {
			const other = await openStore({ dataDir });
			stores.push(other);
			const d = createDispatcher({
				store: other,
				defaultMode: "routed",
				now: () => clock.t,
				hintedFileExists: (folder, rel) => files.has(join(folder, rel)),
				...extra,
			});
			if (d.mode !== "routed") throw new Error("expected routed");
			const seen: DispatchEvent[] = [];
			d.subscribe((e) => seen.push(e));
			return { d, events: seen };
		},
		close() {
			for (const s of stores) s.close();
			store.close();
			rmSync(root, { recursive: true, force: true });
		},
	};
}

/** The thread key of an item. */
export function ref(it: Pick<IncomingItem, "senderDeviceId" | "threadId">) {
	return { senderDeviceId: it.senderDeviceId, threadId: it.threadId };
}

/** Ids generated in order compare in order (UUIDv7). */
export function ids(n: number): string[] {
	return Array.from({ length: n }, () => newId());
}

export function item(
	overrides: Partial<IncomingItem> = {},
): IncomingItem & { itemId: string; threadId: string } {
	return {
		itemId: newId(),
		threadId: newId(),
		kind: "message",
		senderDeviceId: SENDER,
		...overrides,
	};
}
