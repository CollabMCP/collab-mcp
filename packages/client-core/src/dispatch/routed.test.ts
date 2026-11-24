import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	ALLOW,
	ASK,
	BEAT,
	type Harness,
	harness,
	ids,
	item,
	ref,
	SENDER,
} from "./fixtures/harness.ts";
import {
	GONE_GRACE_MS,
	HISTORY_RETENTION_MS,
	ITEM_RETENTION_MS,
	writeDispatchSettings,
} from "./settings.ts";
import { DispatchError, type DispatchEvent } from "./types.ts";
import { MAX_FILE_CHECKS_PER_ITEM } from "./workspace.ts";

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

const OTHER_SENDER = "BBBBBBBBBBBBBBBBBBBBBA";

describe("registry", () => {
	test("friendly names: folder name, -2 on clash, renamable", () => {
		const d = h.routed();
		const [a, b, c] = ids(3) as [string, string, string];
		const ws = { folders: ["/p/backend"] };
		expect(d.register({ instanceId: a, workspace: ws }).displayName).toBe(
			"backend",
		);
		expect(d.register({ instanceId: b, workspace: ws }).displayName).toBe(
			"backend-2",
		);
		expect(d.register({ instanceId: c }).displayName).toBe("instance");
		// Re-registering keeps the name.
		expect(d.register({ instanceId: b, workspace: ws }).displayName).toBe(
			"backend-2",
		);
		expect(d.renameInstance(b, "infra").displayName).toBe("infra");
		expect(code(() => d.renameInstance(c, "INFRA"))).toBe("name_taken");
		expect(code(() => d.renameInstance(c, "bad\nname"))).toBe("invalid_name");
		// A freed name can be reused.
		d.unregister(a);
		expect(d.renameInstance(c, "backend").displayName).toBe("backend");
	});

	test("a suffixed name stays within the length limit", () => {
		const d = h.routed();
		const [a, b] = ids(2) as [string, string];
		const long = "x".repeat(64);
		d.register({ instanceId: a, displayName: long });
		const second = d.register({ instanceId: b, displayName: long });
		expect(second.displayName).toBe(`${"x".repeat(62)}-2`);
	});

	test("rejects invalid profiles", () => {
		const d = h.routed();
		const [a] = ids(1) as [string];
		expect(code(() => d.register({ instanceId: "nope" }))).toBe(
			"invalid_profile",
		);
		expect(
			code(() =>
				d.register({ instanceId: a, workspace: { folders: ["relative"] } }),
			),
		).toBe("invalid_profile");
		expect(
			code(() => d.register({ instanceId: a, harnessSessionId: "a\nb" })),
		).toBe("invalid_profile");
	});

	test("harness session ids find the instance and move to the newest registration", () => {
		const d = h.routed();
		const [a, b] = ids(2) as [string, string];
		d.register({ instanceId: a, harnessSessionId: "cc-session-1" });
		expect(d.findInstanceByHarnessSession("cc-session-1")).toMatchObject({
			instanceId: a,
			harnessSessionId: "cc-session-1",
		});
		d.register({ instanceId: b, harnessSessionId: "cc-session-1" });
		expect(d.findInstanceByHarnessSession("cc-session-1")?.instanceId).toBe(b);
		expect(
			d.listInstances().find((i) => i.instanceId === a)?.harnessSessionId,
		).toBeNull();
	});

	test("the harness pid finds the newest instance of that process", () => {
		const d = h.routed();
		const [a, b] = ids(2) as [string, string];
		expect(d.findInstanceByHarnessPid(4242)).toBeUndefined();
		d.register({ instanceId: a, harnessPid: 4242 });
		expect(d.findInstanceByHarnessPid(4242)?.instanceId).toBe(a);
		h.advance(1000, () => {});
		d.register({ instanceId: b, harnessPid: 4242 });
		expect(d.findInstanceByHarnessPid(4242)?.instanceId).toBe(b);
		expect(d.findInstanceByHarnessPid(4243)).toBeUndefined();
		expect(d.findInstanceByHarnessPid(-1)).toBeUndefined();
		expect(code(() => d.register({ instanceId: a, harnessPid: 1.5 }))).toBe(
			"invalid_profile",
		);
		expect(code(() => d.register({ instanceId: a, harnessPid: 0 }))).toBe(
			"invalid_profile",
		);
		d.register({ instanceId: a, harnessPid: 99 });
		expect(d.findInstanceByHarnessPid(4242)?.instanceId).toBe(b);
		expect(d.findInstanceByHarnessPid(99)?.harnessPid).toBe(99);
	});

	test("a harness session id can be rebound to another instance", () => {
		const d = h.routed();
		const [a, b] = ids(2) as [string, string];
		d.register({ instanceId: a, harnessSessionId: "s-1" });
		d.register({ instanceId: b, harnessSessionId: "s-2" });
		// After /clear the hooks see "s-3": rebinding moves it to a.
		expect(d.rebindHarnessSession(a, "s-3")?.harnessSessionId).toBe("s-3");
		expect(d.findInstanceByHarnessSession("s-3")?.instanceId).toBe(a);
		expect(d.findInstanceByHarnessSession("s-1")).toBeUndefined();
		// Unique per device: rebinding b's id takes it from b.
		d.rebindHarnessSession(a, "s-2");
		expect(d.findInstanceByHarnessSession("s-2")?.instanceId).toBe(a);
		expect(
			d.listInstances().find((i) => i.instanceId === b)?.harnessSessionId,
		).toBeNull();
		expect(d.rebindHarnessSession(ids(1)[0] as string, "s-9")).toBeUndefined();
		expect(code(() => d.rebindHarnessSession(a, "a\nb"))).toBe(
			"invalid_profile",
		);
	});

	test("an instance that stops heartbeating stops responding, then re-registers", () => {
		const d = h.routed();
		const p2 = h.routed();
		const [a, b] = ids(2) as [string, string];
		d.register({ instanceId: a });
		p2.register({ instanceId: b });
		// Only b's process keeps running (heartbeat and tick).
		h.advance(30_000, () => {
			p2.heartbeat(b);
			p2.tick();
		});
		expect(p2.listInstances().map((i) => i.instanceId)).toEqual([a, b]);
		h.advance(BEAT, () => p2.tick());
		expect(p2.listInstances().map((i) => i.instanceId)).toEqual([b]);
		expect(d.heartbeat(a)).toBe(false);
		expect(d.register({ instanceId: a }).goneAt).toBeNull();
		expect(p2.listInstances()).toHaveLength(2);
	});

	test("mode changes make older processes refuse to act", () => {
		const d = h.routed();
		const [a] = ids(1) as [string];
		d.register({ instanceId: a });
		writeDispatchSettings(h.store.db, { mode: "direct" });
		expect(code(() => d.receive(item(), ALLOW))).toBe("dispatch_mode_changed");
		expect(code(() => d.heartbeat(a))).toBe("dispatch_mode_changed");
		expect(code(() => d.tick())).toBe("dispatch_mode_changed");
		try {
			d.tick();
		} catch (e) {
			expect((e as Error).message).toBe(
				"dispatch_mode_changed: restart session",
			);
		}
	});
});

