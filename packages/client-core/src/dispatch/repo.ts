// Row mapping for the dispatcher tables (schema version 3). Internal.

import type { TaskHints } from "@collabmcp/protocol";
import type { Db, Row } from "../store/db.ts";
import type {
	DispatchEvent,
	DispatchEventReason,
	DispatchEventType,
	DispatchItem,
	HistoryAction,
	InstanceProfile,
	ItemKind,
	ItemRef,
	ItemState,
	ThreadHistoryEntry,
	ThreadPin,
	ThreadRef,
} from "./types.ts";

function str(v: unknown): string {
	return typeof v === "string" ? v : String(v);
}
function strOrNull(v: unknown): string | null {
	return v === null || v === undefined ? null : str(v);
}
function num(v: unknown): number {
	return typeof v === "bigint" ? Number(v) : Number(v);
}
function numOrNull(v: unknown): number | null {
	return v === null || v === undefined ? null : num(v);
}
function stringArray(v: unknown): string[] {
	try {
		const parsed: unknown = JSON.parse(str(v));
		return Array.isArray(parsed)
			? parsed.filter((x): x is string => typeof x === "string")
			: [];
	} catch {
		return [];
	}
}

// ---- instances

function toInstance(r: Row): InstanceProfile {
	return {
		instanceId: str(r.instance_id),
		displayName: str(r.display_name),
		workspace: {
			folders: stringArray(r.folders),
			gitRemotes: stringArray(r.git_remotes),
		},
		canPrompt: num(r.can_prompt) === 1,
		acceptsUnattendedTasks: num(r.accepts_unattended_tasks) === 1,
		lastUserActivityAt: numOrNull(r.last_user_activity_at),
		harness: str(r.harness),
		harnessSessionId: strOrNull(r.harness_session_id),
		harnessPid: numOrNull(r.harness_pid),
		registeredAt: num(r.registered_at),
		lastHeartbeatAt: num(r.last_heartbeat_at),
		goneAt: numOrNull(r.gone_at),
		pausedAt: numOrNull(r.paused_at),
	};
}

/** Sets (a time) or clears (null) an instance's pause. False when unknown. */
export function setInstancePausedAt(
	db: Db,
	instanceId: string,
	at: number | null,
): boolean {
	return (
		db
			.prepare(
				"UPDATE dispatch_instances SET paused_at = ? WHERE instance_id = ?",
			)
			.run(at, instanceId).changes === 1
	);
}

export function allInstances(db: Db): InstanceProfile[] {
	return db
		.prepare("SELECT * FROM dispatch_instances ORDER BY instance_id")
		.all()
		.map(toInstance);
}

export function getInstance(
	db: Db,
	instanceId: string,
): InstanceProfile | undefined {
	const r = db
		.prepare("SELECT * FROM dispatch_instances WHERE instance_id = ?")
		.get(instanceId);
	return r ? toInstance(r) : undefined;
}

export function instanceByHarnessSession(
	db: Db,
	harnessSessionId: string,
): InstanceProfile | undefined {
	const r = db
		.prepare("SELECT * FROM dispatch_instances WHERE harness_session_id = ?")
		.get(harnessSessionId);
	return r ? toInstance(r) : undefined;
}

/** The newest responding instance started by this harness process. */
export function instanceByHarnessPid(
	db: Db,
	harnessPid: number,
): InstanceProfile | undefined {
	const r = db
		.prepare(
			"SELECT * FROM dispatch_instances WHERE harness_pid = ? ORDER BY gone_at IS NOT NULL, registered_at DESC, last_heartbeat_at DESC, instance_id DESC LIMIT 1",
		)
		.get(harnessPid);
	return r ? toInstance(r) : undefined;
}

/**
 * Moves a harness session id to an instance (taking it from any other).
 * Returns false when the instance is unknown.
 */
export function rebindHarnessSessionRow(
	db: Db,
	instanceId: string,
	harnessSessionId: string,
): boolean {
	releaseHarnessSession(db, harnessSessionId, instanceId);
	return (
		db
			.prepare(
				"UPDATE dispatch_instances SET harness_session_id = ? WHERE instance_id = ?",
			)
			.run(harnessSessionId, instanceId).changes === 1
	);
}

/** Removes a harness session id from every instance except `keepFor`. */
export function releaseHarnessSession(
	db: Db,
	harnessSessionId: string,
	keepFor: string,
): void {
	db.prepare(
		"UPDATE dispatch_instances SET harness_session_id = NULL WHERE harness_session_id = ? AND instance_id != ?",
	).run(harnessSessionId, keepFor);
}

export function nameKey(name: string): string {
	return name.toLowerCase();
}

