import { afterEach, expect, test } from "bun:test";
import { type TestDevice, testDevice } from "../testing/device.ts";
import { claimNewItems, newItemsFor } from "./pending.ts";

let dev: TestDevice | undefined;
afterEach(() => {
	dev?.close();
	dev = undefined;
});

test("signals never wake a session; they come with its next turn", async () => {
	dev = await testDevice();
	const bob = dev.addContact("bob");
	const message = dev.deliver(bob, "message");
	const signal = dev.deliver(bob, "signal");
	const now = dev.clock.t;
	const all = newItemsFor(dev.view, dev.instanceId, { now });
	expect(all.items.map((i) => [i.itemId, i.kind]).sort()).toEqual(
		[
			[message.itemId, "message"],
			[signal.itemId, "signal"],
		].sort(),
	);
	// A watcher (wake) claims the message only.
	const woke = claimNewItems(dev.view, dev.instanceId, { now, wake: true });
	expect(woke.map((i) => i.kind)).toEqual(["message"]);
	// The next turn (a hook) still gets the signal.
	const turn = claimNewItems(dev.view, dev.instanceId, { now });
	expect(turn.map((i) => [i.itemId, i.kind])).toEqual([
		[signal.itemId, "signal"],
	]);
});