describe("suspend and restart", () => {
	// Regression for review WP5.1 finding 1 (probe A).
	test("a laptop sleep keeps sessions, renames, pins and acknowledged items", async () => {
		const unassigned: DispatchEvent[] = [];
		const pa = h.routed({ onUnassigned: (e) => unassigned.push(e) });
		const pb = await h.otherProcess({
			onUnassigned: (e) => unassigned.push(e),
		});
		const [a, b] = ids(2) as [string, string];
		pa.register({ instanceId: a, workspace: { folders: ["/p/backend"] } });
		pb.d.register({ instanceId: b, workspace: { folders: ["/p/web"] } });
		pa.renameInstance(a, "infra");
		const it = item();
		pa.receive(it, ALLOW);
		pa.moveThreads([ref(it)], { friendlyName: "infra" });
		pa.acknowledge(it, a);
		const waiting = item();
		const holder = pa.receive(waiting, ALLOW).item.assignedInstanceId;
		const before = h.events.length;

		h.clock.t += 60_000; // sleep
		pb.d.tick(); // the other process writes first after the wake
		h.advance(BEAT, () => pb.d.tick());
		expect(pa.heartbeat(a)).toBe(true);
		h.advance(3 * BEAT, () => {
			pa.heartbeat(a);
			pb.d.heartbeat(b);
			pa.tick();
			pb.d.tick();
		});

		expect(pa.getPin(ref(it))).toMatchObject({ targetLabel: "infra" });
		expect(pa.getItem(it)).toMatchObject({
			state: "acknowledged",
			assignedInstanceId: a,
		});
		expect(holder).not.toBeNull();
		expect(pa.getItem(waiting)?.assignedInstanceId).toBe(holder);
		expect(pa.register({ instanceId: a }).displayName).toBe("infra");
		expect(unassigned).toEqual([]);
		expect(h.events.slice(before)).toEqual([]);
	});

	test("a sleep with only one process: its own first write expires nobody", () => {
		const d = h.routed();
		const [a] = ids(1) as [string];
		d.register({ instanceId: a });
		const it = item();
		d.receive(it, ALLOW);
		h.clock.t += 3_600_000;
		d.tick();
		h.advance(5 * BEAT, () => d.tick());
		expect(d.getItem(it)?.assignedInstanceId).toBe(a);
		expect(d.heartbeat(a)).toBe(true);
	});

	test("a session that stopped responding keeps acknowledged items and pins until it comes back", async () => {
		const pa = h.routed();
		const pb = await h.otherProcess();
		const [a, b] = ids(2) as [string, string];
		pa.register({ instanceId: a, workspace: { folders: ["/p/a"] } });
		pb.d.register({ instanceId: b, workspace: { folders: ["/p/b"] } });
		pa.renameInstance(a, "infra");
		const acked = item();
		pa.receive(acked, ALLOW);
		pa.takeItem(a, acked);
		const pinned = item();
		pa.receive(pinned, ALLOW);
		pa.moveThreads([ref(pinned)], { instanceId: a });
		const open = item({ senderDeviceId: OTHER_SENDER });
		pa.receive(open, ALLOW);
		pa.takeItem(a, open);
		pa.acknowledge(open, a);
		const plain = item();
		pb.d.receive(plain, ALLOW);
		pb.d.takeItem(a, plain);
		// Put the plain item back to "assigned" (not engaged).
		pb.d.takeItem(b, plain);
		pb.d.takeItem(a, plain);

		// a's process hangs; b keeps going.
		h.advance(40_000, () => {
			pb.d.heartbeat(b);
			pb.d.tick();
		});
		expect(pb.d.listInstances().map((i) => i.instanceId)).toEqual([b]);
		// Acknowledged items and the instance pin wait for a.
		expect(pb.d.getItem(acked)?.assignedInstanceId).toBe(a);
		expect(pb.d.getPin(ref(pinned))?.target).toBe(a);
		const later = item({ threadId: pinned.threadId });
		expect(pb.d.receive(later, ALLOW).item).toMatchObject({
			state: "unassigned",
			assignedByRule: "manual_pin",
		});
		// a comes back with the same instance id: restored, not recreated.
		expect(pa.heartbeat(a)).toBe(false);
		const back = pa.register({
			instanceId: a,
			workspace: { folders: ["/p/a"] },
		});
		expect(back).toMatchObject({ displayName: "infra", goneAt: null });
		expect(pa.getItem(acked)?.assignedInstanceId).toBe(a);
		expect(pa.getItem(later)?.assignedInstanceId).toBe(a);
		expect(pa.getPin(ref(pinned))?.target).toBe(a);
	});

	test("after the grace period a silent session ends for good", async () => {
		const pa = h.routed();
		const pb = await h.otherProcess();
		const [a, b] = ids(2) as [string, string];
		pa.register({ instanceId: a });
		pb.d.register({ instanceId: b });
		const it = item();
		pa.receive(it, ALLOW);
		pa.takeItem(a, it);
		pa.moveThreads([ref(it)], { instanceId: a });
		h.advance(50_000 + GONE_GRACE_MS, () => {
			pb.d.heartbeat(b);
			pb.d.tick();
		});
		expect(pb.d.getPin(ref(it))).toBeUndefined();
		expect(pb.d.getItem(it)).toMatchObject({ assignedInstanceId: b });
		const moved = pb.events.find(
			(e) => e.itemId === it.itemId && e.reason === "instance_gone",
		);
		expect(moved?.explanation).toStartWith("instance ended; ");
		expect(pb.events.some((e) => e.type === "pin_expired")).toBe(true);
		// Re-registering now is a new instance (name freshly chosen).
		expect(pa.heartbeat(a)).toBe(false);
		expect(pa.register({ instanceId: a }).registeredAt).toBe(h.clock.t);
	});

	// Review WP5.1 finding 6 (probe C).
	test("a new session after a crash gets the work without 'open a session'", async () => {
		const unassigned: DispatchEvent[] = [];
		const crashed = h.routed({ onUnassigned: (e) => unassigned.push(e) });
		const [a, b] = ids(2) as [string, string];
		crashed.register({ instanceId: a });
		const it = item();
		crashed.receive(it, ALLOW);
		h.clock.t += 3_600_000;
		const fresh = await h.otherProcess({
			onUnassigned: (e) => unassigned.push(e),
		});
		fresh.d.register({ instanceId: b });
		expect(unassigned).toEqual([]);
		h.advance(40_000, () => {
			fresh.d.heartbeat(b);
			fresh.d.tick();
		});
		expect(fresh.d.getItem(it)?.assignedInstanceId).toBe(b);
		expect(fresh.events.find((e) => e.itemId === it.itemId)).toMatchObject({
			type: "reassigned",
			reason: "instance_gone",
		});
		expect(fresh.events.at(-1)?.explanation).toStartWith(
			"instance stopped responding; ",
		);
		expect(unassigned).toEqual([]);
	});

	test("the same instance re-registering after a crash keeps its items silently", async () => {
		const unassigned: DispatchEvent[] = [];
		const first = h.routed({ onUnassigned: (e) => unassigned.push(e) });
		const [a] = ids(1) as [string];
		first.register({ instanceId: a });
		const it = item();
		first.receive(it, ALLOW);
		h.clock.t += 120_000;
		const restarted = await h.otherProcess({
			onUnassigned: (e) => unassigned.push(e),
		});
		restarted.d.register({ instanceId: a });
		expect(restarted.d.getItem(it)?.assignedInstanceId).toBe(a);
		expect(unassigned).toEqual([]);
		expect(restarted.events).toEqual([]);
	});
});