export function nameTaken(db: Db, name: string, exceptId?: string): boolean {
	const r = db
		.prepare(
			"SELECT instance_id FROM dispatch_instances WHERE display_name_key = ?",
		)
		.get(nameKey(name));
	return r !== undefined && str(r.instance_id) !== exceptId;
}

export function insertInstance(db: Db, p: InstanceProfile): void {
	db.prepare(
		`INSERT INTO dispatch_instances (instance_id, display_name, display_name_key, folders,
			git_remotes, can_prompt, accepts_unattended_tasks, harness, harness_session_id,
			harness_pid, last_user_activity_at, registered_at, last_heartbeat_at, gone_at, paused_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
	).run(
		p.instanceId,
		p.displayName,
		nameKey(p.displayName),
		JSON.stringify(p.workspace.folders),
		JSON.stringify(p.workspace.gitRemotes),
		p.canPrompt ? 1 : 0,
		p.acceptsUnattendedTasks ? 1 : 0,
		p.harness,
		p.harnessSessionId,
		p.harnessPid,
		p.lastUserActivityAt,
		p.registeredAt,
		p.lastHeartbeatAt,
		p.goneAt,
		p.pausedAt,
	);
}

/** Updates the profile of a re-registering instance (keeps its name). */
export function updateInstanceProfile(db: Db, p: InstanceProfile): void {
	db.prepare(
		`UPDATE dispatch_instances SET folders = ?, git_remotes = ?, can_prompt = ?,
			accepts_unattended_tasks = ?, harness = ?, harness_session_id = ?, harness_pid = ?,
			last_user_activity_at = ?, last_heartbeat_at = ?, gone_at = ? WHERE instance_id = ?`,
	).run(
		JSON.stringify(p.workspace.folders),
		JSON.stringify(p.workspace.gitRemotes),
		p.canPrompt ? 1 : 0,
		p.acceptsUnattendedTasks ? 1 : 0,
		p.harness,
		p.harnessSessionId,
		p.harnessPid,
		p.lastUserActivityAt,
		p.lastHeartbeatAt,
		p.goneAt,
		p.instanceId,
	);
}

export function renameInstanceRow(
	db: Db,
	instanceId: string,
	name: string,
): void {
	db.prepare(
		"UPDATE dispatch_instances SET display_name = ?, display_name_key = ? WHERE instance_id = ?",
	).run(name, nameKey(name), instanceId);
}

export function deleteInstance(db: Db, instanceId: string): void {
	db.prepare("DELETE FROM dispatch_instances WHERE instance_id = ?").run(
		instanceId,
	);
	db.prepare("DELETE FROM dispatch_focus WHERE instance_id = ?").run(
		instanceId,
	);
}

/** Marks an instance as not responding (routed mode). */
export function markGone(db: Db, instanceId: string, at: number): void {
	db.prepare(
		"UPDATE dispatch_instances SET gone_at = ? WHERE instance_id = ? AND gone_at IS NULL",
	).run(at, instanceId);
}

/**
 * Heartbeat of a responding instance. Returns false when the instance is
 * unknown or marked as not responding (the connector re-registers then).
 */
export function touchHeartbeat(
	db: Db,
	instanceId: string,
	at: number,
): boolean {
	return (
		db
			.prepare(
				"UPDATE dispatch_instances SET last_heartbeat_at = max(last_heartbeat_at, ?) WHERE instance_id = ? AND gone_at IS NULL",
			)
			.run(at, instanceId).changes === 1
	);
}

/** Heartbeat that also restores an instance marked as not responding. */
export function reviveInstance(db: Db, instanceId: string, at: number): void {
	db.prepare(
		"UPDATE dispatch_instances SET last_heartbeat_at = max(last_heartbeat_at, ?), gone_at = NULL WHERE instance_id = ?",
	).run(at, instanceId);
}

export function touchActivity(db: Db, instanceId: string, at: number): boolean {
	return (
		db
			.prepare(
				`UPDATE dispatch_instances SET last_heartbeat_at = max(last_heartbeat_at, ?),
				last_user_activity_at = max(coalesce(last_user_activity_at, 0), ?)
				WHERE instance_id = ? AND gone_at IS NULL`,
			)
			.run(at, at, instanceId).changes === 1
	);
}

// ---- items

export interface ItemRow extends DispatchItem {
	ignoredBy: string[];
}

function toItem(r: Row): ItemRow {
	let hints: TaskHints = {};
	try {
		const parsed: unknown = JSON.parse(str(r.hints));
		if (parsed && typeof parsed === "object") hints = parsed as TaskHints;
	} catch {
		// Stored hints were validated on insert; treat corruption as no hints.
	}
	return {
		itemId: str(r.item_id),
		threadId: str(r.thread_id),
		kind: str(r.kind) as ItemKind,
		senderDeviceId: str(r.sender_device_id),
		needsDialog: num(r.needs_dialog) === 1,
		hints,
		createdAt: num(r.created_at),
		state: str(r.state) as ItemState,
		assignedInstanceId: strOrNull(r.assigned_instance),
		assignedAt: numOrNull(r.assigned_at),
		assignedByRule: strOrNull(r.assigned_by_rule),
		explanation: strOrNull(r.explanation),
		ignoredBy: stringArray(r.ignored_by),
	};
}

export function publicItem(row: ItemRow): DispatchItem {
	const { ignoredBy: _ignored, ...item } = row;
	return item;
}

/** The item of one sender: item ids are chosen by senders and unique only per sender. */
export function getItemRow(db: Db, ref: ItemRef): ItemRow | undefined {
	const r = db
		.prepare(
			"SELECT * FROM dispatch_items WHERE sender_device_id = ? AND item_id = ?",
		)
		.get(ref.senderDeviceId, ref.itemId);
	return r ? toItem(r) : undefined;
}

export function insertItem(db: Db, item: ItemRow): void {
	db.prepare(
		`INSERT INTO dispatch_items (item_id, thread_id, kind, sender_device_id, needs_dialog, hints,
			created_at, state, assigned_instance, assigned_at, assigned_by_rule, explanation, ignored_by)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
	).run(
		item.itemId,
		item.threadId,
		item.kind,
		item.senderDeviceId,
		item.needsDialog ? 1 : 0,
		JSON.stringify(item.hints),
		item.createdAt,
		item.state,
		item.assignedInstanceId,
		item.assignedAt,
		item.assignedByRule,
		item.explanation,
		JSON.stringify(item.ignoredBy),
	);
}

