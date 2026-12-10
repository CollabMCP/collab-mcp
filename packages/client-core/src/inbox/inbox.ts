// The device inbox: decrypted incoming items, shared by all processes of the
// device. Unique by (sender device id, item id): concurrent processes that
// receive the same delivery store it once (INSERT OR IGNORE). Read state is
// shared. Sent items are kept too, so a thread shows both directions.
//
// Threads are scoped by the peer device: thread ids are chosen by senders, so
// a contact reusing another conversation's thread id must not join it. A
// thread is (peer device id, thread id), like the dispatcher's ThreadRef.
//
// Denied items (policy effect `deny`) are kept as metadata only (sender, item
// id, kind, task id, times, the deny itself) so dedup and acks still work and
// a denied task request can be declined; their
// decrypted payload is never stored. `get`, `list`, `unreadCount`, `thread`,
// `threads` and `undispatched` never return or count them; `denied()` is the
// audit view.
//
// Deletion (`deleteItems`, `deleteThread`) removes rows of `message` and `signal` items
// only: task items stay, because the task engine and the reply checks of the
// receive path (`referencesOwnTask`) rely on them. Every deleted incoming row
// leaves a tombstone (sender device id, item id, time) that counts as stored
// for dedup (`has`, `insert`), so a replayed envelope of a deleted item is
// acked as a duplicate and never stored, dispatched or notified again.
// Tombstones are kept for TOMBSTONE_RETENTION_MS, well beyond the longest
// time a server keeps an item queued.
//
// Receipts (spec/signals.md section 3): `receipt_sent` tracks which receipt
// state was sent for each incoming message (`claimReceipts`); a receipt that
// arrives moves the `receipt_state` of the named sent messages forward
// (`applyReceipt`). Receipts themselves are never stored as items. Signals are
// stored like messages but never count as unread.

import {
	type DeliveryClass,
	type ItemPayload,
	isMessageStateAdvance,
	MAX_RECEIPT_ITEMS,
	type ReceiptState,
} from "@collabmcp/protocol";
import type { Db, Row, SqlValue } from "../store/db.ts";
import { checkpointErased, type Store } from "../store/store.ts";

export type PolicyEffectRecord = "allow" | "ask" | "deny" | "none";

export interface InboxItem {
	senderDeviceId: string;
	itemId: string;
	/** Payload kind (`message`, `task_request`, ...). */
	kind: string;
	threadId: string | null;
	taskId: string | null;
	replyTo: string | null;
	deliveryClass: DeliveryClass;
	/** Decrypted payload. Untrusted content from the sender. */
	payload: ItemPayload;
	/** Sender's creation time (authenticated, sender clock). */
	createdMs: number;
	receivedAt: number;
	readAt: number | null;
	/** Policy decision at arrival ("none" for kinds the policy does not cover). */
	policyEffect: PolicyEffectRecord;
	/** Result check flag of the policy decision at arrival. */
	policyResultCheck: boolean;
	needsDialog: boolean;
	/** True once the item was handed to the dispatcher. */
	dispatched: boolean;
	/**
	 * When the device retention erased the decrypted content (null: kept).
	 * The payload then has the same kind and ids with empty text fields.
	 */
	contentRemovedAt: number | null;
	/**
	 * A group item: the member device that sent it (MLS-authenticated);
	 * `senderDeviceId` is then the group id, the item's peer. Null for 1:1 items.
	 */
	memberDeviceId: string | null;
}

/**
 * `unknown`: no answer in time or the connection dropped after the item was
 * handed to the connection; the server may hold it. Retry with the same item
 * id (the server deduplicates).
 */
export type SentStatus = "sending" | "queued" | "pushed" | "failed" | "unknown";

export interface SentItem {
	itemId: string;
	recipientDeviceId: string;
	kind: string;
	threadId: string | null;
	taskId: string | null;
	replyTo: string | null;
	deliveryClass: DeliveryClass;
	payload: ItemPayload;
	createdMs: number;
	status: SentStatus;
	errorCode: string | null;
	updatedAt: number;
	/** When the device retention erased the content (null: kept). */
	contentRemovedAt: number | null;
	/**
	 * Latest state the recipient reported with a receipt (`message` items
	 * only); null until a receipt arrives.
	 */
	receiptState: ReceiptState | null;
	receiptAt: number | null;
}

/**
 * Receipts claimed for sending: one per (peer device, state), at most
 * MAX_RECEIPT_ITEMS ids each. The claim is a lease (`claimedAt`): after a
 * send, `completeReceipts` records the state; after a failure,
 * `releaseReceipts` makes it due at once. A claim that is neither (the
 * process exited or crashed) is due again after RECEIPT_CLAIM_LEASE_MS.
 */
export interface ReceiptBatch {
	peerDeviceId: string;
	state: ReceiptState;
	itemIds: string[];
	claimedAt: number;
}

/** How long a claimed receipt waits for its sender before it is due again. */
export const RECEIPT_CLAIM_LEASE_MS = 5 * 60_000;

