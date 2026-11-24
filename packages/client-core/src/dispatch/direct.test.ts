import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	ALLOW,
	ASK,
	type Harness,
	harness,
	ids,
	item,
} from "./fixtures/harness.ts";
import {
	DEFAULT_IGNORE_TIMEOUT_MS,
	EVENT_RETENTION_MS,
	ITEM_RETENTION_MS,
} from "./settings.ts";
import { DispatchError } from "./types.ts";

let h: Harness;
beforeEach(async () => {
	h = await harness();
});
afterEach(() => h.close());

const code = (fn: () => unknown) => {
	try {
		fn();
	} catch (e) {
		if (e instanceof DispatchError) return e.code;
		throw e;
	}
	return "no error";
};

describe("direct mode", () => {
	test("only one consumer at a time; a stale one is replaced", () => {
		const d = h.direct();
		const [a, b] = ids(2) as [string, string];
		d.register({ instanceId: a, harness: "jarvis" });
		expect(code(() => d.register({ instanceId: b }))).toBe(
			"consumer_already_registered",
		);
		// Re-registering the same consumer is fine.
		expect(d.register({ instanceId: a }).instanceId).toBe(a);
		h.clock.t += 31_000;
		expect(d.register({ instanceId: b }).instanceId).toBe(b);
		expect(d.listInstances().map((i) => i.instanceId)).toEqual([b]);
	});

	test("every item goes to the consumer as it arrives, no rules", () => {
		const d = h.direct();
		const [a] = ids(1) as [string];
		d.register({ instanceId: a, canPrompt: true });
		const it = item({ hints: { repoRemote: "https://x.io/y" } });
		expect(d.receive(it, ASK).item).toMatchObject({
			state: "assigned",
			assignedInstanceId: a,
			assignedByRule: "direct",
			needsDialog: true,
		});
		// No reassignment however long it waits.
		h.clock.t += DEFAULT_IGNORE_TIMEOUT_MS * 10;
		d.tick();
		expect(d.getItem(it)?.assignedInstanceId).toBe(a);
		expect(d.pendingFor(a)).toHaveLength(1);
	});

	test("a headless consumer gets messages, and tasks only when it opted in", () => {
		const d = h.direct();
		const [a, b] = ids(2) as [string, string];
		d.register({ instanceId: a, canPrompt: false });
		expect(d.receive(item(), ALLOW).item.assignedInstanceId).toBe(a);
		const task = item({ kind: "task" });
		expect(d.receive(task, ALLOW).item).toMatchObject({
			state: "unassigned",
			assignedByRule: "direct",
		});
		const dialog = item();
		expect(d.receive(dialog, ASK).item.state).toBe("unassigned");
		d.unregister(a);
		d.register({
			instanceId: b,
			canPrompt: false,
			acceptsUnattendedTasks: true,
		});
		expect(d.getItem(task)?.assignedInstanceId).toBe(b);
		// Approval still needs a consumer that can prompt.
		expect(d.getItem(dialog)?.state).toBe("unassigned");
		expect(code(() => d.markClaimed(dialog, b))).toBe("instance_cannot_prompt");
	});

	test("items waiting without a consumer go to the next one", () => {
		const unassigned: string[] = [];
		const d = h.direct({
			onUnassigned: (e) => unassigned.push(e.itemId ?? ""),
		});
		const it = item();
		expect(d.receive(it, ALLOW).item.state).toBe("unassigned");
		expect(unassigned).toEqual([it.itemId]);
		const [a, b] = ids(2) as [string, string];
		d.register({ instanceId: a });
		expect(d.getItem(it)?.assignedInstanceId).toBe(a);
		d.unregister(a);
		d.register({ instanceId: b });
		expect(d.getItem(it)?.assignedInstanceId).toBe(b);
	});

	test("claimed items stay with their claimer; a released claim is announced", () => {
		const d = h.direct();
		const [a, b] = ids(2) as [string, string];
		d.register({ instanceId: a, canPrompt: true });
		const it = item({ kind: "task" });
		d.receive(it, ALLOW);
		d.markClaimed(it, a);
		expect(d.releaseClaim(it)).toMatchObject({
			state: "assigned",
			assignedInstanceId: a,
		});
		expect(h.events.at(-1)).toMatchObject({
			type: "assigned",
			reason: "claim_released",
			instanceId: a,
		});
		d.markClaimed(it, a);
		d.unregister(a);
		d.register({ instanceId: b, canPrompt: true });
		expect(d.getItem(it)).toMatchObject({
			state: "claimed",
			assignedInstanceId: a,
		});
		expect(d.releaseClaim(it).assignedInstanceId).toBe(b);
	});

	test("tick prunes old events and done items", () => {
		const d = h.direct();
		const [a] = ids(1) as [string];
		d.register({ instanceId: a });
		const it = item();
		d.receive(it, ALLOW);
		d.markDone(it);
		const count = (table: string) =>
			Number(h.store.db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n);
		expect(count("dispatch_events")).toBeGreaterThan(0);
		h.clock.t += EVENT_RETENTION_MS + 1;
		d.tick();
		expect(count("dispatch_events")).toBe(0);
		expect(d.getItem(it)?.state).toBe("done");
		h.clock.t += ITEM_RETENTION_MS;
		d.tick();
		expect(d.getItem(it)).toBeUndefined();
		expect(count("dispatch_thread_history")).toBe(0);
	});

	test("harness session lookup", () => {
		const d = h.direct();
		const [a] = ids(1) as [string];
		d.register({ instanceId: a, harnessSessionId: "session-1" });
		expect(d.findInstanceByHarnessSession("session-1")?.instanceId).toBe(a);
		expect(d.findInstanceByHarnessSession("other")).toBeUndefined();
	});
});
