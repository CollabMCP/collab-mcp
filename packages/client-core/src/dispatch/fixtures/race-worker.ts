// Test fixture (not part of the public API): one process of a multi-process
// dispatch race against a shared store. Usage:
//   race-worker.ts <dataDir> <instanceId> <itemsJson>
// `itemsJson` is a list of { item, ask } (ask: the policy says "ask").
// Opens the store, waits at the start barrier (see testing/workers.ts),
// registers its own instance, then receives every item (in its own order)
// and ticks. Prints one JSON line: { fresh: string[] } (items it recorded).

import { openStore } from "../../store/store.ts";
import { startBarrier } from "../../testing/workers.ts";
import { createDispatcher } from "../dispatcher.ts";
import type { IncomingItem } from "../types.ts";

const [dataDir, instanceId, itemsJson] = process.argv.slice(2);
if (!dataDir || !instanceId || !itemsJson) {
	throw new Error("bad arguments");
}
const items = JSON.parse(itemsJson) as { item: IncomingItem; ask: boolean }[];

const store = await openStore({ dataDir });
try {
	const dispatcher = createDispatcher({ store, defaultMode: "routed" });
	// Release all workers at once to maximize contention.
	await startBarrier();
	dispatcher.register({
		instanceId,
		workspace: { folders: [`/w/${instanceId}`] },
	});
	const fresh: string[] = [];
	// Shuffle so workers collide on different items.
	const order = [...items].sort(() => Math.random() - 0.5);
	for (const { item, ask } of order) {
		const policy = {
			effect: ask ? "ask" : "allow",
			resultCheck: false,
		} as const;
		if (!dispatcher.receive(item, policy).duplicate) fresh.push(item.itemId);
		dispatcher.heartbeat(instanceId);
	}
	dispatcher.tick();
	console.log(JSON.stringify({ fresh }));
} finally {
	store.close();
}