/** A denied item: metadata only, the payload was not stored. */
export interface DeniedInboxItem {
	senderDeviceId: string;
	itemId: string;
	kind: string;
	/** Task id (also visible in the envelope header); null for other kinds. */
	taskId: string | null;
	deliveryClass: DeliveryClass;
	createdMs: number;
	receivedAt: number;
}

/**
 * True for a message that arrived under an `ask` policy while the user has
 * not decided yet whether its content may reach the agent. Harness
 * connectors show only its metadata until the user approves it in a dialog
 * (`recordContentDecision`).
 */
export function contentNeedsApproval(
	item: Pick<InboxItem, "kind" | "policyEffect" | "needsDialog">,
): boolean {
	return (
		item.kind === "message" && item.policyEffect === "ask" && item.needsDialog
	);
}

/**
 * The user's decision on an `ask` message: `shown` lets its content reach the
 * agent from now on; `hidden` turns it into a denied item (metadata only, the
 * payload is dropped).
 */
export type ContentDecision = "shown" | "hidden";

export interface InboxFilter {
	unread?: boolean;
	threadId?: string;
	senderDeviceId?: string;
	kind?: string;
	/** Newest first by default. */
	limit?: number;
	/** Only items received after this time (ms). */
	since?: number;
}

/** A conversation with one peer device. */
export interface InboxThreadRef {
	peerDeviceId: string;
	threadId: string;
}

export type ThreadEntry =
	| ({ direction: "in" } & InboxItem)
	| ({ direction: "out" } & SentItem);

export interface NewInboxItem {
	senderDeviceId: string;
	itemId: string;
	payload: ItemPayload;
	deliveryClass: DeliveryClass;
	createdMs: number;
	policyEffect: PolicyEffectRecord;
	policyResultCheck: boolean;
	needsDialog: boolean;
	/**
	 * Receipts to the sender were off when the message arrived: it never
	 * gets a `delivered` receipt (a later `read` follows the setting then).
	 */
	receiptsOff?: boolean;
	/**
	 * A group item: the member device that sent it; `senderDeviceId` is the
	 * group id. Group items never get receipts.
	 */
	memberDeviceId?: string;
}

export const DEFAULT_LIST_LIMIT = 100;
export const MAX_LIST_LIMIT = 1000;
/**
 * How long a tombstone of a deleted item is kept. It must outlast the
 * server's maximum queue retention (30 days for the reference server), after
 * which a well-behaved server can no longer redeliver the item.
 */
export const TOMBSTONE_RETENTION_MS = 180 * 24 * 60 * 60 * 1000;
/** Most items one deleteItems call accepts. */
export const MAX_DELETE_ITEMS = 1000;

/** What a delete removed. */
export interface DeleteResult {
	/** Incoming items deleted (each left a tombstone). */
	received: number;
	/** Sent items deleted. */
	sent: number;
}

const INSERT_COLUMNS =
	"sender_device_id, item_id, kind, thread_id, task_id, reply_to, delivery_class, payload, created_ms, received_at, read_at, policy_effect, policy_result_check, needs_dialog, dispatched, receipt_sent, member_device_id";
const COLUMNS = `${INSERT_COLUMNS}, content_removed_at`;
const SENT_INSERT_COLUMNS =
	"item_id, recipient_device_id, kind, thread_id, task_id, reply_to, delivery_class, payload, created_ms, status, error_code, updated_at";
const SENT_COLUMNS = `${SENT_INSERT_COLUMNS}, content_removed_at, receipt_state, receipt_at`;

/** Payload fields that are ids or structure, kept when content is erased. */
const KEPT_FIELDS: ReadonlySet<string> = new Set([
	"kind",
	"taskId",
	"threadId",
	"replyTo",
	"deliveryClass",
	"deadlines",
	"status",
]);
/** Required text fields: kept as "" so the payload keeps its shape. */
const TEXT_FIELDS: ReadonlySet<string> = new Set([
	"text",
	"title",
	"instructions",
	"note",
	"question",
	"answer",
	"output",
]);

/**
 * The payload with its content erased: ids and structure kept, required
 * text fields empty, everything else (hints, reasons, error codes, file
 * names) dropped.
 */
export function erasedPayload(payload: unknown): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	if (payload === null || typeof payload !== "object") return out;
	for (const [key, value] of Object.entries(payload)) {
		if (KEPT_FIELDS.has(key)) out[key] = value;
		else if (TEXT_FIELDS.has(key)) out[key] = "";
	}
	// A signal's data is required: its type (structure) stays, the body goes.
	const data = (payload as { kind?: unknown; data?: { type?: unknown } }).data;
	if (
		(payload as { kind?: unknown }).kind === "signal" &&
		typeof data?.type === "string"
	) {
		out.data = { type: data.type };
	}
	return out;
}

const optN = (v: unknown) =>
	v === null || v === undefined
		? null
		: typeof v === "bigint"
			? Number(v)
			: Number(v);

