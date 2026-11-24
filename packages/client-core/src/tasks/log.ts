// Local task log (store tables task_log and task_log_events, migration 5):
// every task this device sent ('out') or received ('in'), its last known
// state, the outcome (result or decline) and a history of events. Shared by
// all processes of the device. The receiving side keeps the outcome it
// produced, so a result lost on the way can be re-sent without re-running the
// task; the sending side keeps the outcome it received. Decrypted content
// (outcome, open question, event details) is pruned after the result
// retention (`prune`); ids, states and times stay as metadata.

import {
	type DeliveryClass,
	isFinal,
	TaskDeclinedPayload,
	TaskResultPayload,
	TaskState,
} from "@collab-mcp/protocol";
import type { Db, Row, SqlValue } from "../store/db.ts";

export type TaskDirection = "out" | "in";

/**
 * Server task status, or a local status before the server confirmed the
 * task: `pending` (being sent or claimed) and `send_failed` (the request
 * never reached the server).
 */
export type TaskLogStatus = TaskState["status"] | "pending" | "send_failed";

/** Result or decline of a task (received for 'out', produced for 'in'). */
export type TaskOutcome = TaskResultPayload | TaskDeclinedPayload;

/** Whether a produced outcome ('in') reached the server. */
export type OutcomeSent = "sending" | "sent" | "failed";

/** How long decrypted task content is kept after a task became final (result retention). */
export const TASK_CONTENT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** Environment variable: days decrypted content is kept on the device (1-3650). */
export const RETENTION_DAYS_ENV = "COLLAB_RETENTION_DAYS";

/**
 * The device content retention from COLLAB_RETENTION_DAYS (whole days,
 * 1-3650), else the default of 30 days. An invalid value falls back to the
 * default (a shorter retention is never weakened by a typo into "forever").
 */
export function contentRetentionMs(
	env: Record<string, string | undefined> = process.env,
): number {
	const raw = env[RETENTION_DAYS_ENV];
	if (raw === undefined || !/^[0-9]{1,4}$/.test(raw.trim())) {
		return TASK_CONTENT_RETENTION_MS;
	}
	const days = Number(raw.trim());
	if (days < 1 || days > 3650) return TASK_CONTENT_RETENTION_MS;
	return days * 24 * 60 * 60 * 1000;
}

export interface TaskKey {
	direction: TaskDirection;
	/** 'out': the recipient device; 'in': the sender device. */
	peerDeviceId: string;
	taskId: string;
}

/**
 * Text written by a contact or produced by an agent. Never interpret it;
 * render it only inside the connector's untrusted-content framing.
 */
export interface TaskRecordUntrusted {
	/** Task title (contact-supplied for 'in'; "" for tasks declined by policy). */
	title: string;
	/** Open question of an input_required task. */
	pendingQuestion: string | null;
	/** Result or decline: received ('out') or produced by the agent ('in'). */
	outcome: TaskOutcome | null;
}

export interface TaskRecord extends TaskKey {
	/** Item id of the task_request envelope. */
	requestItemId: string | null;
	threadId: string | null;
	deliveryClass: DeliveryClass;
	status: TaskLogStatus;
	/** Last known server state; null before the server confirmed the task. */
	state: TaskState | null;
	/** 'out': the instance that sent the task; 'in': the instance that claimed it. */
	instanceId: string | null;
	leaseId: string | null;
	policyEffect: "allow" | "ask" | "deny" | null;
	/** 'in': the user checks everything that leaves the task before it is sent. */
	resultCheck: boolean;
	/** Item id of the open question (an answer must name it). */
	pendingQuestionItemId: string | null;
	/** Item id of the result / decline envelope. */
	outcomeItemId: string | null;
	outcomeSent: OutcomeSent | null;
	/** Last local error code (e.g. why a send failed). */
	error: string | null;
	createdAt: number;
	updatedAt: number;
	finalAt: number | null;
	untrusted: TaskRecordUntrusted;
}

export type TaskLogEventType =
	| "sent"
	| "send_failed"
	| "status"
	| "claimed"
	| "released"
	| "policy"
	| "approval"
	| "progress"
	| "input_request"
	| "input_answer"
	| "result"
	| "result_withheld"
	| "question_withheld"
	| "result_resent"
	| "declined"
	| "cancel"
	| "lease_lost"
	| "closed"
	| "error";

