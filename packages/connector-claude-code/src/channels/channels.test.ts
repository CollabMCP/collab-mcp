import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { newId } from "@collab-mcp/protocol";
import { SECRET, type TestDevice, testDevice } from "../fixtures/device.ts";
import {
	CHANNEL_INSTRUCTIONS,
	CHANNEL_NOTIFICATION,
	type ChannelServer,
	channelEventFor,
	channelsEnabled,
	enableChannels,
} from "./index.ts";

let dev: TestDevice;
beforeEach(async () => {
	dev = await testDevice();
});
afterEach(() => dev.close());

function fakeServer() {
	const capabilities: unknown[] = [];
	const sent: { method: string; params?: Record<string, unknown> }[] = [];
	const server: ChannelServer = {
		registerCapabilities: (c) => {
			capabilities.push(c);
		},
		notification: async (n) => {
			sent.push(n);
		},
	};
	return { server, capabilities, sent };
}

describe("channels", () => {
	test("off unless COLLAB_CHANNELS=1: no capability, no events", () => {
		const f = fakeServer();
		expect(channelsEnabled({})).toBe(false);
		expect(channelsEnabled({ COLLAB_CHANNELS: "true" })).toBe(false);
		const handle = enableChannels(
			f.server,
			{ instanceId: () => dev.instanceId, dispatcher: dev.view.dispatcher },
			{ env: {} },
		);
		expect(handle).toBeUndefined();
		dev.deliver(dev.addContact("bob"), "message");
		expect(f.capabilities).toEqual([]);
		expect(f.sent).toEqual([]);
	});

	test("declares claude/channel and pushes metadata for items of this instance", async () => {
		const f = fakeServer();
		const handle = enableChannels(
			{ server: f.server },
			{
				instanceId: () => dev.instanceId,
				dispatcher: dev.view.dispatcher,
				contacts: dev.view.contacts,
			},
			{ env: { COLLAB_CHANNELS: "1" } },
		);
		expect(handle).toBeDefined();
		expect(f.capabilities).toEqual([
			{ experimental: { "claude/channel": {} } },
		]);
		const bob = dev.addContact("bob");
		const { itemId } = dev.deliver(bob, "task", { approval: true });
		await Promise.resolve();
		expect(f.sent).toHaveLength(1);
		const n = f.sent[0];
		expect(n?.method).toBe(CHANNEL_NOTIFICATION);
		const params = n?.params as {
			content: string;
			meta: Record<string, string>;
		};
		expect(params.meta).toEqual({
			kind: "task",
			item_id: itemId,
			needs_approval: "true",
		});
		for (const key of Object.keys(params.meta)) {
			expect(key).toMatch(/^[A-Za-z0-9_]+$/);
		}
		expect(params.content).toContain(
			"collab: a new task (waiting for approval) arrived for this session.",
		);
		expect(params.content).toContain(
			'| "bob": 1 task (1 waiting for approval)',
		);
		expect(params.content).toContain("----- end of untrusted data -----");
		expect(JSON.stringify(n)).not.toContain(SECRET);
		// A task request goes straight to the approval dialog.
		expect(params.content).toContain(
			"call open_task for each one listed below, with no comment",
		);
		expect(params.content).toContain("- task request: item=");
		expect(CHANNEL_INSTRUCTIONS).toContain(
			"without asking the user whether to look at it",
		);
		expect(CHANNEL_INSTRUCTIONS).toContain(
			"never reply or answer for the user",
		);

		// Moving the item to another instance is not pushed here.
		const other = newId();
		dev.view.dispatcher.register({
			instanceId: other,
			canPrompt: true,
			workspace: { folders: [dev.root] },
		});
		const d = dev.view.dispatcher;
		if (d.mode !== "routed") throw new Error("expected routed mode");
		d.takeItem(other, { senderDeviceId: bob, itemId });
		expect(f.sent).toHaveLength(1);
		// Taken back: pushed once, not again on repeats.
		d.takeItem(dev.instanceId, { senderDeviceId: bob, itemId });
		await Promise.resolve();
		expect(f.sent).toHaveLength(1);
		// Closing stops pushes.
		handle?.close();
		dev.deliver(bob, "message");
		await Promise.resolve();
		expect(f.sent).toHaveLength(1);
	});

	test("another instance's event produces nothing", () => {
		const runtime = {
			instanceId: () => dev.instanceId,
			dispatcher: dev.view.dispatcher,
		};
		const bob = dev.addContact("bob");
		const { itemId } = dev.deliver(bob, "message");
		const event = {
			seq: 1,
			type: "assigned" as const,
			at: 0,
			itemId,
			senderDeviceId: bob,
			threadId: null,
			instanceId: "someone-else",
			previousInstanceId: null,
			rule: null,
			explanation: "",
			reason: null,
			note: null,
			origin: "local" as const,
		};
		expect(channelEventFor(event, runtime)).toBeUndefined();
		expect(
			channelEventFor({ ...event, instanceId: dev.instanceId }, runtime)?.meta
				.kind,
		).toBe("message");
		expect(
			channelEventFor(
				{ ...event, instanceId: dev.instanceId },
				{
					...runtime,
					instanceId: () => undefined,
				},
			),
		).toBeUndefined();

		// Claimed by a hook or the watcher already: not announced again.
		expect(
			channelEventFor(
				{ ...event, instanceId: dev.instanceId },
				{ ...runtime, claim: () => false },
			),
		).toBeUndefined();
	});

	test("a failing push is reported, never thrown into the dispatcher", async () => {
		const errors: unknown[] = [];
		enableChannels(
			{
				registerCapabilities: () => {},
				notification: async () => {
					throw new Error("transport closed");
				},
			},
			{
				instanceId: () => dev.instanceId,
				dispatcher: dev.view.dispatcher,
				onError: (e) => errors.push(e),
			},
			{ env: { COLLAB_CHANNELS: "1" } },
		);
		expect(() => dev.deliver(dev.addContact("bob"), "message")).not.toThrow();
		await new Promise((r) => setTimeout(r, 0));
		expect(errors).toHaveLength(1);
	});
});