/** Denied items are metadata only and never shown. */
const VISIBLE = "policy_effect <> 'deny'";

const n = (v: unknown) => (typeof v === "bigint" ? Number(v) : Number(v));
const optS = (v: unknown) => (typeof v === "string" ? v : null);

function toItem(row: Row): InboxItem {
	return {
		senderDeviceId: String(row.sender_device_id),
		itemId: String(row.item_id),
		kind: String(row.kind),
		threadId: optS(row.thread_id),
		taskId: optS(row.task_id),
		replyTo: optS(row.reply_to),
		deliveryClass: row.delivery_class === "live_only" ? "live_only" : "durable",
		payload: JSON.parse(String(row.payload)) as ItemPayload,
		createdMs: n(row.created_ms),
		receivedAt: n(row.received_at),
		readAt: row.read_at === null ? null : n(row.read_at),
		policyEffect: String(row.policy_effect) as PolicyEffectRecord,
		policyResultCheck: n(row.policy_result_check) === 1,
		needsDialog: n(row.needs_dialog) === 1,
		dispatched: n(row.dispatched) === 1,
		contentRemovedAt: optN(row.content_removed_at),
		memberDeviceId: optS(row.member_device_id),
	};
}

function toSent(row: Row): SentItem {
	return {
		itemId: String(row.item_id),
		recipientDeviceId: String(row.recipient_device_id),
		kind: String(row.kind),
		threadId: optS(row.thread_id),
		taskId: optS(row.task_id),
		replyTo: optS(row.reply_to),
		deliveryClass: row.delivery_class === "live_only" ? "live_only" : "durable",
		payload: JSON.parse(String(row.payload)) as ItemPayload,
		createdMs: n(row.created_ms),
		// 'delivered' is the former name of 'pushed' (older processes).
		status: (row.status === "delivered"
			? "pushed"
			: String(row.status)) as SentStatus,
		errorCode: optS(row.error_code),
		updatedAt: n(row.updated_at),
		contentRemovedAt: optN(row.content_removed_at),
		receiptState:
			row.receipt_state === "delivered" || row.receipt_state === "read"
				? row.receipt_state
				: null,
		receiptAt: optN(row.receipt_at),
	};
}

/** Incoming messages with a receipt due (see the partial index inbox_items_receipts). */
const RECEIPT_PENDING =
	"kind = 'message' AND policy_effect <> 'deny' AND (receipt_sent IS NULL OR (receipt_sent = 'delivered' AND read_at IS NOT NULL))";
/** Signals are data for programs: never counted as unread for the user. */
const COUNTS_AS_UNREAD = "kind <> 'signal'";

function payloadField(payload: ItemPayload, key: string): string | null {
	const v = (payload as Record<string, unknown>)[key];
	return typeof v === "string" ? v : null;
}

function limitOf(limit: number | undefined): number {
	if (limit === undefined) return DEFAULT_LIST_LIMIT;
	if (!Number.isSafeInteger(limit) || limit < 1) return DEFAULT_LIST_LIMIT;
	return Math.min(limit, MAX_LIST_LIMIT);
}

