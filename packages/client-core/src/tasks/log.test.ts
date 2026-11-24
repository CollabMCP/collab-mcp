import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore, type Store } from "../store/store.ts";
import { createTaskLog, outcomeSummary, type TaskKey } from "./log.ts";

let dir: string;
let store: Store;

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "collab-tasklog-"));
	store = await openStore({ dataDir: join(dir, "data") });
});
afterEach(() => {
	store.close();
	rmSync(dir, { recursive: true, force: true });
});

const key: TaskKey = {
	direction: "out",
	peerDeviceId: "peer",
	taskId: "0190f5a0-0000-7000-8000-000000000001",
};

describe("task log", () => {
	test("creates once, records states and never moves a final task back", () => {
		let t = 1000;
		const log = createTaskLog(store.db, { now: () => t });
		const a = log.ensure({ ...key, title: "x", deliveryClass: "durable" });
		expect(a).toMatchObject({ status: "pending", state: null, finalAt: null });
		log.ensure({ ...key, title: "other", deliveryClass: "live_only" });
		expect(log.get(key)?.untrusted.title).toBe("x");

		expect(log.applyState(key, { status: "running" })).toBe(true);
		expect(log.applyState(key, { status: "running" })).toBe(false);
		t = 2000;
		expect(log.applyState(key, { status: "cancelled", wasRunning: true })).toBe(
			true,
		);
		expect(log.get(key)).toMatchObject({ status: "cancelled", finalAt: 2000 });
		// Stale active answer: ignored. Late outcome on the final state: recorded.
		expect(log.applyState(key, { status: "running" })).toBe(false);
		t = 3000;
		expect(
			log.applyState(key, {
				status: "cancelled",
				wasRunning: true,
				outcome: "completed",
			}),
		).toBe(true);
		expect(log.get(key)).toMatchObject({ finalAt: 2000, updatedAt: 3000 });
		expect(log.list({ active: true })).toHaveLength(0);
		expect(log.list({ direction: "out" })).toHaveLength(1);
	});

	test("an inbox item is applied once per peer", () => {
		const log = createTaskLog(store.db);
		log.ensure({ ...key, title: "x", deliveryClass: "durable" });
		expect(
			log.addEvent(key, "progress", { detail: "a", itemId: "item-1" }),
		).toBe(true);
		expect(
			log.addEvent(key, "progress", { detail: "a", itemId: "item-1" }),
		).toBe(false);
		expect(log.hasItem("peer", "item-1")).toBe(true);
		expect(log.addEvent(key, "status", { detail: "{}" })).toBe(true);
		expect(log.addEvent(key, "status", { detail: "{}" })).toBe(true);
		const events = log.events(key);
		expect(events.map((e) => e.type)).toEqual(["progress", "status", "status"]);
		expect(log.lastSeq(key)).toBe(events[2]?.seq ?? -1);
	});

	test("outcome summaries", () => {
		const log = createTaskLog(store.db);
		log.ensure({ ...key, title: "x", deliveryClass: "durable" });
		const row = log.update(key, {
			outcome: {
				kind: "task_result",
				taskId: key.taskId,
				status: "failed",
				output: "boom\n  at line 3",
				errorCode: "build_failed",
			},
		});
		expect(row && outcomeSummary(row)).toBe(
			"failed (build_failed): boom at line 3",
		);
		const declined = log.update(key, {
			outcome: { kind: "task_declined", taskId: key.taskId },
		});
		expect(declined && outcomeSummary(declined)).toBe("declined");
		// A stored outcome that does not parse is dropped, not trusted.
		store.db.exec('UPDATE task_log SET outcome = \'{"kind":"x"}\'');
		expect(log.get(key)?.untrusted.outcome).toBeNull();
		// Cancelled by the server: the reason is named.
		const cancelled = log.update(key, {
			outcome: null,
			state: {
				status: "cancelled",
				wasRunning: true,
				reason: "contact_removed",
			},
		});
		expect(cancelled && outcomeSummary(cancelled)).toBe(
			"cancelled while running (one of the two devices removed the other as a contact)",
		);
		const deleted = log.update(key, {
			state: {
				status: "cancelled",
				wasRunning: false,
				reason: "account_deleted",
			},
		});
		expect(deleted && outcomeSummary(deleted)).toBe(
			"cancelled (the account of one of the two devices was deleted)",
		);
	});

	test("a constraint violation is not taken for an applied item", () => {
		const log = createTaskLog(store.db);
		log.ensure({ ...key, title: "x", deliveryClass: "durable" });
		expect(() =>
			log.addEvent(key, "x".repeat(40) as "progress", { itemId: "item-9" }),
		).toThrow();
		expect(log.hasItem("peer", "item-9")).toBe(false);
	});

	test("answers are found by the question they name", () => {
		const log = createTaskLog(store.db);
		const inKey: TaskKey = { ...key, direction: "in" };
		log.ensure({ ...inKey, title: "x", deliveryClass: "durable" });
		log.addEvent(inKey, "input_answer", {
			detail: "old",
			itemId: "a1",
			replyTo: "q1",
		});
		log.addEvent(inKey, "input_answer", {
			detail: "new",
			itemId: "a2",
			replyTo: "q2",
		});
		expect(log.answerTo(inKey, "q2")?.untrusted.detail).toBe("new");
		expect(log.answerTo(inKey, "q3")).toBeUndefined();
	});

	test("prune drops decrypted content of old final tasks and keeps metadata", () => {
		let t = 1000;
		const log = createTaskLog(store.db, { now: () => t });
		const active: TaskKey = { ...key, taskId: `${key.taskId.slice(0, -1)}2` };
		for (const k of [key, active]) {
			log.ensure({ ...k, title: "x", deliveryClass: "durable" });
			log.update(k, {
				outcome: {
					kind: "task_result",
					taskId: k.taskId,
					status: "completed",
					output: "secret",
				},
			});
			log.addEvent(k, "progress", { detail: "note", itemId: `p-${k.taskId}` });
		}
		log.applyState(key, { status: "completed" });
		t = 5000;
		expect(log.prune(2000)).toBe(1);
		const row = log.get(key);
		expect(row).toMatchObject({ status: "completed", finalAt: 1000 });
		expect(row?.untrusted.outcome).toBeNull();
		expect(row?.untrusted.title).toBe("");
		expect(log.get(active)?.untrusted.title).toBe("x");
		expect(
			log.events(key).find((e) => e.type === "progress")?.untrusted.detail,
		).toBeNull();
		// Status events keep their (metadata) detail; active tasks are untouched.
		expect(
			log.events(key).find((e) => e.type === "status")?.untrusted.detail,
		).not.toBeNull();
		expect(log.get(active)?.untrusted.outcome).not.toBeNull();
	});
});