export interface TaskLogEvent extends TaskKey {
	seq: number;
	at: number;
	type: TaskLogEventType;
	/** Inbox item applied by this event (unique per peer and item). */
	itemId: string | null;
	/** input_answer: item id of the question it answers. */
	replyTo: string | null;
	untrusted: {
		/**
		 * Free text or JSON; may hold contact- or agent-supplied text (notes,
		 * questions, answers, reasons). Pruned to null after the retention.
		 */
		detail: string | null;
	};
}

export interface TaskListFilter {
	direction?: TaskDirection;
	peerDeviceId?: string;
	/** Only active (non-final) tasks. */
	active?: boolean;
	status?: TaskLogStatus;
	/** Newest first; default 100, at most 1000. */
	limit?: number;
}

const COLUMNS =
	"direction, peer_device_id, task_id, request_item_id, thread_id, title, delivery_class, status, state, instance_id, lease_id, policy_effect, result_check, pending_question, pending_question_item_id, outcome, outcome_item_id, outcome_sent, error, created_at, updated_at, final_at";
const EVENT_COLUMNS =
	"seq, direction, peer_device_id, task_id, at, type, item_id, reply_to, detail";

/** Event types whose detail is decrypted content (pruned after the retention). */
const CONTENT_EVENT_TYPES = [
	"progress",
	"input_request",
	"input_answer",
	"declined",
];

const n = (v: unknown) => Number(v);
const optS = (v: unknown) => (typeof v === "string" ? v : null);

function parseJson<T>(
	v: unknown,
	schema: { safeParse(x: unknown): { success: boolean; data?: T } },
): T | null {
	if (typeof v !== "string") return null;
	try {
		const r = schema.safeParse(JSON.parse(v));
		return r.success ? (r.data as T) : null;
	} catch {
		return null;
	}
}

const OutcomeSchema = {
	safeParse(x: unknown): { success: boolean; data?: TaskOutcome } {
		const a = TaskResultPayload.safeParse(x);
		if (a.success) return { success: true, data: a.data };
		const b = TaskDeclinedPayload.safeParse(x);
		return b.success ? { success: true, data: b.data } : { success: false };
	},
};

const OUTCOME_SENT: readonly string[] = ["sending", "sent", "failed"];

function toRecord(row: Row): TaskRecord {
	const effect = optS(row.policy_effect);
	const sent = optS(row.outcome_sent);
	return {
		direction: row.direction === "in" ? "in" : "out",
		peerDeviceId: String(row.peer_device_id),
		taskId: String(row.task_id),
		requestItemId: optS(row.request_item_id),
		threadId: optS(row.thread_id),
		deliveryClass: row.delivery_class === "live_only" ? "live_only" : "durable",
		status: String(row.status) as TaskLogStatus,
		state: parseJson(row.state, TaskState),
		instanceId: optS(row.instance_id),
		leaseId: optS(row.lease_id),
		policyEffect:
			effect === "allow" || effect === "ask" || effect === "deny"
				? effect
				: null,
		resultCheck: n(row.result_check) === 1,
		pendingQuestionItemId: optS(row.pending_question_item_id),
		outcomeItemId: optS(row.outcome_item_id),
		outcomeSent:
			sent !== null && OUTCOME_SENT.includes(sent)
				? (sent as OutcomeSent)
				: null,
		error: optS(row.error),
		createdAt: n(row.created_at),
		updatedAt: n(row.updated_at),
		finalAt: row.final_at === null ? null : n(row.final_at),
		untrusted: {
			title: String(row.title),
			pendingQuestion: optS(row.pending_question),
			outcome: parseJson(row.outcome, OutcomeSchema),
		},
	};
}

function toEvent(row: Row): TaskLogEvent {
	return {
		seq: n(row.seq),
		direction: row.direction === "in" ? "in" : "out",
		peerDeviceId: String(row.peer_device_id),
		taskId: String(row.task_id),
		at: n(row.at),
		type: String(row.type) as TaskLogEventType,
		itemId: optS(row.item_id),
		replyTo: optS(row.reply_to),
		untrusted: { detail: optS(row.detail) },
	};
}

/** True for statuses that never change again. */
export function isFinalStatus(status: TaskLogStatus): boolean {
	return status !== "pending" && status !== "send_failed" && isFinal(status);
}

/** Fields that can be changed after creation (content fields flat). */
export interface TaskRecordPatch {
	requestItemId?: string | null;
	threadId?: string | null;
	title?: string;
	status?: TaskLogStatus;
	state?: TaskState | null;
	instanceId?: string | null;
	leaseId?: string | null;
	policyEffect?: "allow" | "ask" | "deny" | null;
	resultCheck?: boolean;
	pendingQuestion?: string | null;
	pendingQuestionItemId?: string | null;
	outcome?: TaskOutcome | null;
	outcomeItemId?: string | null;
	outcomeSent?: OutcomeSent | null;
	error?: string | null;
}

