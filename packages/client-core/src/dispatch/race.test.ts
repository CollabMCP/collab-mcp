import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore } from "../store/store.ts";
import { killWorkers, runWorkers, scaled } from "../testing/workers.ts";
import { ids, item } from "./fixtures/harness.ts";
import { writeDispatchSettings } from "./settings.ts";

const WORKER = new URL("./fixtures/race-worker.ts", import.meta.url).pathname;
const MIXED = new URL("./fixtures/mixed-worker.ts", import.meta.url).pathname;

let root: string;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "collab-dispatch-race-"));
});
afterEach(() => {
	killWorkers();
	rmSync(root, { recursive: true, force: true });
});

/** Runs one worker alone (no barrier). */
async function runWorker<T>(script: string, args: string[]): Promise<T> {
	const [result] = await runWorkers<T>([{ script, args }]);
	return result as T;
}

/** Runs workers together, released at once by the start barrier. */
function runTogether<T>(script: string, argsList: string[][]): Promise<T[]> {
	return runWorkers<T>(
		argsList.map((args) => ({ script, args })),
		{ barrier: true },
	);
}

test(
	"processes receiving the same items concurrently assign each exactly once",
	async () => {
		const dataDir = join(root, "shared");
		// Create the store (and run migrations) up front.
		(await openStore({ dataDir })).close();

		const items = Array.from({ length: 40 }, (_, i) => ({
			item: item({
				hints: i % 3 === 0 ? { projectName: "nothing-matches" } : {},
			}),
			ask: i % 5 === 0,
		}));
		const workers = ids(6);
		const results = await runTogether<{ fresh: string[] }>(
			WORKER,
			workers.map((id) => [dataDir, id, JSON.stringify(items)]),
		);

		// Every item was recorded by exactly one process.
		const fresh = results.flatMap((r) => r.fresh);
		expect(fresh.sort()).toEqual(items.map((i) => i.item.itemId).sort());

		const store = await openStore({ dataDir });
		try {
			const rows = store.db
				.prepare("SELECT item_id, state, assigned_instance FROM dispatch_items")
				.all();
			expect(rows).toHaveLength(items.length);
			for (const r of rows) {
				// Workers register with canPrompt false, so dialog items wait.
				const it = items.find((i) => i.item.itemId === r.item_id);
				if (it?.ask) {
					expect(r.state).toBe("unassigned");
				} else {
					expect(r.state).toBe("assigned");
					expect(workers).toContain(String(r.assigned_instance));
				}
			}
			// Exactly one arrival event per item.
			const arrivals = store.db
				.prepare(
					"SELECT item_id, count(*) AS n FROM dispatch_events WHERE reason = 'arrival' GROUP BY item_id",
				)
				.all();
			expect(arrivals).toHaveLength(items.length);
			for (const a of arrivals) expect(a.n).toBe(1);
			// Each item's assignment history agrees with its final assignee.
			for (const r of rows) {
				if (r.state !== "assigned") continue;
				const last = store.db
					.prepare(
						"SELECT instance_id FROM dispatch_thread_history WHERE item_id = ? ORDER BY id DESC LIMIT 1",
					)
					.get(String(r.item_id));
				expect(last?.instance_id).toBe(r.assigned_instance);
			}
		} finally {
			store.close();
		}
	},
	scaled(60_000),
);