describe("assignment", () => {
	test("items are keyed by sender and item id: another sender cannot suppress an item", () => {
		const d = h.routed();
		const [a] = ids(1) as [string];
		d.register({ instanceId: a });
		const mallory = item({ senderDeviceId: OTHER_SENDER });
		const alice = item({ itemId: mallory.itemId });
		expect(d.receive(mallory, ALLOW).duplicate).toBe(false);
		const r = d.receive(alice, ALLOW);
		expect(r.duplicate).toBe(false);
		expect(r.item).toMatchObject({
			senderDeviceId: SENDER,
			threadId: alice.threadId,
			assignedInstanceId: a,
		});
		expect(d.pendingFor(a)).toHaveLength(2);
		d.markDone(mallory);
		expect(d.getItem(alice)?.state).toBe("assigned");
		expect(d.getItem(mallory)?.state).toBe("done");
	});

	test("records rule and explanation; duplicates change nothing", () => {
		const d = h.routed();
		const [a, b] = ids(2) as [string, string];
		d.register({ instanceId: a, workspace: { folders: ["/p/web"] } });
		d.register({
			instanceId: b,
			workspace: {
				folders: ["/p/api"],
				gitRemotes: ["git@github.com:acme/api.git"],
			},
		});
		const it = item({ hints: { repoRemote: "https://github.com/Acme/API" } });
		const r = d.receive(it, ALLOW);
		expect(r.duplicate).toBe(false);
		expect(r.item).toMatchObject({
			state: "assigned",
			assignedInstanceId: b,
			assignedByRule: "git_remote",
			explanation: 'same git remote as the item "github.com/acme/api"',
			needsDialog: false,
		});
		expect(d.receive(it, ALLOW).duplicate).toBe(true);
		expect(h.events.filter((e) => e.type === "assigned")).toHaveLength(1);
		expect(h.events.at(-1)).toMatchObject({
			senderDeviceId: SENDER,
			threadId: it.threadId,
		});
		expect(d.pendingFor(b).map((i) => i.itemId)).toEqual([it.itemId]);
		expect(d.threadHistory(ref(it))[0]).toMatchObject({
			senderDeviceId: SENDER,
			instanceId: b,
			action: "assigned",
		});
	});

	test("rejects malformed items and denied ones", () => {
		const d = h.routed();
		expect(code(() => d.receive(item({ threadId: "x" }), ALLOW))).toBe(
			"invalid_item",
		);
		expect(
			code(() =>
				d.receive(item({ hints: { projectName: "a\u0000b" } as never }), ALLOW),
			),
		).toBe("invalid_item");
		expect(
			code(() => d.receive(item(), { effect: "deny", resultCheck: false })),
		).toBe("invalid_item");
		expect(code(() => d.receive(item(), {} as never))).toBe("invalid_item");
	});

	test("needsDialog is derived from the policy decision", () => {
		const d = h.routed();
		expect(d.receive(item(), ASK).item.needsDialog).toBe(true);
		expect(
			d.receive(item({ kind: "task" }), { effect: "allow", resultCheck: true })
				.item.needsDialog,
		).toBe(true);
		expect(d.receive(item({ kind: "task" }), ALLOW).item.needsDialog).toBe(
			false,
		);
	});

	test("headless sessions get messages, but tasks only with acceptsUnattendedTasks", () => {
		const d = h.routed();
		const [a, b, c] = ids(3) as [string, string, string];
		const remote = { folders: ["/p/x"], gitRemotes: ["https://h.io/r"] };
		d.register({ instanceId: a, canPrompt: false, workspace: remote });
		const hints = { repoRemote: "https://h.io/r" };
		const task = item({ kind: "task", hints });
		expect(d.receive(task, ALLOW).item).toMatchObject({
			state: "unassigned",
			assignedByRule: "unattended_tasks",
		});
		expect(d.receive(item({ hints }), ALLOW).item.assignedInstanceId).toBe(a);
		expect(code(() => d.takeItem(a, task))).toBe("instance_cannot_prompt");
		expect(code(() => d.markClaimed(task, a))).toBe("instance_cannot_prompt");
		d.register({ instanceId: b, canPrompt: true });
		expect(d.getItem(task)?.assignedInstanceId).toBe(b);
		d.register({
			instanceId: c,
			canPrompt: false,
			acceptsUnattendedTasks: true,
			workspace: { folders: ["/p/y"], gitRemotes: ["https://h.io/r"] },
		});
		expect(
			d.receive(item({ kind: "task", hints }), ALLOW).item.assignedInstanceId,
		).toBe(c);
	});

	test("thread affinity follows the thread history of the same sender only", () => {
		const d = h.routed();
		const [a, b] = ids(2) as [string, string];
		d.register({ instanceId: a });
		d.register({ instanceId: b });
		const first = item();
		d.receive(first, ALLOW);
		d.takeItem(b, first);
		const next = d.receive(item({ threadId: first.threadId }), ALLOW).item;
		expect(next).toMatchObject({
			assignedInstanceId: b,
			assignedByRule: "thread_affinity",
		});
		// Another contact reusing the thread id joins nothing.
		const foreign = item({
			threadId: first.threadId,
			senderDeviceId: OTHER_SENDER,
		});
		expect(d.receive(foreign, ALLOW).item.assignedByRule).toBe(
			"lowest_instance_id",
		);
		expect(d.threadHistory(ref(foreign)).map((e) => e.itemId)).toEqual([
			foreign.itemId,
		]);
	});

	test("pins are per sender: another contact's reused thread id is not steered", () => {
		const d = h.routed();
		const [a, b] = ids(2) as [string, string];
		d.register({ instanceId: a });
		d.register({ instanceId: b });
		const it = item();
		d.receive(it, ALLOW);
		d.moveThreads([ref(it)], { instanceId: b });
		const foreign = item({
			threadId: it.threadId,
			senderDeviceId: OTHER_SENDER,
		});
		expect(d.receive(foreign, ALLOW).item.assignedInstanceId).toBe(a);
		expect(d.getPin(ref(foreign))).toBeUndefined();
		expect(d.unpinThreads([ref(foreign)])).toBe(0);
		expect(d.unpinThreads([ref(it)])).toBe(1);
	});

	test("rule order override via device settings", () => {
		const d = h.routed();
		const [a, b] = ids(2) as [string, string];
		d.register({
			instanceId: a,
			workspace: { folders: ["/p/x"], gitRemotes: ["https://h.io/r"] },
		});
		d.register({ instanceId: b, workspace: { folders: ["/p/proj"] } });
		const hints = { repoRemote: "https://h.io/r", projectName: "proj" };
		expect(d.receive(item({ hints }), ALLOW).item.assignedInstanceId).toBe(a);
		writeDispatchSettings(h.store.db, {
			ruleOrder: ["project_name", "git_remote"],
		});
		expect(d.receive(item({ hints }), ALLOW).item).toMatchObject({
			assignedInstanceId: b,
			assignedByRule: "project_name",
		});
		expect(
			code(() => writeDispatchSettings(h.store.db, { ruleOrder: ["nope"] })),
		).toBe("invalid_settings");
	});

	test("unassigned items call the hook and are picked up on registration", () => {
		const unassigned: string[] = [];
		const d = h.routed({
			onUnassigned: (e) => unassigned.push(e.itemId ?? ""),
		});
		const it = item();
		expect(d.receive(it, ASK).item.state).toBe("unassigned");
		expect(unassigned).toEqual([it.itemId]);
		const [a, b] = ids(2) as [string, string];
		d.register({ instanceId: a, canPrompt: false });
		expect(d.getItem(it)?.state).toBe("unassigned");
		expect(d.unassignedItems()).toHaveLength(1);
		d.register({ instanceId: b, canPrompt: true });
		expect(d.getItem(it)).toMatchObject({
			state: "assigned",
			assignedInstanceId: b,
		});
		expect(h.events.at(-1)).toMatchObject({
			type: "assigned",
			reason: "registered",
			instanceId: b,
		});
	});

	test("hinted files are checked outside the write lock, capped per item", () => {
		let checks = 0;
		let inLock = 0;
		const d = h.routed({
			hintedFileExists: (folder, rel) => {
				checks++;
				if (h.store.db.inTransaction) inLock++;
				return folder === "/p/b" && rel === "src/x.ts";
			},
		});
		const [a, b] = ids(2) as [string, string];
		d.register({ instanceId: a, workspace: { folders: ["/p/a"] } });
		d.register({ instanceId: b, workspace: { folders: ["/p/b"] } });
		const it = item({ hints: { filePaths: ["/abs/x.ts", "src/x.ts"] } });
		expect(d.receive(it, ALLOW).item).toMatchObject({
			assignedInstanceId: b,
			assignedByRule: "file_in_workspace",
			explanation: 'mentioned file "src/x.ts" exists in the workspace',
		});
		expect(inLock).toBe(0);
		// 50 paths in 32 folders of each of several sessions: capped.
		const folders = Array.from({ length: 32 }, (_, i) => `/q/f${i}`);
		for (const id of ids(3))
			d.register({ instanceId: id, workspace: { folders } });
		checks = 0;
		const many = item({
			hints: { filePaths: Array.from({ length: 50 }, (_, i) => `p${i}.ts`) },
		});
		d.receive(many, ALLOW);
		expect(checks).toBeLessThanOrEqual(MAX_FILE_CHECKS_PER_ITEM);
		expect(inLock).toBe(0);
	});
});

