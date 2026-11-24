import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newId } from "@collab-mcp/protocol";
import { openStore, type Store } from "../store/store.ts";
import { contentRetentionMs } from "../tasks/log.ts";
import {
	contentNeedsApproval,
	createInbox,
	erasedPayload,
	type Inbox,
	MAX_DELETE_ITEMS,
	type PolicyEffectRecord,
	RECEIPT_CLAIM_LEASE_MS,
	TOMBSTONE_RETENTION_MS,
} from "./inbox.ts";

const SENDER = "AAAAAAAAAAAAAAAAAAAAAA";

let dir: string;
let store: Store;
let inbox: Inbox;

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "collab-inbox-"));
	store = await openStore({ dataDir: join(dir, "data") });
	inbox = createInbox(store);
});
afterEach(() => {
	store.close();
	rmSync(dir, { recursive: true, force: true });
});

function insert(effect: PolicyEffectRecord, kind: "message" | "task_request") {
	const itemId = newId();
	const threadId = newId();
	const payload =
		kind === "message"
			? { kind, threadId, text: "secret" }
			: {
					kind,
					taskId: newId(),
					threadId,
					title: "t",
					instructions: "i",
					deliveryClass: "durable" as const,
				};
	store.db.transaction((tx) =>
		inbox.insert(
			tx,
			{
				senderDeviceId: SENDER,
				itemId,
				payload: payload as never,
				deliveryClass: "durable",
				createdMs: 1,
				policyEffect: effect,
				policyResultCheck: false,
				needsDialog: effect === "ask",
			},
			1,
		),
	);
	return itemId;
}

test("an ask message is held until the user decides; shown is recorded once", () => {
	const id = insert("ask", "message");
	const item = inbox.get(SENDER, id);
	expect(item && contentNeedsApproval(item)).toBe(true);
	expect(inbox.recordContentDecision(SENDER, id, "shown")).toBe(true);
	const shown = inbox.get(SENDER, id);
	expect(shown && contentNeedsApproval(shown)).toBe(false);
	expect(shown?.policyEffect).toBe("ask");
	expect(inbox.recordContentDecision(SENDER, id, "shown")).toBe(false);
	expect(inbox.recordContentDecision(SENDER, id, "hidden")).toBe(false);
});

test("hidden turns the message into a denied item without content", () => {
	const id = insert("ask", "message");
	expect(inbox.recordContentDecision(SENDER, id, "hidden")).toBe(true);
	expect(inbox.get(SENDER, id)).toBeUndefined();
	expect(inbox.has(SENDER, id)).toBe(true);
	expect(inbox.denied().map((d) => d.itemId)).toEqual([id]);
	const row = store.db
		.prepare("SELECT payload FROM inbox_items WHERE item_id = ?")
		.get(id);
	expect(row?.payload).toBe("null");
});

/** True when `marker` appears anywhere in device.db or its WAL. */
function inFile(marker: string): boolean {
	const needle = Buffer.from(marker, "utf8");
	return ["", "-wal"].some((suffix) => {
		try {
			return readFileSync(`${store.dbPath}${suffix}`).includes(needle);
		} catch {
			return false;
		}
	});
}

test("secure_delete is on and hiding erases the text from the file and WAL", () => {
	expect(store.db.prepare("PRAGMA secure_delete").get()?.secure_delete).toBe(1);
	const marker = `HIDE-ME-${newId()}`;
	const itemId = newId();
	store.db.transaction((tx) =>
		inbox.insert(
			tx,
			{
				senderDeviceId: SENDER,
				itemId,
				payload: { kind: "message", threadId: newId(), text: marker } as never,
				deliveryClass: "durable",
				createdMs: 1,
				policyEffect: "ask",
				policyResultCheck: false,
				needsDialog: true,
			},
			1,
		),
	);
	expect(inFile(marker)).toBe(true);
	expect(inbox.recordContentDecision(SENDER, itemId, "hidden")).toBe(true);
	expect(inFile(marker)).toBe(false);
});

