import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { MIGRATIONS } from "../store/migrations.ts";
import { openStore } from "../store/store.ts";
import { ALLOW, type Harness, harness, ids, item } from "./fixtures/harness.ts";
import { FOCUS_WINDOW_MS, MAX_AGENT_FOCUS_CHANGES } from "./focus.ts";
import { readDispatchSettings } from "./settings.ts";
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

describe("session focus", () => {
	test("set, clear, events and validation", () => {
		const d = h.routed();
		const [a] = ids(1) as [string];
		d.register({ instanceId: a, canPrompt: true });
		expect(d.focusOf(a)).toEqual({
			text: null,
			locked: false,
			setAt: null,
			setBy: null,
			exposedAt: null,
		});
		const f = d.setInstanceFocus(a, { text: "  api release  ", by: "agent" });
		expect(f).toMatchObject({ text: "api release", setBy: "agent" });
		expect(h.events.at(-1)).toMatchObject({
			type: "focus_set",
			instanceId: a,
			explanation: 'focus set to "api release" by the agent',
		});
		const n = h.events.length;
		d.setInstanceFocus(a, { text: "api release", by: "agent" });
		expect(h.events.length).toBe(n);
		expect(d.setInstanceFocus(a, { text: null, by: "agent" }).text).toBeNull();
		expect(
			code(() => d.setInstanceFocus(a, { text: "a\nb", by: "agent" })),
		).toBe("invalid_focus");
		expect(
			code(() => d.setInstanceFocus(a, { text: "x".repeat(201), by: "agent" })),
		).toBe("invalid_focus");
		expect(
			code(() => d.setInstanceFocus(a, { text: "bidi \u202e", by: "user" })),
		).toBe("invalid_focus");
		expect(
			code(() =>
				d.setInstanceFocus(ids(1)[0] as string, { text: "x", by: "user" }),
			),
		).toBe("unknown_instance");
	});

	test("a locked focus is only changed by the user; the agent cannot lock", () => {
		const d = h.routed();
		const [a] = ids(1) as [string];
		d.register({ instanceId: a, canPrompt: true });
		expect(
			code(() => d.setInstanceFocus(a, { text: "x", by: "agent", lock: true })),
		).toBe("focus_locked");
		d.setInstanceFocus(a, { text: "billing", by: "user", lock: true });
		expect(
			code(() => d.setInstanceFocus(a, { text: "other", by: "agent" })),
		).toBe("focus_locked");
		expect(d.focusOf(a)).toMatchObject({ text: "billing", locked: true });
		// The user changes the text and keeps the lock, then unlocks.
		expect(
			d.setInstanceFocus(a, { text: "billing v2", by: "user" }),
		).toMatchObject({ locked: true });
		d.setInstanceFocus(a, { text: "billing v2", by: "user", lock: false });
		expect(d.setInstanceFocus(a, { text: "other", by: "agent" }).text).toBe(
			"other",
		);
	});

	test("the agent is rate limited per hour; the user is not", () => {
		const d = h.routed();
		const [a] = ids(1) as [string];
		d.register({ instanceId: a, canPrompt: true });
		for (let i = 0; i < MAX_AGENT_FOCUS_CHANGES; i++) {
			d.setInstanceFocus(a, { text: `topic ${i}`, by: "agent" });
		}
		expect(
			code(() => d.setInstanceFocus(a, { text: "one more", by: "agent" })),
		).toBe("focus_rate_limited");
		d.setInstanceFocus(a, { text: "by the user", by: "user" });
		h.clock.t += FOCUS_WINDOW_MS;
		d.heartbeat(a);
		expect(d.setInstanceFocus(a, { text: "later", by: "agent" }).text).toBe(
			"later",
		);
	});

	test("acknowledging an item exposes the session; markExposed too", () => {
		const d = h.routed();
		const [a, b] = ids(2) as [string, string];
		d.register({ instanceId: a, canPrompt: true });
		const it = d.receive(item(), ALLOW).item;
		expect(d.focusOf(a).exposedAt).toBeNull();
		d.acknowledge(it, a);
		expect(d.focusOf(a).exposedAt).toBe(h.clock.t);
		const first = h.clock.t;
		h.clock.t += 1000;
		d.markExposed(a);
		expect(d.focusOf(a).exposedAt).toBe(first);
		d.register({ instanceId: b, canPrompt: true });
		d.markExposed(b);
		expect(d.focusOf(b).exposedAt).toBe(h.clock.t);
	});

	test("taking or claiming an item exposes the session too", () => {
		const d = h.routed();
		const [a, b, c] = ids(3) as [string, string, string];
		d.register({ instanceId: a, canPrompt: true });
		const first = d.receive(item(), ALLOW).item;
		d.register({ instanceId: b, canPrompt: true });
		d.register({ instanceId: c, canPrompt: true });
		expect(first.assignedInstanceId).toBe(a);
		d.takeItem(b, first);
		expect(d.focusOf(b).exposedAt).toBe(h.clock.t);
		const task = d.receive(item({ kind: "task" }), ALLOW).item;
		const other = task.assignedInstanceId === c ? a : c;
		d.markClaimed(task, other);
		expect(d.focusOf(other).exposedAt).toBe(h.clock.t);
	});

	test("an agent no-op on a locked focus is fine; a clock that went back restarts the window", () => {
		const d = h.routed();
		const [a, b] = ids(2) as [string, string];
		d.register({ instanceId: a, canPrompt: true });
		d.setInstanceFocus(a, { text: "billing", by: "user", lock: true });
		expect(d.setInstanceFocus(a, { text: "billing", by: "agent" }).text).toBe(
			"billing",
		);
		d.register({ instanceId: b, canPrompt: true });
		for (let i = 0; i < MAX_AGENT_FOCUS_CHANGES; i++) {
			d.setInstanceFocus(b, { text: `t ${i}`, by: "agent" });
		}
		h.clock.t -= 60_000;
		d.heartbeat(b);
		expect(d.setInstanceFocus(b, { text: "back", by: "agent" }).text).toBe(
			"back",
		);
	});

	test("the topic routes a new thread to the focused session", () => {
		const d = h.routed();
		const [a, b] = ids(2) as [string, string];
		d.register({
			instanceId: a,
			canPrompt: true,
			workspace: { folders: ["/p/one"] },
		});
		d.register({
			instanceId: b,
			canPrompt: true,
			workspace: { folders: ["/p/two"] },
		});
		d.reportActivity(a);
		d.setInstanceFocus(b, { text: "invoice export", by: "agent" });
		const r = d.receive(
			item({ hints: { topic: "Invoice export bug" } }),
			ALLOW,
		);
		expect(r.item.assignedInstanceId).toBe(b);
		expect(r.item.assignedByRule).toBe("topic");
	});

	test("a newer instance of the same harness session keeps the focus; removal drops it", () => {
		const d = h.routed();
		const [a, b] = ids(2) as [string, string];
		d.register({ instanceId: a, canPrompt: true, harnessSessionId: "s-1" });
		d.setInstanceFocus(a, { text: "billing", by: "user", lock: true });
		d.markExposed(a);
		d.register({ instanceId: b, canPrompt: true, harnessSessionId: "s-1" });
		expect(d.focusOf(b)).toMatchObject({ text: "billing", locked: true });
		expect(d.focusOf(b).exposedAt).not.toBeNull();
		// Both rows exist: the stricter state wins.
		const [c] = ids(1) as [string];
		d.register({ instanceId: c, canPrompt: true });
		d.setInstanceFocus(c, { text: "fresh", by: "agent" });
		d.register({ instanceId: c, canPrompt: true, harnessSessionId: "s-1" });
		expect(d.focusOf(c)).toMatchObject({ text: "fresh", locked: true });
		expect(d.focusOf(c).exposedAt).not.toBeNull();
		d.unregister(b);
		expect(
			h.store.db
				.prepare(
					"SELECT count(*) AS n FROM dispatch_focus WHERE instance_id = ?",
				)
				.get(b)?.n,
		).toBe(0);
	});

	test("direct mode keeps the focus across a consumer restart of the same session", () => {
		const d = h.direct();
		const [a, b] = ids(2) as [string, string];
		d.register({ instanceId: a, canPrompt: true, harnessSessionId: "s-1" });
		d.setInstanceFocus(a, { text: "billing", by: "agent" });
		h.clock.t += 60_000;
		d.register({ instanceId: b, canPrompt: true, harnessSessionId: "s-1" });
		expect(d.focusOf(b).text).toBe("billing");
	});
});

