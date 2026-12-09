// Shared plumbing of both dispatcher implementations: write transactions with
// an event log, delivery of logged events to in-process subscribers, and the
// item operations both modes share.

import type { Db } from "../store/db.ts";
import { inheritFocus, markExposedRow } from "./focus.ts";
import {
	addHistory,
	appendEvent,
	eventsAfter,
	getInstance,
	getItemRow,
	type ItemRow,
	insertInstance,
	insertItem,
	instanceByHarnessSession,
	itemsWhere,
	markItemDone,
	maxEventSeq,
	type NewEvent,
	pruneDoneItems,
	pruneEvents,
	pruneHistory,
	publicItem,
	releaseHarnessSession,
	saveItem,
	setInstancePausedAt,
	updateInstanceProfile,
} from "./repo.ts";
import { canTake } from "./rules.ts";
import {
	EVENT_RETENTION_MS,
	HISTORY_RETENTION_MS,
	ITEM_RETENTION_MS,
	resolveDispatchMode,
} from "./settings.ts";
import {
	DispatchError,
	type DispatchEvent,
	type DispatchEventReason,
	type DispatchItem,
	type DispatchListener,
	type DispatchMode,
	type HistoryAction,
	type InstanceProfile,
	type ItemRef,
	type ItemState,
} from "./types.ts";
import { baseName, uniqueName, type ValidRegistration } from "./validate.ts";

export type Emit = (event: NewEvent) => void;

export interface CoreOptions {
	db: Db;
	now: () => number;
	/** This dispatcher's mode, and the connector default it was resolved from. */
	mode: DispatchMode;
	defaultMode: DispatchMode;
	onUnassigned?: ((event: DispatchEvent) => void) | undefined;
	onListenerError?: ((error: unknown) => void) | undefined;
}

export interface Core {
	readonly db: Db;
	readonly now: () => number;
	/**
	 * Runs `fn` in one IMMEDIATE transaction; events it emits are appended to
	 * the shared log in the same transaction and delivered after the commit.
	 * Throws `dispatch_mode_changed` when the device's stored mode no longer
	 * matches this dispatcher.
	 */
	write<T>(fn: (tx: Db, emit: Emit) => T): T;
	/**
	 * Like `write`, returning the events delivered afterwards instead. Called
	 * from a subscriber, it returns nothing: the delivery already running
	 * delivers the new events.
	 */
	writeEvents(fn: (tx: Db, emit: Emit) => void): DispatchEvent[];
	/** Delivers events written since the last delivery (by any process). */
	poll(): DispatchEvent[];
	subscribe(listener: DispatchListener): () => void;
	/** Throws `dispatch_mode_changed` when the stored mode changed. */
	checkMode(db: Db): void;
}