test(
	"mixed operations in several processes keep every invariant, and a crashed session's items move",
	async () => {
		const dataDir = join(root, "mixed");
		const setup = await openStore({ dataDir });
		// Live workers never go quiet for this long, even on a loaded machine
		// (scaled); the crashed session is reaped once a worker was awake for it.
		writeDispatchSettings(setup.db, {
			staleAfterMs: scaled(2000),
			ignoreTimeoutMs: 1000,
		});
		setup.close();

		const threads = Array.from({ length: 6 }, () => item().threadId);
		const items = Array.from({ length: 30 }, (_, i) =>
			item({
				threadId: threads[i % threads.length] as string,
				kind: i % 2 === 0 ? "task" : "message",
			}),
		);
		const [crasher, ...workers] = ids(4) as [string, ...string[]];
		// The crashed session takes the first half, then dies without unregistering.
		await runWorker(MIXED, [
			dataDir,
			crasher,
			"crasher",
			"0",
			JSON.stringify(items.slice(0, 15)),
		]);
		// Each worker runs at least 2.5 s and until the crashed session's items
		// moved.
		const results = await runTogether<{
			name: string;
			claimed: string[];
			seen: number[];
		}>(
			MIXED,
			workers.map((id) => [
				dataDir,
				id,
				"worker",
				"2500",
				JSON.stringify(items),
				crasher,
			]),
		);

		const store = await openStore({ dataDir });
		try {
			const db = store.db;
			const rows = db
				.prepare("SELECT item_id, state, assigned_instance FROM dispatch_items")
				.all();
			expect(rows).toHaveLength(items.length);
			const events = db
				.prepare("SELECT * FROM dispatch_events ORDER BY seq")
				.all();
			const logSeqs = events.map((e) => Number(e.seq));

			for (const r of rows) {
				// Every assignment change was announced: replaying the item's events
				// ends where the row is.
				const last = events
					.filter(
						(e) =>
							e.item_id === r.item_id &&
							["assigned", "reassigned", "unassigned"].includes(String(e.type)),
					)
					.at(-1);
				expect(last).toBeDefined();
				expect(last?.instance_id ?? null).toBe(r.assigned_instance ?? null);
				// Nothing waits on the crashed session.
				if (r.state === "assigned")
					expect(r.assigned_instance).not.toBe(crasher);
			}

			// Claims: at most one claimer per item, and claimed items keep it.
			const claimers = new Map<string, string>();
			results.forEach((res, i) => {
				for (const id of res.claimed) {
					expect(claimers.has(id)).toBe(false);
					claimers.set(id, workers[i] as string);
				}
			});
			for (const [itemId, worker] of claimers) {
				const r = rows.find((x) => x.item_id === itemId);
				expect(r).toMatchObject({
					state: "claimed",
					assigned_instance: worker,
				});
			}

			// Unique names for sessions registered in the same folder.
			const names = db
				.prepare("SELECT display_name, gone_at FROM dispatch_instances")
				.all();
			expect(new Set(names.map((n) => n.display_name)).size).toBe(names.length);
			expect(new Set(results.map((r) => r.name)).size).toBe(workers.length);

			// The crashed session was marked as not responding.
			const crashed = db
				.prepare("SELECT gone_at FROM dispatch_instances WHERE instance_id = ?")
				.get(crasher);
			expect(crashed?.gone_at).not.toBeNull();
			// Each process saw every event of its lifetime exactly once, in order.
			for (const res of results) {
				expect(res.seen.length).toBeGreaterThan(0);
				const first = res.seen[0] as number;
				const lastSeen = res.seen.at(-1) as number;
				expect(res.seen).toEqual(
					logSeqs.filter((s) => s >= first && s <= lastSeen),
				);
			}
		} finally {
			store.close();
		}
	},
	scaled(120_000),
);

test(
	"concurrent reapers move a crashed session's items exactly once",
	async () => {
		const dataDir = join(root, "stale");
		const setup = await openStore({ dataDir });
		// Long enough that a live ticker is never mistaken for a crashed one,
		// even on a loaded machine (scaled).
		const staleAfterMs = scaled(3000);
		writeDispatchSettings(setup.db, { staleAfterMs });
		setup.close();

		const items = Array.from({ length: 12 }, () => item({ kind: "task" }));
		const [crasher, ...tickers] = ids(4) as [string, ...string[]];
		await runWorker(MIXED, [
			dataDir,
			crasher,
			"crasher",
			"0",
			JSON.stringify(items),
		]);
		// The tickers start together, so they all find the session stale at about
		// the same time; each runs until the items moved, and a while longer.
		await runTogether(
			MIXED,
			tickers.map((id) => [
				dataDir,
				id,
				"ticker",
				String(staleAfterMs + 1000),
				JSON.stringify(items),
				crasher,
			]),
		);

		const store = await openStore({ dataDir });
		try {
			const db = store.db;
			for (const it of items) {
				const row = db
					.prepare(
						"SELECT state, assigned_instance FROM dispatch_items WHERE item_id = ?",
					)
					.get(it.itemId);
				expect(row?.state).toBe("assigned");
				expect(tickers).toContain(String(row?.assigned_instance));
				const moves = db
					.prepare(
						"SELECT count(*) AS n FROM dispatch_events WHERE item_id = ? AND reason = 'instance_gone'",
					)
					.get(it.itemId);
				expect(Number(moves?.n)).toBe(1);
			}
			// Nobody was told to open a session: one was always running.
			const unassigned = db
				.prepare(
					"SELECT count(*) AS n FROM dispatch_events WHERE type = 'unassigned'",
				)
				.get();
			expect(Number(unassigned?.n)).toBe(0);
		} finally {
			store.close();
		}
	},
	scaled(120_000),
);