test("retention erases old content of received and sent items, keeps metadata", () => {
	const old = insert("allow", "message");
	const held = insert("ask", "message");
	const task = insert("allow", "task_request");
	inbox.recordSent({
		itemId: newId(),
		recipientDeviceId: SENDER,
		kind: "message",
		threadId: null,
		taskId: null,
		replyTo: null,
		deliveryClass: "durable",
		payload: { kind: "message", threadId: newId(), text: "SENT-SECRET" },
		createdMs: 1,
	});
	const fresh = newId();
	store.db.transaction((tx) =>
		inbox.insert(
			tx,
			{
				senderDeviceId: SENDER,
				itemId: fresh,
				payload: { kind: "message", threadId: newId(), text: "new" } as never,
				deliveryClass: "durable",
				createdMs: 100,
				policyEffect: "allow",
				policyResultCheck: false,
				needsDialog: false,
			},
			100,
		),
	);
	expect(inbox.pruneContent(50)).toBe(4);
	const o = inbox.get(SENDER, old);
	expect(o?.contentRemovedAt).not.toBeNull();
	expect(o?.payload).toMatchObject({ kind: "message", text: "" });
	expect(o?.threadId).not.toBeNull();
	// An erased held message is no longer held (nothing left to show).
	const h = inbox.get(SENDER, held);
	expect(h && contentNeedsApproval(h)).toBe(false);
	const t = inbox.get(SENDER, task);
	expect(t?.payload).toEqual({
		kind: "task_request",
		taskId: t?.taskId,
		threadId: t?.threadId,
		title: "",
		instructions: "",
		deliveryClass: "durable",
	} as never);
	expect(inbox.get(SENDER, fresh)?.contentRemovedAt).toBeNull();
	expect(inbox.get(SENDER, fresh)?.payload).toMatchObject({ text: "new" });
	expect(inFile("SENT-SECRET")).toBe(false);
	// Idempotent.
	expect(inbox.pruneContent(50)).toBe(0);
});

test("erasedPayload keeps ids and structure only", () => {
	expect(
		erasedPayload({
			kind: "task_result",
			taskId: "t",
			status: "failed",
			output: "x",
			errorCode: "leak_here",
		}),
	).toEqual({ kind: "task_result", taskId: "t", status: "failed", output: "" });
	expect(
		erasedPayload({ kind: "task_declined", taskId: "t", reason: "r" }),
	).toEqual({ kind: "task_declined", taskId: "t" });
	expect(erasedPayload(null)).toEqual({});
});

test("COLLAB_RETENTION_DAYS sets the retention; invalid values keep 30 days", () => {
	const day = 24 * 60 * 60 * 1000;
	expect(contentRetentionMs({})).toBe(30 * day);
	expect(contentRetentionMs({ COLLAB_RETENTION_DAYS: "7" })).toBe(7 * day);
	for (const bad of ["0", "-1", "x", "3651", "1.5", ""]) {
		expect(contentRetentionMs({ COLLAB_RETENTION_DAYS: bad })).toBe(30 * day);
	}
});

test("allowed messages and ask task requests are never held", () => {
	const allowed = insert("allow", "message");
	const task = insert("ask", "task_request");
	for (const id of [allowed, task]) {
		const item = inbox.get(SENDER, id);
		expect(item && contentNeedsApproval(item)).toBe(false);
		expect(inbox.recordContentDecision(SENDER, id, "hidden")).toBe(false);
	}
});

/** Inserts a message with the given text into a thread; returns its item id. */
function insertMessage(threadId: string, text: string, at = 1): string {
	const itemId = newId();
	store.db.transaction((tx) =>
		inbox.insert(
			tx,
			{
				senderDeviceId: SENDER,
				itemId,
				payload: { kind: "message", threadId, text } as never,
				deliveryClass: "durable",
				createdMs: at,
				policyEffect: "allow",
				policyResultCheck: false,
				needsDialog: false,
			},
			at,
		),
	);
	return itemId;
}