export interface Inbox {
	/**
	 * Stores an item inside the caller's transaction. Returns true when this
	 * call inserted it, false when (sender, item) was already stored or was
	 * deleted (tombstone). A
	 * denied item is stored as metadata only (the payload is dropped).
	 */
	insert(tx: Db, item: NewInboxItem, receivedAt: number): boolean;
	/**
	 * True when (sender, item) is stored, denied or not, or was deleted and
	 * its tombstone is kept (dedup, acks).
	 */
	has(senderDeviceId: string, itemId: string): boolean;
	/** A stored item that was not denied. */
	get(senderDeviceId: string, itemId: string): InboxItem | undefined;
	/**
	 * Stored items (not denied) with this item id, from any sender, newest
	 * first (normally one; item ids are only unique per sender).
	 */
	findByItemId(itemId: string): InboxItem[];
	/** Newest first; denied items are never listed. */
	list(filter?: InboxFilter): InboxItem[];
	/** Unread items that were not denied (signals do not count). */
	unreadCount(): number;
	/** Denied items, metadata only, newest first (audit view). */
	denied(options?: { limit?: number }): DeniedInboxItem[];
	/**
	 * True when this device sent an item of one of `kinds` about `taskId` to
	 * `recipientDeviceId` (failed sends do not count).
	 */
	hasSentForTask(
		recipientDeviceId: string,
		taskId: string,
		kinds: readonly string[],
	): boolean;
	/** True when a non-denied item of `kind` about `taskId` came from `senderDeviceId`. */
	hasReceivedForTask(
		senderDeviceId: string,
		taskId: string,
		kind: string,
	): boolean;
	/** Marks items read for every process of the device. Returns how many changed. */
	markRead(
		items: ReadonlyArray<{ senderDeviceId: string; itemId: string }>,
	): number;
	markThreadRead(thread: InboxThreadRef): number;
	/**
	 * Records the user's decision on a message held by `contentNeedsApproval`
	 * (every process of the device sees it). Returns false when the item is
	 * not (or no longer) held, so a decision is never applied twice.
	 */
	recordContentDecision(
		senderDeviceId: string,
		itemId: string,
		decision: ContentDecision,
	): boolean;
	/** Incoming and sent items of a thread, oldest first. */
	thread(thread: InboxThreadRef, options?: { limit?: number }): ThreadEntry[];
	/** Threads with their latest activity, newest first. */
	threads(options?: { limit?: number }): Array<{
		peerDeviceId: string;
		threadId: string;
		lastActivityAt: number;
		unread: number;
		items: number;
	}>;
	/** Items stored but not yet handed to the dispatcher (crash recovery). */
	undispatched(limit?: number): InboxItem[];
	markDispatched(senderDeviceId: string, itemId: string): void;
	recordSent(
		item: Omit<
			SentItem,
			| "status"
			| "errorCode"
			| "updatedAt"
			| "contentRemovedAt"
			| "receiptState"
			| "receiptAt"
		>,
	): void;
	updateSent(itemId: string, status: SentStatus, errorCode?: string): void;
	getSent(itemId: string): SentItem | undefined;
	/** Sent items, newest first (receipts are never kept as sent items). */
	listSent(filter?: {
		recipientDeviceId?: string;
		threadId?: string;
		kind?: string;
		limit?: number;
	}): SentItem[];
	/**
	 * Applies a receipt from `peerDeviceId` inside the caller's transaction:
	 * every id that names a `message` this device sent to that same device
	 * moves forward to `state` (never back). Other ids are ignored. Returns the
	 * ids that changed.
	 */
	applyReceipt(
		tx: Db,
		peerDeviceId: string,
		state: ReceiptState,
		itemIds: readonly string[],
		at: number,
	): string[];
	/**
	 * Claims due receipts for sending (one process of the device at a time
	 * holds a claim): incoming messages stored (`delivered`) or read (`read`)
	 * since their last receipt. Messages of peers for which `send(peer)` is
	 * false are marked done without a receipt. At most `limit` messages.
	 */
	claimReceipts(
		send: (peerDeviceId: string) => boolean,
		limit?: number,
	): ReceiptBatch[];
	/** Records that the receipt of a claimed batch was sent. */
	completeReceipts(batch: ReceiptBatch): void;
	/** Gives back a claim whose receipt could not be sent (it becomes due again). */
	releaseReceipts(batch: ReceiptBatch): void;
	/**
	 * Device retention: erases the decrypted content of incoming items
	 * received before `cutoff` and of sent items created before it (ids,
	 * kinds, times, read and delivery state stay; see `erasedPayload`). With
	 * secure_delete on, the old content is overwritten in the file; the WAL
	 * is checkpointed afterwards. Returns how many items were erased.
	 */
	pruneContent(cutoff: number): number;
	/**
	 * Deletes incoming `message` and `signal` items (denied or not) and leaves a tombstone
	 * for each, in one transaction. Items of other kinds and unknown items are
	 * skipped. At most MAX_DELETE_ITEMS per call (more throws a RangeError).
	 * The content is overwritten in the file (secure_delete, WAL checkpoint).
	 */
	deleteItems(
		items: ReadonlyArray<{ senderDeviceId: string; itemId: string }>,
	): DeleteResult;
	/**
	 * Deletes the `message` and `signal` items of a thread in both directions: incoming
	 * ones leave tombstones; sent ones still `sending` are kept (a retry
	 * reuses the row).
	 */
	deleteThread(thread: InboxThreadRef): DeleteResult;
	/** Drops tombstones of items deleted before `cutoff`. Returns how many. */
	pruneTombstones(cutoff: number): number;
}

/**
 * Prepares, inside one write transaction, a delete of the incoming `message`
 * rows matching `where`: each gets a tombstone, its dispatch record is closed
 * (state `done`, so no instance sees it as pending and the dispatch retention
 * removes it), then the row is deleted. Returns a function that runs it for
 * one set of `where` parameters and returns how many rows it deleted.
 */
function incomingDeleter(
	tx: Db,
	where: string,
	at: number,
): (...params: SqlValue[]) => number {
	const match = `${where} AND kind IN ('message', 'signal')`;
	const tombstone = tx.prepare(
		`INSERT OR REPLACE INTO inbox_tombstones (sender_device_id, item_id, deleted_at)
		 SELECT sender_device_id, item_id, ? FROM inbox_items WHERE ${match}`,
	);
	const closeDispatch = tx.prepare(
		`UPDATE dispatch_items SET state = 'done', done_at = ? WHERE state <> 'done'
		 AND (sender_device_id, item_id) IN (SELECT sender_device_id, item_id FROM inbox_items WHERE ${match})`,
	);
	const del = tx.prepare(`DELETE FROM inbox_items WHERE ${match}`);
	// Opportunistic: tombstones expire even where no task engine runs.
	tx.prepare("DELETE FROM inbox_tombstones WHERE deleted_at < ?").run(
		at - TOMBSTONE_RETENTION_MS,
	);
	return (...params) => {
		tombstone.run(at, ...params);
		closeDispatch.run(at, ...params);
		return del.run(...params).changes;
	};
}