const PATCH_COLUMNS: Record<keyof TaskRecordPatch, string> = {
	requestItemId: "request_item_id",
	threadId: "thread_id",
	title: "title",
	status: "status",
	state: "state",
	instanceId: "instance_id",
	leaseId: "lease_id",
	policyEffect: "policy_effect",
	resultCheck: "result_check",
	pendingQuestion: "pending_question",
	pendingQuestionItemId: "pending_question_item_id",
	outcome: "outcome",
	outcomeItemId: "outcome_item_id",
	outcomeSent: "outcome_sent",
	error: "error",
};

function sqlValue(key: keyof TaskRecordPatch, value: unknown): SqlValue {
	if (value === null || value === undefined) return null;
	if (key === "state" || key === "outcome") return JSON.stringify(value);
	if (key === "resultCheck") return value ? 1 : 0;
	return value as SqlValue;
}

export interface NewTaskRecord extends TaskKey {
	requestItemId?: string | null;
	threadId?: string | null;
	title: string;
	deliveryClass: DeliveryClass;
	status?: TaskLogStatus;
	instanceId?: string | null;
}

export interface NewTaskEvent {
	detail?: string | null;
	/** Inbox item applied by the event: unique per peer and item. */
	itemId?: string | null;
	replyTo?: string | null;
}

export interface TaskLog {
	get(key: TaskKey): TaskRecord | undefined;
	/** Rows with this task id (own tasks: at most one 'out' row). */
	byTaskId(taskId: string, direction?: TaskDirection): TaskRecord[];
	list(filter?: TaskListFilter): TaskRecord[];
	/** Inserts the row unless it exists; returns the stored row. */
	ensure(record: NewTaskRecord): TaskRecord;
	/** Updates fields (also `updated_at`; `final_at` when the status becomes final). */
	update(key: TaskKey, patch: TaskRecordPatch, tx?: Db): TaskRecord | undefined;
	/**
	 * Records a server state. A final row is never moved back to an active
	 * state (stale answers); a final state may still change (late outcome).
	 * Returns true when something changed.
	 */
	applyState(key: TaskKey, state: TaskState): boolean;
	/**
	 * Appends an event. With `itemId` the event is unique per peer and item:
	 * returns false when that item was already applied (by any process).
	 */
	addEvent(
		key: TaskKey,
		type: TaskLogEventType,
		event?: NewTaskEvent,
		tx?: Db,
	): boolean;
	hasItem(peerDeviceId: string, itemId: string): boolean;
	/** Sequence number of the newest event of the task (0 when none). */
	lastSeq(key: TaskKey): number;
	/** Sequence number of the newest event of any task (0 when none). */
	maxSeq(): number;
	/** Events that applied an inbox item, after `seq`, oldest first. */
	itemEventsSince(seq: number, limit?: number): TaskLogEvent[];
	/** Oldest first. */
	events(key: TaskKey, options?: { limit?: number }): TaskLogEvent[];
	/** The first applied answer naming question `questionItemId` ('in' tasks). */
	answerTo(key: TaskKey, questionItemId: string): TaskLogEvent | undefined;
	/**
	 * Drops decrypted content (outcome, open question, content event details)
	 * of tasks that became final before `cutoff`; keeps the metadata. Returns
	 * the number of task rows changed.
	 */
	prune(cutoff: number): number;
}

function limitOf(limit: number | undefined): number {
	if (limit === undefined || !Number.isSafeInteger(limit) || limit < 1)
		return 100;
	return Math.min(limit, 1000);
}