function sendMessage(threadId: string, text: string): string {
	const itemId = newId();
	inbox.recordSent({
		itemId,
		recipientDeviceId: SENDER,
		kind: "message",
		threadId,
		taskId: null,
		replyTo: null,
		deliveryClass: "durable",
		payload: { kind: "message", threadId, text },
		createdMs: 1,
	});
	return itemId;
}

const tombstoned = (itemId: string) =>
	!!store.db
		.prepare("SELECT 1 AS x FROM inbox_tombstones WHERE item_id = ?")
		.get(itemId);

const rowidOf = (itemId: string) =>
	Number(
		store.db
			.prepare("SELECT rowid AS r FROM inbox_items WHERE item_id = ?")
			.get(itemId)?.r,
	);

test("deleting a message leaves a tombstone: it counts as stored and is never inserted again", () => {
	const marker = `DELETE-ME-${newId()}`;
	const thread = newId();
	const id = insertMessage(thread, marker);
	const denied = insert("deny", "message");
	expect(inFile(marker)).toBe(true);
	expect(
		inbox.deleteItems([
			{ senderDeviceId: SENDER, itemId: id },
			{ senderDeviceId: SENDER, itemId: denied },
			{ senderDeviceId: SENDER, itemId: newId() },
		]),
	).toEqual({ received: 2, sent: 0 });
	expect(inbox.get(SENDER, id)).toBeUndefined();
	expect(inbox.list()).toHaveLength(0);
	expect(inbox.denied()).toHaveLength(0);
	expect(inbox.has(SENDER, id)).toBe(true);
	expect(tombstoned(id)).toBe(true);
	expect(tombstoned(denied)).toBe(true);
	expect(inFile(marker)).toBe(false);
	// A redelivery of the deleted item is a duplicate.
	const again = store.db.transaction((tx) =>
		inbox.insert(
			tx,
			{
				senderDeviceId: SENDER,
				itemId: id,
				payload: { kind: "message", threadId: thread, text: "x" } as never,
				deliveryClass: "durable",
				createdMs: 1,
				policyEffect: "allow",
				policyResultCheck: false,
				needsDialog: false,
			},
			2,
		),
	);
	expect(again).toBe(false);
	expect(inbox.get(SENDER, id)).toBeUndefined();
	// The tombstone is per sender: another sender may use the same item id.
	expect(inbox.has("BBBBBBBBBBBBBBBBBBBBBB", id)).toBe(false);
});

test("task items are never deleted", () => {
	const task = insert("allow", "task_request");
	expect(inbox.deleteItems([{ senderDeviceId: SENDER, itemId: task }])).toEqual(
		{ received: 0, sent: 0 },
	);
	expect(inbox.get(SENDER, task)).toBeDefined();
	expect(tombstoned(task)).toBe(false);
});

test("deleteItems refuses too many items at once", () => {
	const many = Array.from({ length: MAX_DELETE_ITEMS + 1 }, () => ({
		senderDeviceId: SENDER,
		itemId: newId(),
	}));
	expect(() => inbox.deleteItems(many)).toThrow(RangeError);
});

test("deleteThread deletes messages in both directions and keeps sends in progress", () => {
	const thread = newId();
	const other = newId();
	const inA = insertMessage(thread, "a");
	const inB = insertMessage(thread, "b");
	const kept = insertMessage(other, "c");
	const outDone = sendMessage(thread, "d");
	inbox.updateSent(outDone, "pushed");
	const outSending = sendMessage(thread, "e");
	expect(
		inbox.deleteThread({ peerDeviceId: SENDER, threadId: thread }),
	).toEqual({ received: 2, sent: 1 });
	expect(tombstoned(inA)).toBe(true);
	expect(tombstoned(inB)).toBe(true);
	expect(inbox.get(SENDER, kept)).toBeDefined();
	expect(inbox.getSent(outDone)).toBeUndefined();
	expect(inbox.getSent(outSending)).toBeDefined();
	expect(
		inbox
			.thread({ peerDeviceId: SENDER, threadId: thread })
			.map((e) => e.itemId),
	).toEqual([outSending]);
	expect(inbox.threads().map((t) => t.threadId)).toEqual(
		expect.arrayContaining([other, thread]),
	);
});

