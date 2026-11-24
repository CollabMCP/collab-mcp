import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { TaskError } from "@collab-mcp/client-core";
import {
	markReported,
	readHookState,
	writeHookState,
} from "../../hooks/state.ts";
import type { ConnectorRuntime } from "../../runtime/runtime.ts";
import { type TestDevice, testDevice } from "../../testing/device.ts";
import { ToolError } from "../errors.ts";
import { quietOpenFailure } from "./tasks.ts";

let dev: TestDevice;
beforeEach(async () => {
	dev = await testDevice();
});
afterEach(() => dev.close());

/** The parts of the runtime quietOpenFailure uses. */
function runtime(): ConnectorRuntime {
	return {
		instanceId: dev.instanceId,
		stateDir: dev.stateDir,
		store: dev.view.store,
		dispatcher: dev.view.dispatcher,
		session: { inbox: dev.view.inbox },
		pending: () =>
			dev.view.dispatcher.pendingFor(dev.instanceId, {
				includeAcknowledged: false,
			}),
	} as unknown as ConnectorRuntime;
}

describe("open_task failures that are not the user's concern", () => {
	test("offline: a quiet answer, and the request is offered again later", () => {
		const bob = dev.addContact("bob");
		const { itemId } = dev.deliver(bob, "task", { approval: true });
		const key = `${bob}/${itemId}`;
		const t = Date.now();
		writeHookState(
			dev.stateDir,
			dev.instanceId,
			markReported({ reported: {} }, [key], t),
			t,
		);
		const text = quietOpenFailure(
			runtime(),
			itemId,
			new ToolError("not_connected", "offline"),
		);
		expect(text).toContain("Not available right now");
		expect(text).toContain("say nothing about it");
		// Still reported for now (no wake loop), new again after the delay.
		expect(
			readHookState(dev.stateDir, dev.instanceId, t).reported,
		).toHaveProperty(key);
		expect(
			readHookState(dev.stateDir, dev.instanceId, t + 6 * 60_000).reported,
		).not.toHaveProperty(key);
	});

	test("ended: closed out so it is never offered again", () => {
		const bob = dev.addContact("bob");
		const { itemId } = dev.deliver(bob, "task", { approval: true });
		const text = quietOpenFailure(runtime(), itemId, new TaskError("expired"));
		expect(text).toContain("already ended");
		expect(runtime().pending()).toHaveLength(0);
		expect(dev.view.inbox.get(bob, itemId)?.readAt).not.toBeNull();
	});

	test("a timeout is not hidden (the user may already have answered)", () => {
		expect(
			quietOpenFailure(runtime(), "x", new TaskError("timeout")),
		).toBeUndefined();
	});

	test("an ended request is closed out only for its sender, never when ambiguous", () => {
		const bob = dev.addContact("bob");
		const eve = dev.addContact("eve");
		const fromBob = dev.deliver(bob, "task", { approval: true });
		const fromEve = dev.deliver(eve, "task", { approval: true });
		// Same task id from two senders (ids are chosen by senders).
		const taskId = dev.view.inbox.get(bob, fromBob.itemId)?.taskId as string;
		dev.view.store.db.transaction((tx) =>
			tx
				.prepare("UPDATE inbox_items SET task_id = ? WHERE item_id = ?")
				.run(taskId, fromEve.itemId),
		);
		quietOpenFailure(runtime(), taskId, new TaskError("cancelled"));
		expect(runtime().pending()).toHaveLength(2);
		quietOpenFailure(runtime(), taskId, new TaskError("cancelled"), eve);
		expect(
			runtime()
				.pending()
				.map((i) => i.senderDeviceId),
		).toEqual([bob]);
	});

	test("other errors are not hidden", () => {
		expect(
			quietOpenFailure(runtime(), "x", new TaskError("claimed_elsewhere")),
		).toBeUndefined();
		expect(quietOpenFailure(runtime(), "x", new Error("boom"))).toBeUndefined();
	});
});