export function createTaskLog(
	db: Db,
	options: { now?: () => number } = {},
): TaskLog {
	const now = options.now ?? Date.now;
	const get = (key: TaskKey, from: Db = db) => {
		const row = from
			.prepare(
				`SELECT ${COLUMNS} FROM task_log WHERE direction = ? AND peer_device_id = ? AND task_id = ?`,
			)
			.get(key.direction, key.peerDeviceId, key.taskId);
		return row ? toRecord(row) : undefined;
	};
	const updateIn = (tx: Db, key: TaskKey, patch: TaskRecordPatch) => {
		const sets: string[] = [];
		const params: SqlValue[] = [];
		for (const [k, v] of Object.entries(patch)) {
			if (v === undefined) continue;
			const name = k as keyof TaskRecordPatch;
			sets.push(`${PATCH_COLUMNS[name]} = ?`);
			params.push(sqlValue(name, v));
		}
		const t = now();
		sets.push("updated_at = ?");
		params.push(t);
		if (patch.status !== undefined && isFinalStatus(patch.status)) {
			sets.push("final_at = coalesce(final_at, ?)");
			params.push(t);
		}
		tx.prepare(
			`UPDATE task_log SET ${sets.join(", ")} WHERE direction = ? AND peer_device_id = ? AND task_id = ?`,
		).run(...params, key.direction, key.peerDeviceId, key.taskId);
		return get(key, tx);
	};
	// Only a duplicate item is ignored; any other constraint violation throws.
	const addEventIn = (
		tx: Db,
		key: TaskKey,
		type: TaskLogEventType,
		event: NewTaskEvent,
	) =>
		tx
			.prepare(
				"INSERT INTO task_log_events (direction, peer_device_id, task_id, at, type, item_id, reply_to, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (peer_device_id, item_id) WHERE item_id IS NOT NULL DO NOTHING",
			)
			.run(
				key.direction,
				key.peerDeviceId,
				key.taskId,
				now(),
				type,
				event.itemId ?? null,
				event.replyTo ?? null,
				event.detail ?? null,
			).changes > 0;

	return {
		get: (key) => get(key),
		byTaskId(taskId, direction) {
			const rows =
				direction === undefined
					? db
							.prepare(
								`SELECT ${COLUMNS} FROM task_log WHERE task_id = ? ORDER BY created_at DESC`,
							)
							.all(taskId)
					: db
							.prepare(
								`SELECT ${COLUMNS} FROM task_log WHERE task_id = ? AND direction = ? ORDER BY created_at DESC`,
							)
							.all(taskId, direction);
			return rows.map(toRecord);
		},
		list(filter = {}) {
			const where: string[] = [];
			const params: SqlValue[] = [];
			if (filter.direction !== undefined) {
				where.push("direction = ?");
				params.push(filter.direction);
			}
			if (filter.peerDeviceId !== undefined) {
				where.push("peer_device_id = ?");
				params.push(filter.peerDeviceId);
			}
			if (filter.status !== undefined) {
				where.push("status = ?");
				params.push(filter.status);
			}
			if (filter.active) where.push("final_at IS NULL");
			params.push(limitOf(filter.limit));
			return db
				.prepare(
					`SELECT ${COLUMNS} FROM task_log ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY updated_at DESC, rowid DESC LIMIT ?`,
				)
				.all(...params)
				.map(toRecord);
		},
		ensure(record) {
			return db.transaction((tx) => {
				const t = now();
				tx.prepare(
					`INSERT OR IGNORE INTO task_log (direction, peer_device_id, task_id, request_item_id, thread_id, title, delivery_class, status, instance_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				).run(
					record.direction,
					record.peerDeviceId,
					record.taskId,
					record.requestItemId ?? null,
					record.threadId ?? null,
					record.title,
					record.deliveryClass,
					record.status ?? "pending",
					record.instanceId ?? null,
					t,
					t,
				);
				const row = get(record, tx);
				if (!row) throw new Error("task log row missing after insert");
				return row;
			});
		},
		update(key, patch, tx) {
			if (tx) return updateIn(tx, key, patch);
			return db.transaction((t) => updateIn(t, key, patch));
		},
		applyState(key, state) {
			return db.transaction((tx) => {
				const row = get(key, tx);
				if (!row) return false;
				if (row.status !== "pending" && row.status !== "send_failed") {
					if (isFinalStatus(row.status) && !isFinal(state)) return false;
				}
				if (JSON.stringify(row.state) === JSON.stringify(state)) return false;
				const patch: TaskRecordPatch = { status: state.status, state };
				if (
					state.status !== "input_required" &&
					row.untrusted.pendingQuestion !== null
				) {
					patch.pendingQuestion = null;
				}
				if (isFinal(state)) patch.leaseId = null;
				updateIn(tx, key, patch);
				addEventIn(tx, key, "status", { detail: JSON.stringify(state) });
				return true;
			});
		},
		addEvent(key, type, event = {}, tx) {
			if (tx) return addEventIn(tx, key, type, event);
			return db.transaction((t) => addEventIn(t, key, type, event));
		},
		hasItem(peer, itemId) {
			return !!db
				.prepare(
					"SELECT 1 AS x FROM task_log_events WHERE peer_device_id = ? AND item_id = ?",
				)
				.get(peer, itemId);
		},
		lastSeq(key) {
			const row = db
				.prepare(
					"SELECT max(seq) AS s FROM task_log_events WHERE direction = ? AND peer_device_id = ? AND task_id = ?",
				)
				.get(key.direction, key.peerDeviceId, key.taskId);
			return row?.s === null || row?.s === undefined ? 0 : n(row.s);
		},
		maxSeq() {
			const row = db.prepare("SELECT max(seq) AS s FROM task_log_events").get();
			return row?.s === null || row?.s === undefined ? 0 : n(row.s);
		},
		itemEventsSince(seq, limit = 500) {
			return db
				.prepare(
					`SELECT ${EVENT_COLUMNS} FROM task_log_events WHERE seq > ? AND item_id IS NOT NULL ORDER BY seq LIMIT ?`,
				)
				.all(seq, Math.max(1, Math.min(limit, 1000)))
				.map(toEvent);
		},
		events(key, opts = {}) {
			return db
				.prepare(
					`SELECT ${EVENT_COLUMNS} FROM (SELECT * FROM task_log_events WHERE direction = ? AND peer_device_id = ? AND task_id = ? ORDER BY seq DESC LIMIT ?) ORDER BY seq`,
				)
				.all(
					key.direction,
					key.peerDeviceId,
					key.taskId,
					limitOf(opts.limit ?? 1000),
				)
				.map(toEvent);
		},
		answerTo(key, questionItemId) {
			const row = db
				.prepare(
					`SELECT ${EVENT_COLUMNS} FROM task_log_events WHERE direction = ? AND peer_device_id = ? AND task_id = ? AND type = 'input_answer' AND item_id IS NOT NULL AND reply_to = ? ORDER BY seq LIMIT 1`,
				)
				.get(key.direction, key.peerDeviceId, key.taskId, questionItemId);
			return row ? toEvent(row) : undefined;
		},
		prune(cutoff) {
			return db.transaction((tx) => {
				const kinds = CONTENT_EVENT_TYPES.map(() => "?").join(", ");
				tx.prepare(
					`UPDATE task_log_events SET detail = NULL WHERE detail IS NOT NULL AND type IN (${kinds}) AND EXISTS (
						SELECT 1 FROM task_log t WHERE t.direction = task_log_events.direction AND t.peer_device_id = task_log_events.peer_device_id
						  AND t.task_id = task_log_events.task_id AND t.final_at IS NOT NULL AND t.final_at < ?)`,
				).run(...CONTENT_EVENT_TYPES, cutoff);
				return tx
					.prepare(
						"UPDATE task_log SET outcome = NULL, pending_question = NULL, title = '' WHERE final_at IS NOT NULL AND final_at < ? AND (outcome IS NOT NULL OR pending_question IS NOT NULL OR title <> '')",
					)
					.run(cutoff).changes;
			});
		},
	};
}

/** One-line summary of a task's outcome, for listings (may hold untrusted text). */
export function outcomeSummary(record: TaskRecord, maxChars = 200): string {
	const clip = (s: string) =>
		s.length > maxChars ? `${s.slice(0, maxChars)}...` : s;
	const o = record.untrusted.outcome;
	if (o?.kind === "task_result") {
		const head =
			o.status === "completed"
				? "completed"
				: `failed${o.errorCode ? ` (${o.errorCode})` : ""}`;
		const text = o.output.replace(/\s+/g, " ").trim();
		return text ? `${head}: ${clip(text)}` : head;
	}
	if (o?.kind === "task_declined") {
		return o.reason ? `declined: ${clip(o.reason)}` : "declined";
	}
	const s = record.state;
	if (s?.status === "failed") return `failed (${s.reason})`;
	if (s?.status === "expired") return `expired (${s.reason})`;
	if (s?.status === "cancelled") {
		const base = s.wasRunning ? "cancelled while running" : "cancelled";
		return s.reason ? `${base} (${cancelReasonText(s.reason)})` : base;
	}
	return record.status;
}

/**
 * Why the server (not the sender) cancelled a task, for people: a device was
 * revoked, an account was deleted, or a contact was removed.
 */
export function cancelReasonText(reason: string): string {
	switch (reason) {
		case "device_revoked":
			return "a device of the two was revoked";
		case "account_deleted":
			return "the account of one of the two devices was deleted";
		case "contact_removed":
			return "one of the two devices removed the other as a contact";
		default:
			return "cancelled by the server";
	}
}