test("a deleted newest row never has its rowid reused", () => {
	const thread = newId();
	insertMessage(thread, "a");
	const last = insertMessage(thread, "b");
	const before = rowidOf(last);
	inbox.deleteItems([{ senderDeviceId: SENDER, itemId: last }]);
	const next = insertMessage(thread, "c");
	expect(rowidOf(next)).toBeGreaterThan(before);
});

test("deleting a message closes its dispatch record", () => {
	const thread = newId();
	const id = insertMessage(thread, "a");
	store.db.transaction((tx) =>
		tx
			.prepare(
				`INSERT INTO dispatch_items (item_id, thread_id, kind, sender_device_id, needs_dialog, created_at, state, assigned_instance, assigned_at)
				 VALUES (?, ?, 'message', ?, 0, 1, 'assigned', 'i1', 1)`,
			)
			.run(id, thread, SENDER),
	);
	inbox.deleteThread({ peerDeviceId: SENDER, threadId: thread });
	const row = store.db
		.prepare("SELECT state, done_at FROM dispatch_items WHERE item_id = ?")
		.get(id);
	expect(row?.state).toBe("done");
	expect(row?.done_at).not.toBeNull();
});

test("a delete also drops expired tombstones", () => {
	let t = 1000;
	const timed = createInbox(store, { now: () => t });
	const thread = newId();
	const old = insertMessage(thread, "old");
	timed.deleteItems([{ senderDeviceId: SENDER, itemId: old }]);
	t = 1000 + TOMBSTONE_RETENTION_MS + 1;
	timed.deleteItems([]);
	expect(timed.has(SENDER, old)).toBe(false);
});

test("pruneTombstones drops only tombstones older than the cutoff", () => {
	let t = 1000;
	const timed = createInbox(store, { now: () => t });
	const thread = newId();
	const old = insertMessage(thread, "old");
	const recent = insertMessage(thread, "recent");
	timed.deleteItems([{ senderDeviceId: SENDER, itemId: old }]);
	t = 5000;
	timed.deleteItems([{ senderDeviceId: SENDER, itemId: recent }]);
	expect(timed.pruneTombstones(Number.NaN)).toBe(0);
	expect(timed.pruneTombstones(2000)).toBe(1);
	expect(timed.has(SENDER, old)).toBe(false);
	expect(timed.has(SENDER, recent)).toBe(true);
});

const OTHER = "BBBBBBBBBBBBBBBBBBBBBB";

function sent(to: string, kind: "message" | "signal" = "message") {
	const itemId = newId();
	const threadId = newId();
	inbox.recordSent({
		itemId,
		recipientDeviceId: to,
		kind,
		threadId,
		taskId: null,
		replyTo: null,
		deliveryClass: "durable",
		payload:
			kind === "message"
				? { kind, threadId, text: "hi" }
				: { kind, threadId, data: { type: "myapp.seen" } },
		createdMs: 1,
	});
	return itemId;
}

const apply = (peer: string, state: "delivered" | "read", ids: string[]) =>
	store.db.transaction((tx) => inbox.applyReceipt(tx, peer, state, ids, 5));