describe("events", () => {
	// Review WP5.1 finding 2 (probes B and B2).
	test("a subscriber that writes still gets every event exactly once", () => {
		const errors: unknown[] = [];
		const d = h.routed({ onListenerError: (e) => errors.push(e) });
		const [a, b] = ids(2) as [string, string];
		d.receive(item(), ALLOW);
		d.receive(item(), ALLOW);
		d.receive(item(), ALLOW);
		const seen: number[] = [];
		let did = false;
		d.subscribe((e) => {
			seen.push(e.seq);
			if (e.type === "assigned" && !did) {
				did = true;
				d.unregister(b);
			}
		});
		d.register({ instanceId: b });
		expect(seen).toEqual([...new Set(seen)].sort((x, y) => x - y));
		expect(seen.length).toBe(6);

		// Taking or claiming from the listener (as a connector would).
		const [c] = ids(1) as [string];
		d.register({ instanceId: a, canPrompt: true });
		d.register({ instanceId: c, canPrompt: true });
		const reacted: number[] = [];
		d.subscribe((e) => {
			reacted.push(e.seq);
			if (e.reason === "arrival" && e.itemId && e.senderDeviceId) {
				const r = { senderDeviceId: e.senderDeviceId, itemId: e.itemId };
				d.takeItem(c, r);
				d.markClaimed(r, c);
			}
		});
		const before = h.events.length;
		const first = d.receive(item({ kind: "task" }), ALLOW).item;
		d.receive(item({ kind: "task" }), ALLOW);
		expect(errors).toEqual([]);
		expect(reacted).toEqual([...new Set(reacted)].sort((x, y) => x - y));
		const after = h.events.slice(before);
		expect(after.map((e) => e.seq)).toEqual(reacted);
		expect(after.map((e) => e.reason)).toEqual([
			"arrival",
			"taken",
			"arrival",
			"taken",
		]);
		expect(d.getItem(first)).toMatchObject({
			state: "claimed",
			assignedInstanceId: c,
		});
	});

	test("a write made from a subscriber returns no events; the outer delivery has them", () => {
		const d = h.routed();
		const [a] = ids(1) as [string];
		d.register({ instanceId: a });
		const inner: DispatchEvent[][] = [];
		d.subscribe((e) => {
			if (e.reason === "arrival") inner.push(d.tick());
		});
		d.receive(item(), ALLOW);
		expect(inner).toEqual([[]]);
	});

	test("events written by one process reach the other via poll", async () => {
		const d1 = h.routed();
		const p2 = await h.otherProcess();
		const [a] = ids(1) as [string];
		d1.register({ instanceId: a });
		const it = item();
		d1.receive(it, ALLOW);
		const seen = p2.d.poll();
		expect(seen).toHaveLength(1);
		expect(seen[0]).toMatchObject({
			type: "assigned",
			itemId: it.itemId,
			origin: "remote",
		});
		expect(h.events.at(-1)?.origin).toBe("local");
		expect(p2.d.pendingFor(a)).toHaveLength(1);
		expect(p2.d.poll()).toEqual([]);
	});
});

