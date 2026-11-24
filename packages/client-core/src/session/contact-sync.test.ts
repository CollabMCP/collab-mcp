import { describe, expect, test } from "bun:test";
import { createContactSyncScheduler } from "./contact-sync.ts";

/** A fake contact list request: each call waits until released by the test. */
function fakeServer() {
	const calls: { release: () => void }[] = [];
	let version = 0;
	const run = () =>
		new Promise<number>((resolve) => {
			// The list a request reads is the one current when it starts.
			const seen = version;
			calls.push({ release: () => resolve(seen) });
		});
	return {
		calls,
		run,
		change() {
			version++;
		},
	};
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("contact sync scheduler", () => {
	test("a notice during an in-flight sync schedules exactly one follow-up", async () => {
		const server = fakeServer();
		let t = 0;
		const s = createContactSyncScheduler({
			run: server.run,
			now: () => t,
			intervalMs: 2000,
			onError: () => {},
		});
		const stale = s.sync();
		expect(server.calls).toHaveLength(1);
		// The removal is committed after the first request read the list.
		server.change();
		s.notice();
		t += 5000;
		s.notice();
		// Joining callers share the queued follow-up instead of adding more.
		const fresh = s.fresh();
		expect(server.calls).toHaveLength(1);
		server.calls[0]?.release();
		expect(await stale).toBe(0);
		await tick();
		expect(server.calls).toHaveLength(2);
		server.calls[1]?.release();
		expect(await fresh).toBe(1);
		await tick();
		expect(server.calls).toHaveLength(2);
		s.close();
	});

	test("fresh waits for a sync that starts after it, even if the running one fails", async () => {
		let n = 0;
		const s = createContactSyncScheduler({
			run: async () => {
				n++;
				if (n === 1) throw new Error("boom");
				return n;
			},
			now: () => 0,
			intervalMs: 2000,
			onError: () => {},
		});
		const first = s.sync();
		const fresh = s.fresh();
		await expect(first).rejects.toThrow("boom");
		expect(await fresh).toBe(2);
		// Nothing in flight: fresh starts a sync at once.
		expect(await s.fresh()).toBe(3);
		s.close();
	});

	test("notices are throttled to one sync per interval", async () => {
		const server = fakeServer();
		let t = 10_000;
		const s = createContactSyncScheduler({
			run: server.run,
			now: () => t,
			intervalMs: 40,
			onError: () => {},
		});
		s.notice();
		expect(server.calls).toHaveLength(1);
		server.calls[0]?.release();
		await tick();
		// Within the window: one sync later, however many notices arrive.
		t += 10;
		s.notice();
		s.notice();
		s.notice();
		expect(server.calls).toHaveLength(1);
		t += 30;
		await new Promise((r) => setTimeout(r, 80));
		expect(server.calls).toHaveLength(2);
		server.calls[1]?.release();
		await tick();
		expect(server.calls).toHaveLength(2);
		s.close();
	});

	test("close cancels a pending notice sync", async () => {
		const server = fakeServer();
		const s = createContactSyncScheduler({
			run: server.run,
			now: () => 0,
			intervalMs: 20,
			onError: () => {},
		});
		s.notice();
		server.calls[0]?.release();
		s.notice();
		s.close();
		await new Promise((r) => setTimeout(r, 50));
		expect(server.calls).toHaveLength(1);
	});
});