test("receipts move only own messages to that device forward", () => {
	const a = sent(SENDER);
	const b = sent(SENDER);
	const toOther = sent(OTHER);
	const signal = sent(SENDER, "signal");
	expect(inbox.getSent(a)?.receiptState).toBeNull();
	expect(apply(SENDER, "delivered", [a, toOther, signal, newId()])).toEqual([
		a,
	]);
	expect(inbox.getSent(a)).toMatchObject({
		receiptState: "delivered",
		receiptAt: 5,
	});
	expect(inbox.getSent(toOther)?.receiptState).toBeNull();
	expect(inbox.getSent(signal)?.receiptState).toBeNull();
	// read skips delivered; states never go back.
	expect(apply(SENDER, "read", [a, b])).toEqual([a, b]);
	expect(apply(SENDER, "delivered", [a, b])).toEqual([]);
	expect(apply(SENDER, "read", [a])).toEqual([]);
	expect(inbox.getSent(b)?.receiptState).toBe("read");
	// The other device cannot report on messages sent to SENDER.
	expect(apply(OTHER, "read", [toOther])).toEqual([toOther]);
});

function receive(
	sender: string,
	kind: "message" | "signal",
	effect: PolicyEffectRecord = "allow",
) {
	const itemId = newId();
	const threadId = newId();
	store.db.transaction((tx) =>
		inbox.insert(
			tx,
			{
				senderDeviceId: sender,
				itemId,
				payload: (kind === "message"
					? { kind, threadId, text: "x" }
					: { kind, threadId, data: { type: "myapp.seen" } }) as never,
				deliveryClass: "durable",
				createdMs: 1,
				policyEffect: effect,
				policyResultCheck: false,
				needsDialog: false,
			},
			1,
		),
	);
	return itemId;
}

test("claimReceipts: delivered, then read; once per state; skipped peers; release", () => {
	const m1 = receive(SENDER, "message");
	const m2 = receive(SENDER, "message");
	const m3 = receive(OTHER, "message");
	receive(SENDER, "signal");
	receive(SENDER, "message", "deny");
	const all = () => true;
	const first = inbox.claimReceipts(all);
	expect(first.map((b) => [b.peerDeviceId, b.state, b.itemIds.sort()])).toEqual(
		expect.arrayContaining([
			[SENDER, "delivered", [m1, m2].sort()],
			[OTHER, "delivered", [m3]],
		]),
	);
	expect(first).toHaveLength(2);
	// Claimed: not claimed again by another process.
	expect(inbox.claimReceipts(all)).toEqual([]);
	for (const b of first) inbox.completeReceipts(b);
	expect(inbox.claimReceipts(all)).toEqual([]);

	inbox.markRead([{ senderDeviceId: SENDER, itemId: m1 }]);
	const read = inbox.claimReceipts(all);
	expect(read).toEqual([
		{
			peerDeviceId: SENDER,
			state: "read",
			itemIds: [m1],
			claimedAt: expect.any(Number),
		},
	]);
	// A failed send gives the claim back.
	inbox.releaseReceipts(read[0] as never);
	const again = inbox.claimReceipts(all);
	expect(again.map((b) => b.itemIds)).toEqual([[m1]]);
	inbox.completeReceipts(again[0] as never);

	// A peer without receipts: marked done, nothing to send, also after a read.
	inbox.markRead([{ senderDeviceId: OTHER, itemId: m3 }]);
	const m4 = receive(OTHER, "message");
	expect(inbox.claimReceipts((p) => p !== OTHER)).toEqual([]);
	inbox.markRead([{ senderDeviceId: OTHER, itemId: m4 }]);
	expect(inbox.claimReceipts((p) => p !== OTHER)).toEqual([]);
	expect(inbox.claimReceipts(all)).toEqual([]);
});

test("claimReceipts: a message read before its first receipt gets only read; batches of 64", () => {
	const ids = Array.from({ length: 70 }, () => receive(SENDER, "message"));
	inbox.markRead(ids.map((itemId) => ({ senderDeviceId: SENDER, itemId })));
	const batches = inbox.claimReceipts(() => true);
	expect(batches.map((b) => [b.state, b.itemIds.length])).toEqual([
		["read", 64],
		["read", 6],
	]);
});