describe("reassignment", () => {
	test("a stale instance's items move to the next best", () => {
		const d = h.routed();
		const p2 = h.routed();
		const [a, b] = ids(2) as [string, string];
		d.register({ instanceId: a });
		p2.register({ instanceId: b });
		const it = item();
		expect(d.receive(it, ALLOW).item.assignedInstanceId).toBe(a);
		h.advance(40_000, () => {
			p2.heartbeat(b);
			p2.tick();
		});
		expect(d.getItem(it)?.assignedInstanceId).toBe(b);
		expect(h.events.find((e) => e.reason === "instance_gone")).toMatchObject({
			type: "reassigned",
			previousInstanceId: a,
			instanceId: b,
		});
	});

	test("unregistering moves items immediately or leaves them unassigned", () => {
		const d = h.routed();
		const [a] = ids(1) as [string];
		d.register({ instanceId: a });
		const it = item();
		d.receive(it, ALLOW);
		d.unregister(a);
		expect(d.getItem(it)).toMatchObject({
			state: "unassigned",
			assignedInstanceId: null,
		});
		expect(h.events.at(-1)).toMatchObject({
			type: "unassigned",
			reason: "instance_gone",
			previousInstanceId: a,
		});
		expect(h.events.at(-1)?.explanation).toStartWith("instance ended; ");
	});

	test("inactivity: moves after the timeout, once per instance", () => {
		const d = h.routed();
		const [a, b] = ids(2) as [string, string];
		d.register({ instanceId: a });
		d.register({ instanceId: b });
		const it = item();
		d.receive(it, ALLOW);
		const acked = item();
		d.receive(acked, ALLOW);
		d.acknowledge(acked, a);

		const beat = () => {
			d.heartbeat(a);
			d.heartbeat(b);
			d.tick();
		};
		h.advance(9 * 60_000, beat);
		expect(d.getItem(it)?.assignedInstanceId).toBe(a);
		h.advance(60_000, beat);
		const moved = d.getItem(it);
		expect(moved).toMatchObject({
			assignedInstanceId: b,
			assignedByRule: "only_instance",
		});
		expect(moved?.explanation).toStartWith(
			"instance did not pick it up in time",
		);
		expect(d.getItem(acked)?.assignedInstanceId).toBe(a);
		// explain() agrees: a ignored it, so only b is left.
		expect(d.explain(it).instanceId).toBe(b);
		// b ignores it too: a already ignored it, so it stays with b.
		h.advance(11 * 60_000, beat);
		expect(d.getItem(it)?.assignedInstanceId).toBe(b);
	});

	test("the inactivity timer does not run while the machine sleeps", () => {
		const d = h.routed();
		const [a, b] = ids(2) as [string, string];
		d.register({ instanceId: a });
		d.register({ instanceId: b });
		const it = item();
		d.receive(it, ALLOW);
		h.clock.t += 3_600_000;
		h.advance(5 * 60_000, () => {
			d.heartbeat(a);
			d.heartbeat(b);
			d.tick();
		});
		expect(d.getItem(it)?.assignedInstanceId).toBe(a);
	});

	test("inactivity timeout is configurable", () => {
		const d = h.routed({ settingsDefaults: { ignoreTimeoutMs: 60_000 } });
		const [a, b] = ids(2) as [string, string];
		d.register({ instanceId: a });
		d.register({ instanceId: b });
		const it = item();
		d.receive(it, ALLOW);
		h.advance(61_000, () => {
			d.heartbeat(a);
			d.heartbeat(b);
			d.tick();
		});
		expect(d.getItem(it)?.assignedInstanceId).toBe(b);
	});

	test("take it here", () => {
		const d = h.routed();
		const [a, b, c] = ids(3) as [string, string, string];
		d.register({ instanceId: a });
		d.register({ instanceId: b, canPrompt: true });
		d.register({ instanceId: c, canPrompt: false });
		const it = item();
		d.receive(it, ALLOW);
		const taken = d.takeItem(b, it);
		expect(taken).toMatchObject({
			assignedInstanceId: b,
			state: "acknowledged",
			assignedByRule: "take_it_here",
			explanation: "taken by instance-2 on request",
		});
		expect(h.events.at(-1)).toMatchObject({
			type: "reassigned",
			reason: "taken",
			previousInstanceId: a,
		});
		const dialog = item();
		d.receive(dialog, ASK);
		expect(code(() => d.takeItem(c, dialog))).toBe("instance_cannot_prompt");
		expect(
			code(() => d.takeItem(b, { senderDeviceId: SENDER, itemId: "nope" })),
		).toBe("unknown_item");
		// A malformed reference is refused the same way.
		expect(code(() => d.takeItem(b, "nope" as never))).toBe("unknown_item");
	});

	test("claimed items never move; a released claim is announced", () => {
		const d = h.routed();
		const p2 = h.routed();
		const [a, b] = ids(2) as [string, string];
		d.register({
			instanceId: a,
			canPrompt: true,
			workspace: { folders: ["/p/a"] },
		});
		p2.register({
			instanceId: b,
			canPrompt: true,
			workspace: { folders: ["/p/b"] },
		});
		const it = item({ kind: "task" });
		d.receive(it, ALLOW);
		d.markClaimed(it, a);
		expect(code(() => d.takeItem(b, it))).toBe("item_claimed");
		expect(code(() => d.markClaimed(it, b))).toBe("item_claimed");
		// explain() reports the stored assignment of a claimed item.
		expect(d.explain(it)).toMatchObject({ instanceId: a, trace: [] });
		const moved = d.moveThreads([ref(it)], { instanceId: b });
		expect(moved.movedItemIds).toEqual([]);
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
		h.advance(11 * 60_000, () => {
			p2.heartbeat(b);
			p2.tick();
		});
		expect(d.getItem(it)).toMatchObject({
			state: "claimed",
			assignedInstanceId: a,
		});
		// The lease is lost: the item may move again.
		expect(p2.releaseClaim(it)).toMatchObject({
			state: "assigned",
			assignedInstanceId: b,
		});
	});
});

