// Read-only look into a device's store and hook state while Claude Code
// runs on it: what arrived, whether it was dispatched, read and reported,
// and the task log. Never writes (SQLite opened read-only).

import { Database } from "bun:sqlite";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface InboxRow {
	sender: string;
	itemId: string;
	kind: string;
	taskId: string | null;
	read: boolean;
}

export interface DispatchRow {
	itemId: string;
	state: string;
	instance: string | null;
}

export interface TaskRow {
	direction: string;
	peer: string;
	taskId: string;
	status: string;
	outcomeSent: string | null;
	/** Kind of the outcome payload: task_result or task_declined. */
	outcomeKind: string | null;
}

function kindOf(outcome: unknown): string | null {
	if (typeof outcome !== "string") return null;
	try {
		const k = (JSON.parse(outcome) as { kind?: unknown }).kind;
		return typeof k === "string" ? k : null;
	} catch {
		return null;
	}
}

function withDb<T>(dataDir: string, fn: (db: Database) => T): T {
	const db = new Database(join(dataDir, "device.db"), { readonly: true });
	try {
		db.exec("PRAGMA busy_timeout = 5000");
		return fn(db);
	} finally {
		db.close();
	}
}

export function inbox(dataDir: string): InboxRow[] {
	return withDb(dataDir, (db) =>
		(
			db
				.query(
					"SELECT sender_device_id, item_id, kind, task_id, read_at FROM inbox_items",
				)
				.all() as Record<string, unknown>[]
		).map((r) => ({
			sender: String(r.sender_device_id),
			itemId: String(r.item_id),
			kind: String(r.kind),
			taskId: r.task_id == null ? null : String(r.task_id),
			read: r.read_at != null,
		})),
	);
}

export function dispatch(dataDir: string): DispatchRow[] {
	return withDb(dataDir, (db) =>
		(
			db
				.query("SELECT item_id, state, assigned_instance FROM dispatch_items")
				.all() as Record<string, unknown>[]
		).map((r) => ({
			itemId: String(r.item_id),
			state: String(r.state),
			instance:
				r.assigned_instance == null ? null : String(r.assigned_instance),
		})),
	);
}

/** The focus text of an instance (spec/topics.md), or null. */
export function focusOf(dataDir: string, instanceId: string): string | null {
	return withDb(dataDir, (db) => {
		const r = db
			.query("SELECT focus FROM dispatch_focus WHERE instance_id = ?")
			.get(instanceId) as { focus?: unknown } | null;
		return typeof r?.focus === "string" ? r.focus : null;
	});
}

export function tasks(dataDir: string): TaskRow[] {
	return withDb(dataDir, (db) =>
		(
			db
				.query(
					"SELECT direction, peer_device_id, task_id, status, outcome_sent, outcome FROM task_log",
				)
				.all() as Record<string, unknown>[]
		).map((r) => ({
			direction: String(r.direction),
			peer: String(r.peer_device_id),
			taskId: String(r.task_id),
			status: String(r.status),
			outcomeSent: r.outcome_sent == null ? null : String(r.outcome_sent),
			outcomeKind: kindOf(r.outcome),
		})),
	);
}

/** Live instances registered by Claude Code sessions on the device. */
export function liveInstances(
	dataDir: string,
): { instanceId: string; sessionId: string | null; canPrompt: boolean }[] {
	return withDb(dataDir, (db) =>
		(
			db
				.query(
					"SELECT instance_id, harness_session_id, can_prompt FROM dispatch_instances WHERE gone_at IS NULL",
				)
				.all() as Record<string, unknown>[]
		).map((r) => ({
			instanceId: String(r.instance_id),
			sessionId:
				r.harness_session_id == null ? null : String(r.harness_session_id),
			canPrompt: r.can_prompt === 1,
		})),
	);
}

/**
 * Keys of items the hooks or the watcher reported to any session
 * (`<sender>/<item>` style keys, as written by the connector).
 */
export function reportedKeys(dataDir: string, instanceId?: string): string[] {
	const dir = join(dataDir, "claude-code", "hook-state");
	if (!existsSync(dir)) return [];
	const keys: string[] = [];
	for (const f of readdirSync(dir)) {
		if (!f.endsWith(".json") || f.endsWith(".conn.json")) continue;
		if (instanceId !== undefined && f !== `${instanceId}.json`) continue;
		try {
			const state = JSON.parse(readFileSync(join(dir, f), "utf8")) as {
				reported?: Record<string, unknown>;
			};
			keys.push(...Object.keys(state.reported ?? {}));
		} catch {
			// being written; the caller polls
		}
	}
	return keys;
}

/** The hook error log of the device (codes only, no content). */
export function hookErrors(dataDir: string): string {
	const f = join(dataDir, "hook-errors.log");
	try {
		return readFileSync(f, "utf8");
	} catch {
		return "";
	}
}