export function createCore(options: CoreOptions): Core {
	const { db, now } = options;
	const listeners = new Set<DispatchListener>();
	let cursor = maxEventSeq(db);
	let writing = false;
	let delivering = false;
	// Seqs this process wrote and has not delivered yet.
	const localSeqs = new Set<number>();

	const checkMode = (tx: Db) => {
		if (resolveDispatchMode(tx, options.defaultMode) !== options.mode) {
			throw new DispatchError("dispatch_mode_changed", "restart session");
		}
	};

	const notify = (event: DispatchEvent) => {
		for (const listener of [...listeners]) {
			try {
				listener(event);
			} catch (error) {
				options.onListenerError?.(error);
			}
		}
		if (event.origin === "local" && event.type === "unassigned") {
			try {
				options.onUnassigned?.(event);
			} catch (error) {
				options.onListenerError?.(error);
			}
		}
	};

	/**
	 * Delivers every event after the cursor exactly once. The cursor moves
	 * past an event before its callbacks run, and a call made from inside a
	 * callback (a subscriber that writes) returns at once: the running loop
	 * picks the new events up on its next fetch.
	 */
	const deliver = (): DispatchEvent[] => {
		if (delivering) return [];
		delivering = true;
		const out: DispatchEvent[] = [];
		try {
			for (;;) {
				const batch = eventsAfter(db, cursor);
				if (batch.length === 0) break;
				for (const raw of batch) {
					if (raw.seq <= cursor) continue;
					cursor = raw.seq;
					const event: DispatchEvent = {
						...raw,
						origin: localSeqs.delete(raw.seq) ? "local" : "remote",
					};
					out.push(event);
					notify(event);
				}
			}
		} finally {
			delivering = false;
			for (const seq of localSeqs) if (seq <= cursor) localSeqs.delete(seq);
		}
		return out;
	};

	const run = <T>(fn: (tx: Db, emit: Emit) => T) => {
		if (writing) throw new Error("dispatcher write is not reentrant");
		writing = true;
		const written: number[] = [];
		let result: T;
		try {
			result = db.transaction((tx) => {
				checkMode(tx);
				return fn(tx, (ev) => {
					written.push(appendEvent(tx, ev));
				});
			});
		} finally {
			writing = false;
		}
		for (const seq of written) localSeqs.add(seq);
		return { result, events: deliver() };
	};

	return {
		db,
		now,
		write: (fn) => run(fn).result,
		writeEvents: (fn) => run(fn).events,
		poll: () => deliver(),
		subscribe(listener) {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		checkMode,
	};
}

export interface Placement {
	instanceId: string | null;
	rule: string;
	explanation: string;
}

export interface ApplyOptions {
	/** Insert the row instead of updating it (new item). */
	isNew?: boolean;
	/** State for an assigned item (default `assigned`). */
	state?: Extract<ItemState, "assigned" | "acknowledged">;
	history?: HistoryAction;
	note?: string | null;
	/** Record and announce even when the instance does not change. */
	force?: boolean;
}

/**
 * Applies a placement to an item: updates (or inserts) the row, records the
 * thread history and emits assigned / reassigned / unassigned. Returns true
 * when something changed.
 */
export function applyPlacement(
	tx: Db,
	emit: Emit,
	item: ItemRow,
	placement: Placement,
	reason: DispatchEventReason,
	at: number,
	options: ApplyOptions = {},
): boolean {
	const previous = item.assignedInstanceId;
	const wasUnassigned = item.state === "unassigned";
	const base = {
		at,
		itemId: item.itemId,
		senderDeviceId: item.senderDeviceId,
		threadId: item.threadId,
		previousInstanceId: previous,
		rule: placement.rule,
		explanation: placement.explanation,
		reason,
		note: options.note ?? null,
	};
	if (placement.instanceId === null) {
		if (wasUnassigned && !options.isNew) {
			if (
				item.assignedByRule !== placement.rule ||
				item.explanation !== placement.explanation
			) {
				item.assignedByRule = placement.rule;
				item.explanation = placement.explanation;
				saveItem(tx, item);
			}
			return false;
		}
		item.state = "unassigned";
		item.assignedInstanceId = null;
		item.assignedAt = null;
		item.assignedByRule = placement.rule;
		item.explanation = placement.explanation;
		if (options.isNew) insertItem(tx, item);
		else saveItem(tx, item);
		emit({ ...base, type: "unassigned", instanceId: null });
		return true;
	}
	if (placement.instanceId === previous && !wasUnassigned && !options.force) {
		return false;
	}
	item.state = options.state ?? "assigned";
	item.assignedInstanceId = placement.instanceId;
	item.assignedAt = at;
	item.assignedByRule = placement.rule;
	item.explanation = placement.explanation;
	if (options.isNew) insertItem(tx, item);
	else saveItem(tx, item);
	addHistory(
		tx,
		item,
		item.itemId,
		placement.instanceId,
		options.history ?? "assigned",
		at,
	);
	emit({
		...base,
		type: previous === null || wasUnassigned ? "assigned" : "reassigned",
		instanceId: placement.instanceId,
	});
	return true;
}

export function requireItem(tx: Db, ref: ItemRef): ItemRow {
	const item = isItemRef(ref) ? getItemRow(tx, ref) : undefined;
	if (!item) throw new DispatchError("unknown_item");
	return item;
}

/** Shape check for item references passed in by callers. */
export function isItemRef(ref: unknown): ref is ItemRef {
	if (ref === null || typeof ref !== "object") return false;
	const r = ref as Record<string, unknown>;
	return typeof r.senderDeviceId === "string" && typeof r.itemId === "string";
}

export interface PendingOptions {
	/** Include items the instance already acknowledged (default true). */
	includeAcknowledged?: boolean;
}

export function pendingItems(
	db: Db,
	instanceId: string,
	options: PendingOptions = {},
): DispatchItem[] {
	const states =
		options.includeAcknowledged === false
			? "('assigned')"
			: "('assigned', 'acknowledged')";
	return itemsWhere(
		db,
		`assigned_instance = ? AND state IN ${states}`,
		instanceId,
	).map(publicItem);
}

/** Marks an item acknowledged by its assignee (idempotent). */
export function acknowledgeItem(
	tx: Db,
	ref: ItemRef,
	instanceId: string,
	at: number,
): DispatchItem {
	const item = requireItem(tx, ref);
	if (item.assignedInstanceId !== instanceId) {
		throw new DispatchError("not_assigned_to_instance");
	}
	if (item.state === "assigned") {
		item.state = "acknowledged";
		saveItem(tx, item);
		addHistory(tx, item, item.itemId, instanceId, "acknowledged", at);
	}
	// The item's text is now in the session's context (spec/topics.md).
	markExposedRow(tx, instanceId, at);
	return publicItem(item);
}

/**
 * Records that the task engine claimed the item for `inst`. A claimed item
 * never moves until `releaseClaim` or `markDone`. Refuses an instance that
 * may not take the item (`instance_cannot_prompt`).
 */
export function claimItem(
	tx: Db,
	emit: Emit,
	ref: ItemRef,
	inst: InstanceProfile,
	at: number,
): DispatchItem {
	const instanceId = inst.instanceId;
	const item = requireItem(tx, ref);
	if (item.state === "done") throw new DispatchError("item_done");
	if (item.state === "claimed") {
		if (item.assignedInstanceId === instanceId) return publicItem(item);
		throw new DispatchError("item_claimed");
	}
	if (!canTake(item, inst)) throw new DispatchError("instance_cannot_prompt");
	// A claimed task's content goes to this session (spec/topics.md).
	markExposedRow(tx, instanceId, at);
	const previous = item.assignedInstanceId;
	const wasUnassigned = item.state === "unassigned";
	item.state = "claimed";
	if (previous !== instanceId || wasUnassigned) {
		item.assignedInstanceId = instanceId;
		item.assignedAt = at;
		item.assignedByRule = "claimed";
		item.explanation = `claimed by ${inst.displayName}`;
		emit({
			at,
			type: wasUnassigned || previous === null ? "assigned" : "reassigned",
			itemId: item.itemId,
			senderDeviceId: item.senderDeviceId,
			threadId: item.threadId,
			instanceId,
			previousInstanceId: previous,
			rule: "claimed",
			explanation: item.explanation,
			reason: "claimed",
			note: null,
		});
	}
	saveItem(tx, item);
	addHistory(tx, item, item.itemId, instanceId, "claimed", at);
	return publicItem(item);
}

/**
 * The claim ended and the claimer is still there: the item is pending for
 * it again. Announced (`assigned`, reason `claim_released`) so the connector
 * learns it.
 */
export function reopenForOwner(
	tx: Db,
	emit: Emit,
	item: ItemRow,
	owner: InstanceProfile,
	at: number,
): void {
	item.state = "assigned";
	item.assignedAt = at;
	item.assignedByRule = "claim_released";
	item.explanation = `the claim ended; pending again for ${owner.displayName}`;
	saveItem(tx, item);
	emit({
		at,
		type: "assigned",
		itemId: item.itemId,
		senderDeviceId: item.senderDeviceId,
		threadId: item.threadId,
		instanceId: owner.instanceId,
		previousInstanceId: owner.instanceId,
		rule: item.assignedByRule,
		explanation: item.explanation,
		reason: "claim_released",
		note: null,
	});
}

export function finishItem(tx: Db, ref: ItemRef, at: number): DispatchItem {
	const item = requireItem(tx, ref);
	if (item.state !== "done") {
		markItemDone(tx, item, at);
		item.state = "done";
	}
	return publicItem(item);
}

/**
 * Inserts a new instance, or updates a known one (keeping its friendly name
 * and clearing a "not responding" mark). The harness session id moves to this
 * instance from any other.
 */
export function saveRegistration(
	tx: Db,
	reg: ValidRegistration,
	t: number,
): InstanceProfile {
	// A newer process of a paused harness session (e.g. its connector
	// restarted) stays paused: the pause belongs to the session the user
	// paused, not to one process of it.
	let inheritedPause: number | null = null;
	let inheritFrom: string | null = null;
	if (reg.harnessSessionId !== null) {
		const previous = instanceByHarnessSession(tx, reg.harnessSessionId);
		if (previous && previous.instanceId !== reg.instanceId) {
			inheritedPause = previous.pausedAt;
			inheritFrom = previous.instanceId;
		}
		releaseHarnessSession(tx, reg.harnessSessionId, reg.instanceId);
	}
	const existing = getInstance(tx, reg.instanceId);
	if (existing) {
		updateInstanceProfile(tx, {
			...existing,
			workspace: reg.workspace,
			canPrompt: reg.canPrompt,
			acceptsUnattendedTasks: reg.acceptsUnattendedTasks,
			harness: reg.harness,
			harnessSessionId: reg.harnessSessionId,
			harnessPid: reg.harnessPid,
			lastUserActivityAt: reg.lastUserActivityAt ?? existing.lastUserActivityAt,
			lastHeartbeatAt: Math.max(existing.lastHeartbeatAt, t),
			goneAt: null,
		});
	} else {
		insertInstance(tx, {
			instanceId: reg.instanceId,
			displayName: uniqueName(tx, baseName(reg)),
			workspace: reg.workspace,
			canPrompt: reg.canPrompt,
			acceptsUnattendedTasks: reg.acceptsUnattendedTasks,
			harness: reg.harness,
			harnessSessionId: reg.harnessSessionId,
			harnessPid: reg.harnessPid,
			lastUserActivityAt: reg.lastUserActivityAt,
			registeredAt: t,
			lastHeartbeatAt: t,
			goneAt: null,
			pausedAt: null,
		});
	}
	if (inheritedPause !== null && existing?.pausedAt == null) {
		setInstancePausedAt(tx, reg.instanceId, inheritedPause);
	}
	// The focus belongs to the session too (spec/topics.md).
	if (inheritFrom !== null) inheritFocus(tx, inheritFrom, reg.instanceId);
	const inst = getInstance(tx, reg.instanceId);
	if (!inst) throw new Error("unreachable: registered instance missing");
	return inst;
}

/** Retention: done items and thread history after 30 days, events after a day. */
export function pruneOld(tx: Db, t: number): void {
	pruneDoneItems(tx, t - ITEM_RETENTION_MS);
	pruneHistory(tx, t - HISTORY_RETENTION_MS);
	pruneEvents(tx, t - EVENT_RETENTION_MS);
}