describe("pins and moves", () => {
	test("move to a folder survives instance restarts", () => {
		const d = h.routed();
		const [a, b, c] = ids(3) as [string, string, string];
		d.register({ instanceId: a, workspace: { folders: ["/p/web"] } });
		d.register({ instanceId: b, workspace: { folders: ["/p/api"] } });
		const it = item();
		d.receive(it, ALLOW);
		expect(d.getItem(it)?.assignedInstanceId).toBe(a);

		const r = d.moveThreads(
			[ref(it)],
			{ folder: "/p/api/" },
			{ note: "please continue the API part", byInstanceId: a },
		);
		expect(r.movedItemIds).toEqual([it.itemId]);
		expect(d.getItem(it)).toMatchObject({
			assignedInstanceId: b,
			assignedByRule: "manual_pin",
			explanation: "thread was moved to folder /p/api by the user",
		});
		expect(h.events.at(-1)).toMatchObject({
			type: "reassigned",
			reason: "moved",
			note: "please continue the API part",
		});
		expect(d.getPin(ref(it))).toMatchObject({
			senderDeviceId: SENDER,
			targetKind: "folder",
			target: "/p/api",
			note: "please continue the API part",
			createdBy: a,
		});

		// The api session ends: the thread waits for a session in that folder.
		d.unregister(b);
		expect(d.getItem(it)?.state).toBe("unassigned");
		const later = item({ threadId: it.threadId });
		expect(d.receive(later, ALLOW).item).toMatchObject({
			state: "unassigned",
			assignedByRule: "manual_pin",
		});
		// A new session opened there gets the thread.
		d.register({ instanceId: c, workspace: { folders: ["/p/api"] } });
		expect(d.pendingFor(c).map((i) => i.itemId)).toEqual([
			it.itemId,
			later.itemId,
		]);
		expect(d.listPins()).toHaveLength(1);
	});

	test("a folder pin pulls assigned items to a session registered later", () => {
		const d = h.routed();
		const [a, c] = ids(2) as [string, string];
		d.register({ instanceId: a, workspace: { folders: ["/p/web"] } });
		const it = item();
		d.receive(it, ALLOW);
		d.moveThreads([ref(it)], { folder: "/p/api" });
		expect(d.getItem(it)?.state).toBe("unassigned");
		// Moved back by take-it-here meanwhile, then a session opens in /p/api.
		d.takeItem(a, it);
		d.register({ instanceId: c, workspace: { folders: ["/p/api"] } });
		expect(d.getItem(it)?.assignedInstanceId).toBe(c);
		expect(h.events.at(-1)).toMatchObject({ reason: "pinned" });
	});

	test("a folder pin does not pull items from a session that already satisfies it", () => {
		const d = h.routed();
		writeDispatchSettings(h.store.db, {
			ruleOrder: ["manual_pin", "recent_activity"],
		});
		const [a, c] = ids(2) as [string, string];
		d.register({ instanceId: a, workspace: { folders: ["/p/api"] } });
		const it = item();
		d.receive(it, ALLOW);
		d.moveThreads([ref(it)], { folder: "/p/api" });
		d.acknowledge(it, a);
		d.register({
			instanceId: c,
			workspace: { folders: ["/p/api"] },
			lastUserActivityAt: h.clock.t,
		});
		expect(d.getItem(it)).toMatchObject({
			assignedInstanceId: a,
			state: "acknowledged",
		});
	});

	test("move to a friendly name ends with that instance", () => {
		const d = h.routed();
		const [a, b] = ids(2) as [string, string];
		d.register({ instanceId: a, workspace: { folders: ["/p/web"] } });
		d.register({ instanceId: b, workspace: { folders: ["/p/api"] } });
		const it = item();
		d.receive(it, ALLOW);
		d.moveThreads([ref(it)], { friendlyName: "API" });
		expect(d.getPin(ref(it))).toMatchObject({
			targetKind: "instance",
			target: b,
			targetLabel: "api",
		});
		expect(d.getItem(it)?.assignedInstanceId).toBe(b);
		expect(
			d.receive(item({ threadId: it.threadId }), ALLOW).item.assignedByRule,
		).toBe("manual_pin");

		d.unregister(b);
		expect(d.getPin(ref(it))).toBeUndefined();
		const expired = h.events.find((e) => e.type === "pin_expired");
		expect(expired).toMatchObject({
			senderDeviceId: SENDER,
			threadId: it.threadId,
			instanceId: b,
			explanation:
				"thread was pinned to api, which ended; it follows the normal rules again",
		});
		expect(d.getItem(it)?.assignedInstanceId).toBe(a);
		expect(
			d.receive(item({ threadId: it.threadId }), ALLOW).item.assignedByRule,
		).not.toBe("manual_pin");
	});

	test("unknown targets and unpin", () => {
		const d = h.routed();
		const [a] = ids(1) as [string];
		d.register({ instanceId: a });
		const it = item();
		d.receive(it, ALLOW);
		expect(code(() => d.moveThreads([ref(it)], { friendlyName: "nope" }))).toBe(
			"unknown_target",
		);
		expect(code(() => d.moveThreads([ref(it)], { folder: "rel" }))).toBe(
			"invalid_target",
		);
		expect(
			code(() =>
				d.moveThreads([{ senderDeviceId: "x", threadId: it.threadId }], {
					instanceId: a,
				}),
			),
		).toBe("invalid_target");
		d.moveThreads([ref(it)], { instanceId: a });
		expect(d.unpinThreads([ref(it)])).toBe(1);
		expect(d.listPins()).toEqual([]);
	});
});

describe("retention", () => {
	test("done items, thread history and events are pruned", () => {
		const d = h.routed();
		const [a] = ids(1) as [string];
		d.register({ instanceId: a });
		const done = item();
		d.receive(done, ALLOW);
		d.markDone(done);
		const open = item();
		d.receive(open, ALLOW);
		const count = (table: string) =>
			Number(h.store.db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n);
		h.clock.t += ITEM_RETENTION_MS + 1;
		d.tick();
		expect(d.getItem(done)).toBeUndefined();
		expect(d.getItem(open)).toBeDefined();
		expect(count("dispatch_events")).toBe(0);
		expect(HISTORY_RETENTION_MS).toBe(ITEM_RETENTION_MS);
		expect(d.threadHistory(ref(open))).toEqual([]);
	});
});
