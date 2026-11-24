// Test fixture (not part of the public API): one session process doing a
// random mix of dispatcher operations against a shared store. Usage:
//   mixed-worker.ts <dataDir> <instanceId> <role> <minDurationMs> <itemsJson> [crashedId]
// role `crasher`: registers, receives every item, then exits without
// unregistering (a crashed session). role `worker`: waits at the start
// barrier (see testing/workers.ts), registers in the shared folder, then
// receives, ticks, takes, moves, claims and acknowledges random items while
// heartbeating; role `ticker` only ticks and heartbeats. Workers and tickers
// run for at least `minDurationMs` and, with `crashedId`, until that session
// was marked gone and holds no assigned items (at most a scaled deadline, so
// a loaded machine only makes the run longer). Prints one JSON line:
// { name, claimed: string[], seen: number[] } (event seqs it was delivered).

import { openStore } from "../../store/store.ts";
import { scaled, startBarrier } from "../../testing/workers.ts";
import { createDispatcher } from "../dispatcher.ts";
import { DispatchError, type IncomingItem } from "../types.ts";

const [dataDir, instanceId, role, duration, itemsJson, crashedId] =
	process.argv.slice(2);
if (!dataDir || !instanceId || !role || !duration || !itemsJson) {
	throw new Error("bad arguments");
}
const items = JSON.parse(itemsJson) as IncomingItem[];
const ALLOW = { effect: "allow", resultCheck: false } as const;
const pick = <T>(list: readonly T[]): T => {
	const x = list[Math.floor(Math.random() * list.length)];
	if (x === undefined) throw new Error("empty list");
	return x;
};

const store = await openStore({ dataDir });
try {
	const d = createDispatcher({ store, defaultMode: "routed" });
	if (d.mode !== "routed") throw new Error("expected routed mode");
	if (role !== "crasher") await startBarrier();
	/** The crashed session was marked gone and nothing waits on it. */
	const crashHandled = () => {
		if (crashedId === undefined) return true;
		const gone = store.db
			.prepare("SELECT gone_at FROM dispatch_instances WHERE instance_id = ?")
			.get(crashedId);
		if (gone && gone.gone_at === null) return false;
		const held = store.db
			.prepare(
				"SELECT count(*) AS n FROM dispatch_items WHERE assigned_instance = ? AND state = 'assigned'",
			)
			.get(crashedId);
		return Number(held?.n) === 0;
	};
	const seen: number[] = [];
	d.subscribe((e) => seen.push(e.seq));
	const name = d.register({
		instanceId,
		canPrompt: true,
		workspace: { folders: ["/w/shared"] },
	}).displayName;
	const claimed = new Set<string>();
	if (role === "crasher") {
		for (const item of items) d.receive(item, ALLOW);
	} else {
		const start = Date.now();
		const minEnd = start + Number(duration);
		const deadline = start + scaled(45_000);
		while (Date.now() < deadline) {
			if (Date.now() >= minEnd && crashHandled()) break;
			const it = pick(items);
			const thread = {
				senderDeviceId: it.senderDeviceId,
				threadId: it.threadId,
			};
			// A ticker only heartbeats and runs housekeeping.
			const op = role === "ticker" ? 0.4 : Math.random();
			try {
				if (op < 0.3) d.receive(it, ALLOW);
				else if (op < 0.45) d.tick();
				else if (op < 0.6) d.takeItem(instanceId, it);
				else if (op < 0.7) {
					d.moveThreads(
						[thread],
						Math.random() < 0.5 ? { instanceId } : { folder: "/w/shared" },
					);
				} else if (op < 0.8) {
					d.markClaimed(it, instanceId);
					claimed.add(it.itemId);
				} else if (op < 0.9) d.acknowledge(it, instanceId);
				else d.poll();
			} catch (error) {
				if (!(error instanceof DispatchError)) throw error;
			}
			d.heartbeat(instanceId);
			await new Promise((r) => setTimeout(r, 2));
		}
		d.tick();
	}
	console.log(JSON.stringify({ name, claimed: [...claimed], seen }));
} finally {
	store.close();
}