test("onRead fires when items were marked read; signals are not unread", () => {
	let reads = 0;
	const watched = createInbox(store, { onRead: () => reads++ });
	const m = receive(SENDER, "message");
	const s = receive(SENDER, "signal");
	expect(watched.unreadCount()).toBe(1);
	expect(watched.list({ unread: true }).map((i) => i.itemId)).toEqual([m]);
	expect(watched.list({ kind: "signal" }).map((i) => i.itemId)).toEqual([s]);
	watched.markRead([{ senderDeviceId: SENDER, itemId: m }]);
	expect(reads).toBe(1);
	watched.markRead([{ senderDeviceId: SENDER, itemId: m }]);
	expect(reads).toBe(1);
	expect(watched.unreadCount()).toBe(0);
	expect(watched.threads()[0]?.unread ?? 0).toBe(0);
});

test("a legacy delivered status reads as pushed", () => {
	const id = sent(SENDER);
	store.db
		.prepare("UPDATE sent_items SET status = 'delivered' WHERE item_id = ?")
		.run(id);
	expect(inbox.getSent(id)?.status).toBe("pushed");
});

test("a claim not completed nor released is due again after its lease", () => {
	let t = 1_000_000;
	const timed = createInbox(store, { now: () => t });
	const m = receive(SENDER, "message");
	const claimed = timed.claimReceipts(() => true);
	expect(claimed.map((b) => b.itemIds)).toEqual([[m]]);
	// Another process: nothing while the lease runs.
	expect(timed.claimReceipts(() => true)).toEqual([]);
	t += RECEIPT_CLAIM_LEASE_MS;
	const retried = timed.claimReceipts(() => true);
	expect(retried.map((b) => [b.state, b.itemIds])).toEqual([
		["delivered", [m]],
	]);
	// The old claim completing late does not clear the new lease.
	timed.completeReceipts(claimed[0] as never);
	timed.markRead([{ senderDeviceId: SENDER, itemId: m }]);
	expect(timed.claimReceipts(() => true)).toEqual([]);
	timed.completeReceipts(retried[0] as never);
	expect(timed.claimReceipts(() => true).map((b) => b.state)).toEqual(["read"]);
});

test("a message stored while receipts were off never gets delivered", () => {
	const itemId = newId();
	const threadId = newId();
	store.db.transaction((tx) =>
		inbox.insert(
			tx,
			{
				senderDeviceId: SENDER,
				itemId,
				payload: { kind: "message", threadId, text: "x" },
				deliveryClass: "durable",
				createdMs: 1,
				policyEffect: "allow",
				policyResultCheck: false,
				needsDialog: false,
				receiptsOff: true,
			},
			1,
		),
	);
	expect(inbox.claimReceipts(() => true)).toEqual([]);
	inbox.markRead([{ senderDeviceId: SENDER, itemId }]);
	expect(inbox.claimReceipts(() => true).map((b) => b.state)).toEqual(["read"]);
});

test("erasing a signal keeps its data type; signals can be deleted", () => {
	expect(
		erasedPayload({
			kind: "signal",
			threadId: "t",
			data: { type: "myapp.seen", body: '{"secret":1}' },
		}),
	).toEqual({ kind: "signal", threadId: "t", data: { type: "myapp.seen" } });
	expect(
		erasedPayload({
			kind: "message",
			threadId: "t",
			text: "x",
			data: { type: "a.b", body: "1" },
		}),
	).toEqual({ kind: "message", threadId: "t", text: "" });
	const s = receive(SENDER, "signal");
	expect(inbox.deleteItems([{ senderDeviceId: SENDER, itemId: s }])).toEqual({
		received: 1,
		sent: 0,
	});
	expect(inbox.has(SENDER, s)).toBe(true);
	expect(inbox.list({ kind: "signal" })).toHaveLength(0);
});
