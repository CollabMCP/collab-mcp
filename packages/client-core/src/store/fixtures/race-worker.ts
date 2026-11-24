// Test fixture (not part of the public API): one process of a multi-process
// race against a shared store. Usage:
//   race-worker.ts <dataDir> device
//   race-worker.ts <dataDir> claim <id>...
// Waits at the start barrier (see testing/workers.ts), then prints one JSON
// line with the outcome.

import { createKeystore } from "../../keystore/keystore.ts";
import { startBarrier } from "../../testing/workers.ts";
import { openDevice } from "../device.ts";
import { createNotificationClaim } from "../notify-claim.ts";
import { openStore } from "../store.ts";

const [dataDir, mode, ...ids] = process.argv.slice(2);
if (!dataDir || !mode) throw new Error("bad arguments");

// Release all workers at once to maximize contention.
await startBarrier();

const store = await openStore({ dataDir });
try {
	if (mode === "device") {
		const keystore = createKeystore({ dataDir: store.dataDir, fileOnly: true });
		const device = await openDevice(store, keystore);
		console.log(
			JSON.stringify({
				deviceId: device.deviceId,
				created: device.created,
				driver: store.db.driver,
			}),
		);
	} else if (mode === "claim") {
		const claim = createNotificationClaim(store);
		const won: string[] = [];
		for (const id of ids) if (await claim(id)) won.push(id);
		console.log(JSON.stringify({ won }));
	} else {
		throw new Error(`unknown mode ${mode}`);
	}
} finally {
	store.close();
}