describe("migration 13", () => {
	test.each([
		[["git_remote"], ["git_remote", "topic"]],
		[
			["topic", "git_remote"],
			["topic", "git_remote"],
		],
	])("rule order %p becomes %p", async (before, after) => {
		const dataDir = join(h.root, `old-${before.join("-")}`);
		const old = await openStore({
			dataDir,
			migrations: MIGRATIONS.filter((m) => m.version < 13),
		});
		old.db
			.prepare("INSERT INTO dispatch_settings (key, value) VALUES (?, ?)")
			.run("rule_order", JSON.stringify(before));
		old.close();
		const store = await openStore({ dataDir });
		try {
			expect(readDispatchSettings(store.db).ruleOrder).toEqual(after);
		} finally {
			store.close();
		}
	});

	test("a damaged rule order is left alone", async () => {
		const dataDir = join(h.root, "old-damaged");
		const old = await openStore({
			dataDir,
			migrations: MIGRATIONS.filter((m) => m.version < 13),
		});
		old.db
			.prepare("INSERT INTO dispatch_settings (key, value) VALUES (?, ?)")
			.run("rule_order", "{not json");
		old.close();
		const store = await openStore({ dataDir });
		try {
			expect(
				store.db
					.prepare(
						"SELECT value FROM dispatch_settings WHERE key = 'rule_order'",
					)
					.get()?.value,
			).toBe("{not json");
		} finally {
			store.close();
		}
	});

	test("a stored rule order gets the topic rule before recent_activity", async () => {
		const dataDir = join(h.root, "old");
		const old = await openStore({
			dataDir,
			migrations: MIGRATIONS.filter((m) => m.version < 13),
		});
		old.db
			.prepare("INSERT INTO dispatch_settings (key, value) VALUES (?, ?)")
			.run(
				"rule_order",
				JSON.stringify(["git_remote", "recent_activity", "project_name"]),
			);
		old.close();
		const store = await openStore({ dataDir });
		try {
			expect(readDispatchSettings(store.db).ruleOrder).toEqual([
				"git_remote",
				"topic",
				"recent_activity",
				"project_name",
			]);
		} finally {
			store.close();
		}
	});
});