export function saveItem(db: Db, item: ItemRow): void {
	db.prepare(
		`UPDATE dispatch_items SET state = ?, assigned_instance = ?, assigned_at = ?,
			assigned_by_rule = ?, explanation = ?, ignored_by = ? WHERE sender_device_id = ? AND item_id = ?`,
	).run(
		item.state,
		item.assignedInstanceId,
		item.assignedAt,
		item.assignedByRule,
		item.explanation,
		JSON.stringify(item.ignoredBy),
		item.senderDeviceId,
		item.itemId,
	);
}

export function markItemDone(db: Db, ref: ItemRef, at: number): void {
	db.prepare(
		"UPDATE dispatch_items SET state = 'done', done_at = ? WHERE sender_device_id = ? AND item_id = ?",
	).run(at, ref.senderDeviceId, ref.itemId);
}

export function itemsWhere(
	db: Db,
	where: string,
	...params: (string | number)[]
): ItemRow[] {
	return db
		.prepare(
			`SELECT * FROM dispatch_items WHERE ${where} ORDER BY created_at, item_id`,
		)
		.all(...params)
		.map(toItem);
}

/** Items of one thread in the given states (SQL list such as `('assigned')`). */
export function threadItems(
	db: Db,
	thread: ThreadRef,
	states: string,
): ItemRow[] {
	return itemsWhere(
		db,
		`sender_device_id = ? AND thread_id = ? AND state IN ${states}`,
		thread.senderDeviceId,
		thread.threadId,
	);
}

/** Deletes `done` items finished before `before`. */
export function pruneDoneItems(db: Db, before: number): void {
	db.prepare(
		"DELETE FROM dispatch_items WHERE state = 'done' AND done_at IS NOT NULL AND done_at < ?",
	).run(before);
}

// ---- thread history

export function addHistory(
	db: Db,
	thread: ThreadRef,
	itemId: string | null,
	instanceId: string,
	action: HistoryAction,
	at: number,
): void {
	db.prepare(
		"INSERT INTO dispatch_thread_history (sender_device_id, thread_id, item_id, instance_id, action, at) VALUES (?, ?, ?, ?, ?, ?)",
	).run(thread.senderDeviceId, thread.threadId, itemId, instanceId, action, at);
}

/** Newest first. */
export function readHistory(
	db: Db,
	thread: ThreadRef,
	limit = 200,
): ThreadHistoryEntry[] {
	return db
		.prepare(
			"SELECT * FROM dispatch_thread_history WHERE sender_device_id = ? AND thread_id = ? ORDER BY at DESC, id DESC LIMIT ?",
		)
		.all(thread.senderDeviceId, thread.threadId, limit)
		.map((r) => ({
			senderDeviceId: str(r.sender_device_id),
			threadId: str(r.thread_id),
			itemId: strOrNull(r.item_id),
			instanceId: str(r.instance_id),
			action: str(r.action) as HistoryAction,
			at: num(r.at),
		}));
}

