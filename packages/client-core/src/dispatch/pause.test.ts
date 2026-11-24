import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	ALLOW,
	ASK,
	type Harness,
	harness,
	ids,
	item,
	ref,
} from "./fixtures/harness.ts";
import { DEVICE_PAUSE_KEY, PAUSED_RULE, readDevicePause } from "./pause.ts";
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

describe("session pause (routed)", () => {
	test("a paused instance takes nothing new; items go to another one, else wait; resume places them", () => {
		const d = h.routed();
		const [a, b] = ids(2) as [string, string];
		d.register({
			instanceId: a,
			canPrompt: true,
			workspace: { folders: ["/p/a"] },
		});
		d.register({
			instanceId: b,
			canPrompt: true,
			workspace: { folders: ["/p/b"] },
		});
		const paused = d.setInstancePaused(a, true);
		expect(paused.pausedAt).toBe(h.clock.t);
		expect(d.pauseOf(a)).toEqual({ device: null, session: h.clock.t });
		// Hinted at a's project, still goes to b.
		const first = d.receive(item({ hints: { projectName: "a" } }), ALLOW);
		expect(first.item.assignedInstanceId).toBe(b);
		d.setInstancePaused(b, true);
		const second = d.receive(item(), ASK);
		expect(second.item.state).toBe("unassigned");
		// Resuming a places the waiting item there.
		h.clock.t += 1000;
		d.setInstancePaused(a, false);
		expect(d.getItem(second.item)?.assignedInstanceId).toBe(a);
		expect(d.pauseOf(a).session).toBeNull();
		const resumed = h.events.find(
			(e) => e.reason === "resumed" && e.itemId === second.item.itemId,
		);
		expect(resumed?.instanceId).toBe(a);
	});

	test("pausing moves the session's unread items away; what it engaged with stays", () => {
		const d = h.routed();
		const [a, b] = ids(2) as [string, string];
		d.register({ instanceId: a, canPrompt: true });
		const unread = d.receive(item(), ALLOW).item;
		const read = d.receive(item(), ALLOW).item;
		d.acknowledge(read, a);
		d.register({ instanceId: b, canPrompt: true });
		d.setInstancePaused(a, true);
		expect(d.getItem(unread)?.assignedInstanceId).toBe(b);
		expect(d.getItem(unread)?.explanation).toContain("is paused");
		expect(d.getItem(read)?.assignedInstanceId).toBe(a);
		expect(d.pendingFor(a, { includeAcknowledged: false })).toEqual([]);
		expect(h.events.some((e) => e.reason === "paused")).toBe(true);
	});

	test("a thread pinned to a paused session waits for it", () => {
		const d = h.routed();
		const [a, b] = ids(2) as [string, string];
		d.register({ instanceId: a, canPrompt: true });
		d.register({ instanceId: b, canPrompt: true });
		const it = item();
		d.moveThreads([ref(it)], { instanceId: a });
		d.setInstancePaused(a, true);
		const r = d.receive(it, ALLOW).item;
		expect(r.state).toBe("unassigned");
		expect(r.explanation).toContain("which is paused");
		d.setInstancePaused(a, false);
		expect(d.getItem(r)?.assignedInstanceId).toBe(a);
	});

	test("idempotent, keeps the first time; re-registration keeps the pause", () => {
		const d = h.routed();
		const [a] = ids(1) as [string];
		d.register({ instanceId: a, canPrompt: true });
		const t0 = h.clock.t;
		d.setInstancePaused(a, true);
		h.clock.t += 5000;
		expect(d.setInstancePaused(a, true).pausedAt).toBe(t0);
		expect(d.register({ instanceId: a, canPrompt: false }).pausedAt).toBe(t0);
		expect(code(() => d.setInstancePaused(ids(1)[0] ?? "", true))).toBe(
			"unknown_instance",
		);
		expect(code(() => d.setInstancePaused("nope", true))).toBe(
			"invalid_profile",
		);
	});

	test("a newer process of the same harness session takes the pause over", () => {
		const d = h.routed();
		const [a, b] = ids(2) as [string, string];
		d.register({ instanceId: a, canPrompt: true, harnessSessionId: "s-1" });
		d.setInstancePaused(a, true);
		const newer = d.register({
			instanceId: b,
			canPrompt: true,
			harnessSessionId: "s-1",
		});
		expect(newer.pausedAt).not.toBeNull();
		expect(d.receive(item(), ALLOW).item.state).toBe("unassigned");
	});
});

