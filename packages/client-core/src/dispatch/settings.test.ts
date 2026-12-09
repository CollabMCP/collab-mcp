import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { MIGRATIONS } from "../store/migrations.ts";
import { openStore } from "../store/store.ts";
import { createDispatcher } from "./dispatcher.ts";
import { type Harness, harness } from "./fixtures/harness.ts";
import {
	effectiveSettings,
	readDispatchSettings,
	writeDispatchSettings,
} from "./settings.ts";
import { DispatchError } from "./types.ts";

let h: Harness;
beforeEach(async () => {
	h = await harness();
});
afterEach(() => h.close());

describe("settings", () => {
	test("mode: stored override beats the connector default", () => {
		expect(h.routed().mode).toBe("routed");
		writeDispatchSettings(h.store.db, { mode: "direct" });
		expect(
			createDispatcher({ store: h.store, defaultMode: "routed" }).mode,
		).toBe("direct");
		writeDispatchSettings(h.store.db, { mode: null });
		expect(
			createDispatcher({ store: h.store, defaultMode: "direct" }).mode,
		).toBe("direct");
		expect(readDispatchSettings(h.store.db)).toEqual({});
	});

	test("validation and precedence", () => {
		expect(() =>
			writeDispatchSettings(h.store.db, { ignoreTimeoutMs: 5 }),
		).toThrow(DispatchError);
		expect(() =>
			writeDispatchSettings(h.store.db, {
				ruleOrder: ["git_remote", "git_remote"],
			}),
		).toThrow(DispatchError);
		expect(
			effectiveSettings(h.store.db, { ignoreTimeoutMs: 60_000 })
				.ignoreTimeoutMs,
		).toBe(60_000);
		writeDispatchSettings(h.store.db, { ignoreTimeoutMs: 120_000 });
		expect(
			effectiveSettings(h.store.db, { ignoreTimeoutMs: 60_000 })
				.ignoreTimeoutMs,
		).toBe(120_000);
	});

	test("unknown rule names stored by a newer client are ignored", () => {
		h.store.db
			.prepare("INSERT INTO dispatch_settings (key, value) VALUES (?, ?)")
			.run("rule_order", JSON.stringify(["future_rule", "git_remote"]));
		expect(readDispatchSettings(h.store.db).ruleOrder).toEqual(["git_remote"]);
	});
});

describe("migration", () => {
	test("a store at the previous version gains the dispatch tables", async () => {
		const dataDir = join(h.root, "old");
		const previous = MIGRATIONS.filter((m) => m.version < 3);
		const old = await openStore({ dataDir, migrations: previous });
		old.db
			.prepare("INSERT INTO notifications_sent (id, created_at) VALUES (?, ?)")
			.run("kept", 1);
		old.close();
		const store = await openStore({ dataDir });
		try {
			const tables = store.db
				.prepare(
					"SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'dispatch_%' ORDER BY name",
				)
				.all()
				.map((r) => r.name);
			expect(tables).toEqual([
				"dispatch_events",
				"dispatch_focus",
				"dispatch_instances",
				"dispatch_items",
				"dispatch_pins",
				"dispatch_settings",
				"dispatch_thread_history",
			]);
			expect(
				store.db.prepare("SELECT id FROM notifications_sent").all(),
			).toEqual([{ id: "kept" }]);
		} finally {
			store.close();
		}
	});
});