export function createInbox(
	store: Pick<Store, "db">,
	options: {
		now?: () => number;
		/** Called after items were marked read (a `read` receipt may be due). */
		onRead?: () => void;
	} = {},
): Inbox {
	const db = store.db;
	const now = options.now ?? Date.now;
	const read = (changed: number) => {
		if (changed > 0) options.onRead?.();
		return changed;
	};
	return {
		insert(tx, item, receivedAt) {
			const denied = item.policyEffect === "deny";
			// Denied: metadata only. The task id is kept (it is in the envelope
			// header too) so a denied task request can still be declined.
			const field = (key: string) =>
				denied && key !== "taskId" ? null : payloadField(item.payload, key);
			const r = tx
				.prepare(
					// A tombstoned item counts as stored: never insert it again.
					`INSERT OR IGNORE INTO inbox_items (${INSERT_COLUMNS})
					 SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?
					 WHERE NOT EXISTS (SELECT 1 FROM inbox_tombstones WHERE sender_device_id = ? AND item_id = ?)`,
				)
				.run(
					item.senderDeviceId,
					item.itemId,
					item.payload.kind,
					field("threadId"),
					field("taskId"),
					field("replyTo"),
					item.deliveryClass,
					// Denied: metadata only, the decrypted content is not kept.
					denied ? "null" : JSON.stringify(item.payload),
					item.createdMs,
					receivedAt,
					item.policyEffect,
					!denied && item.policyResultCheck ? 1 : 0,
					!denied && item.needsDialog ? 1 : 0,
					denied ? 1 : 0,
					item.memberDeviceId !== undefined
						? "read"
						: item.receiptsOff === true && item.payload.kind === "message"
							? "delivered"
							: null,
					item.memberDeviceId ?? null,
					item.senderDeviceId,
					item.itemId,
				);
			return r.changes > 0;
		},
		has(sender, itemId) {
			return !!db
				.prepare(
					`SELECT 1 AS x FROM inbox_items WHERE sender_device_id = ? AND item_id = ?
					 UNION ALL
					 SELECT 1 AS x FROM inbox_tombstones WHERE sender_device_id = ? AND item_id = ?
					 LIMIT 1`,
				)
				.get(sender, itemId, sender, itemId);
		},
		get(sender, itemId) {
			const row = db
				.prepare(
					`SELECT ${COLUMNS} FROM inbox_items WHERE sender_device_id = ? AND item_id = ? AND ${VISIBLE}`,
				)
				.get(sender, itemId);
			return row ? toItem(row) : undefined;
		},
		findByItemId(itemId) {
			if (typeof itemId !== "string") return [];
			return db
				.prepare(
					`SELECT ${COLUMNS} FROM inbox_items WHERE item_id = ? AND ${VISIBLE} ORDER BY received_at DESC, rowid DESC LIMIT 10`,
				)
				.all(itemId)
				.map(toItem);
		},
		list(filter = {}) {
			const where: string[] = [VISIBLE];
			const params: SqlValue[] = [];
			// Signals never count as unread (they are data, not news for the user).
			if (filter.unread) where.push(`read_at IS NULL AND ${COUNTS_AS_UNREAD}`);
			if (filter.threadId !== undefined) {
				where.push("thread_id = ?");
				params.push(filter.threadId);
			}
			if (filter.senderDeviceId !== undefined) {
				where.push("sender_device_id = ?");
				params.push(filter.senderDeviceId);
			}
			if (filter.kind !== undefined) {
				where.push("kind = ?");
				params.push(filter.kind);
			}
			if (filter.since !== undefined) {
				where.push("received_at > ?");
				params.push(filter.since);
			}
			params.push(limitOf(filter.limit));
			return db
				.prepare(
					`SELECT ${COLUMNS} FROM inbox_items WHERE ${where.join(" AND ")} ORDER BY received_at DESC, rowid DESC LIMIT ?`,
				)
				.all(...params)
				.map(toItem);
		},
		unreadCount() {
			return n(
				db
					.prepare(
						`SELECT count(*) AS c FROM inbox_items WHERE read_at IS NULL AND ${VISIBLE} AND ${COUNTS_AS_UNREAD}`,
					)
					.get()?.c ?? 0,
			);
		},
		denied(opts = {}) {
			return db
				.prepare(
					"SELECT sender_device_id, item_id, kind, task_id, delivery_class, created_ms, received_at FROM inbox_items WHERE policy_effect = 'deny' ORDER BY received_at DESC, rowid DESC LIMIT ?",
				)
				.all(limitOf(opts.limit))
				.map((r) => ({
					senderDeviceId: String(r.sender_device_id),
					itemId: String(r.item_id),
					kind: String(r.kind),
					taskId: optS(r.task_id),
					deliveryClass:
						r.delivery_class === "live_only" ? "live_only" : "durable",
					createdMs: n(r.created_ms),
					receivedAt: n(r.received_at),
				}));
		},
		hasSentForTask(recipient, taskId, kinds) {
			if (kinds.length === 0) return false;
			return !!db
				.prepare(
					`SELECT 1 AS x FROM sent_items WHERE recipient_device_id = ? AND task_id = ? AND status <> 'failed' AND kind IN (${kinds.map(() => "?").join(", ")}) LIMIT 1`,
				)
				.get(recipient, taskId, ...kinds);
		},
		hasReceivedForTask(sender, taskId, kind) {
			return !!db
				.prepare(
					`SELECT 1 AS x FROM inbox_items WHERE sender_device_id = ? AND task_id = ? AND kind = ? AND ${VISIBLE} LIMIT 1`,
				)
				.get(sender, taskId, kind);
		},
		markRead(items) {
			if (items.length === 0) return 0;
			const changed = db.transaction((tx) => {
				const t = now();
				const stmt = tx.prepare(
					"UPDATE inbox_items SET read_at = ? WHERE sender_device_id = ? AND item_id = ? AND read_at IS NULL",
				);
				let changed = 0;
				for (const i of items) {
					changed += stmt.run(t, i.senderDeviceId, i.itemId).changes;
				}
				return changed;
			});
			return read(changed);
		},
		markThreadRead(ref) {
			return read(
				db.transaction(
					(tx) =>
						tx
							.prepare(
								"UPDATE inbox_items SET read_at = ? WHERE sender_device_id = ? AND thread_id = ? AND read_at IS NULL",
							)
							.run(now(), ref.peerDeviceId, ref.threadId).changes,
				),
			);
		},
		recordContentDecision(sender, itemId, decision) {
			const held =
				"kind = 'message' AND policy_effect = 'ask' AND needs_dialog = 1";
			const changed = db.transaction((tx) => {
				if (decision === "shown") {
					return (
						tx
							.prepare(
								`UPDATE inbox_items SET needs_dialog = 0 WHERE sender_device_id = ? AND item_id = ? AND ${held}`,
							)
							.run(sender, itemId).changes > 0
					);
				}
				if (decision !== "hidden") return false;
				// Like a denied item: metadata only, the content is dropped.
				return (
					tx
						.prepare(
							`UPDATE inbox_items SET policy_effect = 'deny', payload = 'null', thread_id = NULL, reply_to = NULL,
							 policy_result_check = 0, needs_dialog = 0, read_at = coalesce(read_at, ?)
							 WHERE sender_device_id = ? AND item_id = ? AND ${held}`,
						)
						.run(now(), sender, itemId).changes > 0
				);
			});
			// Hidden: the content was overwritten (secure_delete); do not
			// leave it in the WAL either.
			if (changed && decision === "hidden") checkpointErased(db);
			return changed;
		},
		thread(ref, opts = {}) {
			const limit = limitOf(opts.limit);
			const incoming: ThreadEntry[] = db
				.prepare(
					`SELECT ${COLUMNS} FROM inbox_items WHERE sender_device_id = ? AND thread_id = ? AND ${VISIBLE} ORDER BY received_at DESC LIMIT ?`,
				)
				.all(ref.peerDeviceId, ref.threadId, limit)
				.map((r) => ({ direction: "in" as const, ...toItem(r) }));
			const outgoing: ThreadEntry[] = db
				.prepare(
					`SELECT ${SENT_COLUMNS} FROM sent_items WHERE recipient_device_id = ? AND thread_id = ? ORDER BY created_ms DESC LIMIT ?`,
				)
				.all(ref.peerDeviceId, ref.threadId, limit)
				.map((r) => ({ direction: "out" as const, ...toSent(r) }));
			const at = (e: ThreadEntry) =>
				e.direction === "in" ? e.receivedAt : e.createdMs;
			return [...incoming, ...outgoing]
				.sort((a, b) => at(a) - at(b))
				.slice(-limit);
		},
		threads(opts = {}) {
			return db
				.prepare(
					`SELECT peer, thread_id, max(at) AS last, sum(unread) AS unread, sum(items) AS items FROM (
						SELECT sender_device_id AS peer, thread_id, received_at AS at, (read_at IS NULL AND ${COUNTS_AS_UNREAD}) AS unread, 1 AS items FROM inbox_items WHERE thread_id IS NOT NULL AND ${VISIBLE}
						UNION ALL
						SELECT recipient_device_id AS peer, thread_id, created_ms AS at, 0 AS unread, 1 AS items FROM sent_items WHERE thread_id IS NOT NULL
					) GROUP BY peer, thread_id ORDER BY last DESC LIMIT ?`,
				)
				.all(limitOf(opts.limit))
				.map((r) => ({
					peerDeviceId: String(r.peer),
					threadId: String(r.thread_id),
					lastActivityAt: n(r.last),
					unread: n(r.unread),
					items: n(r.items),
				}));
		},
		undispatched(limit = 100) {
			return db
				.prepare(
					`SELECT ${COLUMNS} FROM inbox_items WHERE dispatched = 0 AND ${VISIBLE} ORDER BY received_at LIMIT ?`,
				)
				.all(limitOf(limit))
				.map(toItem);
		},
		markDispatched(sender, itemId) {
			db.transaction((tx) => {
				tx.prepare(
					"UPDATE inbox_items SET dispatched = 1 WHERE sender_device_id = ? AND item_id = ?",
				).run(sender, itemId);
			});
		},
		recordSent(item) {
			db.transaction((tx) => {
				tx.prepare(
					`INSERT INTO sent_items (${SENT_INSERT_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'sending', NULL, ?)
					 ON CONFLICT (item_id) DO UPDATE SET status = 'sending', error_code = NULL, updated_at = excluded.updated_at`,
				).run(
					item.itemId,
					item.recipientDeviceId,
					item.kind,
					item.threadId,
					item.taskId,
					item.replyTo,
					item.deliveryClass,
					JSON.stringify(item.payload),
					item.createdMs,
					now(),
				);
			});
		},
		listSent(filter = {}) {
			const where: string[] = ["1 = 1"];
			const params: SqlValue[] = [];
			if (filter.recipientDeviceId !== undefined) {
				where.push("recipient_device_id = ?");
				params.push(filter.recipientDeviceId);
			}
			if (filter.threadId !== undefined) {
				where.push("thread_id = ?");
				params.push(filter.threadId);
			}
			if (filter.kind !== undefined) {
				where.push("kind = ?");
				params.push(filter.kind);
			}
			params.push(limitOf(filter.limit));
			return db
				.prepare(
					`SELECT ${SENT_COLUMNS} FROM sent_items WHERE ${where.join(" AND ")} ORDER BY created_ms DESC, rowid DESC LIMIT ?`,
				)
				.all(...params)
				.map(toSent);
		},
		applyReceipt(tx, peer, state, itemIds, at) {
			const select = tx.prepare(
				"SELECT receipt_state FROM sent_items WHERE item_id = ? AND recipient_device_id = ? AND kind = 'message'",
			);
			const update = tx.prepare(
				"UPDATE sent_items SET receipt_state = ?, receipt_at = ? WHERE item_id = ?",
			);
			const changed: string[] = [];
			for (const id of new Set(itemIds)) {
				const row = select.get(id, peer);
				if (!row) continue;
				const current = row.receipt_state === null ? "sent" : row.receipt_state;
				if (
					current !== "sent" &&
					current !== "delivered" &&
					current !== "read"
				) {
					continue;
				}
				if (!isMessageStateAdvance(current, state)) continue;
				update.run(state, at, id);
				changed.push(id);
			}
			return changed;
		},
		claimReceipts(send, limit = 1000) {
			return db.transaction((tx) => {
				const t = now();
				const rows = tx
					.prepare(
						`SELECT sender_device_id, item_id, read_at FROM inbox_items WHERE ${RECEIPT_PENDING}
						 AND (receipt_claimed_at IS NULL OR receipt_claimed_at <= ?)
						 ORDER BY sender_device_id, received_at LIMIT ?`,
					)
					.all(
						t - RECEIPT_CLAIM_LEASE_MS,
						Math.max(1, Math.min(limit, 10_000)),
					);
				const claim = tx.prepare(
					"UPDATE inbox_items SET receipt_claimed_at = ? WHERE sender_device_id = ? AND item_id = ?",
				);
				// Receipts off for this peer: the state counts as done, never sent.
				const skip = tx.prepare(
					`UPDATE inbox_items SET receipt_sent = ?, receipt_claimed_at = NULL
					 WHERE sender_device_id = ? AND item_id = ? AND (receipt_sent IS NULL OR receipt_sent <> 'read')`,
				);
				const batches = new Map<string, ReceiptBatch[]>();
				const allowed = new Map<string, boolean>();
				for (const r of rows) {
					const peer = String(r.sender_device_id);
					const itemId = String(r.item_id);
					// A read message gets one `read` receipt (it implies delivered).
					const state: ReceiptState = r.read_at === null ? "delivered" : "read";
					let ok = allowed.get(peer);
					if (ok === undefined) {
						ok = send(peer);
						allowed.set(peer, ok);
					}
					if (!ok) {
						skip.run(state, peer, itemId);
						continue;
					}
					claim.run(t, peer, itemId);
					const key = `${peer}/${state}`;
					const list = batches.get(key) ?? [];
					let batch = list[list.length - 1];
					if (!batch || batch.itemIds.length >= MAX_RECEIPT_ITEMS) {
						batch = { peerDeviceId: peer, state, itemIds: [], claimedAt: t };
						list.push(batch);
						batches.set(key, list);
					}
					batch.itemIds.push(itemId);
				}
				return [...batches.values()].flat();
			});
		},
		completeReceipts(batch) {
			db.transaction((tx) => {
				// Never back: a `read` sent meanwhile by another claim stays.
				const stmt = tx.prepare(
					`UPDATE inbox_items SET receipt_sent = CASE WHEN receipt_sent = 'read' THEN 'read' ELSE ? END,
					 receipt_claimed_at = CASE WHEN receipt_claimed_at = ? THEN NULL ELSE receipt_claimed_at END
					 WHERE sender_device_id = ? AND item_id = ?`,
				);
				for (const id of batch.itemIds) {
					stmt.run(batch.state, batch.claimedAt, batch.peerDeviceId, id);
				}
			});
		},
		releaseReceipts(batch) {
			db.transaction((tx) => {
				const stmt = tx.prepare(
					"UPDATE inbox_items SET receipt_claimed_at = NULL WHERE sender_device_id = ? AND item_id = ? AND receipt_claimed_at = ?",
				);
				for (const id of batch.itemIds) {
					stmt.run(batch.peerDeviceId, id, batch.claimedAt);
				}
			});
		},
		updateSent(itemId, status, errorCode) {
			db.transaction((tx) => {
				tx.prepare(
					"UPDATE sent_items SET status = ?, error_code = ?, updated_at = ? WHERE item_id = ?",
				).run(status, errorCode ?? null, now(), itemId);
			});
		},
		pruneContent(cutoff) {
			if (!Number.isFinite(cutoff)) return 0;
			const erased = db.transaction((tx) => {
				const t = now();
				let count = 0;
				const items = tx
					.prepare(
						`SELECT sender_device_id, item_id, payload FROM inbox_items
						 WHERE received_at < ? AND content_removed_at IS NULL AND payload <> 'null' LIMIT 5000`,
					)
					.all(cutoff);
				const setItem = tx.prepare(
					"UPDATE inbox_items SET payload = ?, content_removed_at = ?, needs_dialog = 0 WHERE sender_device_id = ? AND item_id = ?",
				);
				for (const r of items) {
					let parsed: unknown;
					try {
						parsed = JSON.parse(String(r.payload));
					} catch {
						parsed = null;
					}
					count += setItem.run(
						JSON.stringify(erasedPayload(parsed)),
						t,
						String(r.sender_device_id),
						String(r.item_id),
					).changes;
				}
				const sent = tx
					.prepare(
						"SELECT item_id, payload FROM sent_items WHERE created_ms < ? AND content_removed_at IS NULL LIMIT 5000",
					)
					.all(cutoff);
				const setSent = tx.prepare(
					"UPDATE sent_items SET payload = ?, content_removed_at = ? WHERE item_id = ?",
				);
				for (const r of sent) {
					let parsed: unknown;
					try {
						parsed = JSON.parse(String(r.payload));
					} catch {
						parsed = null;
					}
					count += setSent.run(
						JSON.stringify(erasedPayload(parsed)),
						t,
						String(r.item_id),
					).changes;
				}
				return count;
			});
			if (erased > 0) checkpointErased(db);
			return erased;
		},
		deleteItems(items) {
			if (items.length > MAX_DELETE_ITEMS) {
				throw new RangeError(`at most ${MAX_DELETE_ITEMS} items per call`);
			}
			const received = db.transaction((tx) => {
				const deleteOne = incomingDeleter(
					tx,
					"sender_device_id = ? AND item_id = ?",
					now(),
				);
				let count = 0;
				for (const i of items) {
					if (typeof i.senderDeviceId !== "string") continue;
					if (typeof i.itemId !== "string") continue;
					count += deleteOne(i.senderDeviceId, i.itemId);
				}
				return count;
			});
			if (received > 0) checkpointErased(db);
			return { received, sent: 0 };
		},
		deleteThread(ref) {
			const result = db.transaction((tx) => {
				const received = incomingDeleter(
					tx,
					"sender_device_id = ? AND thread_id = ?",
					now(),
				)(ref.peerDeviceId, ref.threadId);
				const sent = tx
					.prepare(
						"DELETE FROM sent_items WHERE recipient_device_id = ? AND thread_id = ? AND kind IN ('message', 'signal') AND status <> 'sending'",
					)
					.run(ref.peerDeviceId, ref.threadId).changes;
				return { received, sent };
			});
			if (result.received + result.sent > 0) checkpointErased(db);
			return result;
		},
		pruneTombstones(cutoff) {
			if (!Number.isFinite(cutoff)) return 0;
			return db.transaction(
				(tx) =>
					tx
						.prepare("DELETE FROM inbox_tombstones WHERE deleted_at < ?")
						.run(cutoff).changes,
			);
		},
		getSent(itemId) {
			const row = db
				.prepare(`SELECT ${SENT_COLUMNS} FROM sent_items WHERE item_id = ?`)
				.get(itemId);
			return row ? toSent(row) : undefined;
		},
	};
}