describe("device pause", () => {
	test("routed: nothing is assigned while paused, items are kept; resume places them", () => {
		const d = h.routed();
		const [a] = ids(1) as [string];
		d.register({ instanceId: a, canPrompt: true });
		const already = d.receive(item(), ALLOW).item;
		const t0 = h.clock.t;
		expect(d.setDevicePaused(true)).toBe(t0);
		h.clock.t += 1000;
		expect(d.setDevicePaused(true)).toBe(t0);
		expect(d.devicePausedAt()).toBe(t0);
		expect(d.pauseOf(a)).toEqual({ device: t0, session: null });
		const waiting = d.receive(item(), ASK).item;
		expect(waiting).toMatchObject({
			state: "unassigned",
			assignedByRule: PAUSED_RULE,
		});
		// A new session takes nothing either; tick leaves it waiting.
		const [b] = ids(1) as [string];
		d.register({ instanceId: b, canPrompt: true });
		d.tick();
		expect(d.getItem(waiting)?.state).toBe("unassigned");
		// Already assigned items stay (the connectors report nothing meanwhile).
		expect(d.getItem(already)?.assignedInstanceId).toBe(a);
		expect(d.setDevicePaused(false)).toBeNull();
		expect(d.getItem(waiting)?.state).toBe("assigned");
		expect(d.devicePausedAt()).toBeNull();
	});

	test("persists in the store for other processes and restarts", async () => {
		const d = h.routed();
		d.setDevicePaused(true);
		const other = await h.otherProcess();
		expect(other.d.devicePausedAt()).not.toBeNull();
		expect(readDevicePause(h.store.db)).not.toBeNull();
		// A damaged value counts as paused (fail closed, visible as paused).
		h.store.db.transaction((tx) =>
			tx
				.prepare("UPDATE dispatch_settings SET value = 'x' WHERE key = ?")
				.run(DEVICE_PAUSE_KEY),
		);
		expect(d.devicePausedAt()).toBe(1);
	});

	test("direct mode: a newer process of the paused harness session stays paused", () => {
		const d = h.direct();
		const [a, b] = ids(2) as [string, string];
		d.register({ instanceId: a, canPrompt: true, harnessSessionId: "s-1" });
		d.setInstancePaused(a, true);
		h.clock.t += 60_000;
		const newer = d.register({
			instanceId: b,
			canPrompt: true,
			harnessSessionId: "s-1",
		});
		expect(newer.pausedAt).not.toBeNull();
		expect(d.receive(item(), ALLOW).item.state).toBe("unassigned");
	});

	test("direct mode honours both pauses", () => {
		const d = h.direct();
		const [a] = ids(1) as [string];
		d.register({ instanceId: a, canPrompt: true });
		const before = d.receive(item(), ALLOW).item;
		d.setInstancePaused(a, true);
		expect(d.getItem(before)?.state).toBe("unassigned");
		expect(d.receive(item(), ALLOW).item.state).toBe("unassigned");
		d.setInstancePaused(a, false);
		expect(d.getItem(before)?.assignedInstanceId).toBe(a);
		d.setDevicePaused(true);
		const during = d.receive(item(), ALLOW).item;
		expect(during.state).toBe("unassigned");
		d.setDevicePaused(false);
		expect(d.getItem(during)?.assignedInstanceId).toBe(a);
	});
});