export function pruneHistory(db: Db, before: number): void {
	db.prepare("DELETE FROM dispatch_thread_history WHERE at < ?").run(before);
}

// ---- pins

function toPin(r: Row): ThreadPin {
	return {
		senderDeviceId: str(r.sender_device_id),
		threadId: str(r.thread_id),
		targetKind: str(r.target_kind) === "folder" ? "folder" : "instance",
		target: str(r.target),
		targetLabel: str(r.target_label),
		note: strOrNull(r.note),
		createdAt: num(r.created_at),
		createdBy: strOrNull(r.created_by),
	};
}

export function getPin(db: Db, thread: ThreadRef): ThreadPin | undefined {
	const r = db
		.prepare(
			"SELECT * FROM dispatch_pins WHERE sender_device_id = ? AND thread_id = ?",
		)
		.get(thread.senderDeviceId, thread.threadId);
	return r ? toPin(r) : undefined;
}

export function allPins(db: Db): ThreadPin[] {
	return db
		.prepare(
			"SELECT * FROM dispatch_pins ORDER BY created_at, sender_device_id, thread_id",
		)
		.all()
		.map(toPin);
}

export function pinsTo(
	db: Db,
	kind: ThreadPin["targetKind"],
	target: string,
): ThreadPin[] {
	return db
		.prepare(
			"SELECT * FROM dispatch_pins WHERE target_kind = ? AND target = ? ORDER BY sender_device_id, thread_id",
		)
		.all(kind, target)
		.map(toPin);
}

export function upsertPin(db: Db, pin: ThreadPin): void {
	db.prepare(
		`INSERT INTO dispatch_pins (sender_device_id, thread_id, target_kind, target, target_label, note,
			created_at, created_by)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT (sender_device_id, thread_id) DO UPDATE SET target_kind = excluded.target_kind,
			target = excluded.target, target_label = excluded.target_label, note = excluded.note,
			created_at = excluded.created_at, created_by = excluded.created_by`,
	).run(
		pin.senderDeviceId,
		pin.threadId,
		pin.targetKind,
		pin.target,
		pin.targetLabel,
		pin.note,
		pin.createdAt,
		pin.createdBy,
	);
}

export function deletePin(db: Db, thread: ThreadRef): boolean {
	return (
		db
			.prepare(
				"DELETE FROM dispatch_pins WHERE sender_device_id = ? AND thread_id = ?",
			)
			.run(thread.senderDeviceId, thread.threadId).changes === 1
	);
}

// ---- events

export type NewEvent = Omit<DispatchEvent, "seq" | "origin">;

export function appendEvent(db: Db, ev: NewEvent): number {
	const r = db
		.prepare(
			`INSERT INTO dispatch_events (at, type, item_id, sender_device_id, thread_id, instance_id,
				previous_instance_id, rule, explanation, reason, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		)
		.run(
			ev.at,
			ev.type,
			ev.itemId,
			ev.senderDeviceId,
			ev.threadId,
			ev.instanceId,
			ev.previousInstanceId,
			ev.rule,
			ev.explanation,
			ev.reason,
			ev.note,
		);
	return num(r.lastInsertRowid);
}

export function eventsAfter(
	db: Db,
	seq: number,
	limit = 1000,
): Omit<DispatchEvent, "origin">[] {
	return db
		.prepare("SELECT * FROM dispatch_events WHERE seq > ? ORDER BY seq LIMIT ?")
		.all(seq, limit)
		.map((r) => ({
			seq: num(r.seq),
			type: str(r.type) as DispatchEventType,
			at: num(r.at),
			itemId: strOrNull(r.item_id),
			senderDeviceId: strOrNull(r.sender_device_id),
			threadId: strOrNull(r.thread_id),
			instanceId: strOrNull(r.instance_id),
			previousInstanceId: strOrNull(r.previous_instance_id),
			rule: strOrNull(r.rule),
			explanation: str(r.explanation),
			reason: strOrNull(r.reason) as DispatchEventReason | null,
			note: strOrNull(r.note),
		}));
}

export function maxEventSeq(db: Db): number {
	const r = db.prepare("SELECT max(seq) AS s FROM dispatch_events").get();
	return numOrNull(r?.s) ?? 0;
}

export function pruneEvents(db: Db, before: number): void {
	db.prepare("DELETE FROM dispatch_events WHERE at < ?").run(before);
}
