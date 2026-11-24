import { describe, expect, test } from "bun:test";
import { SUMMARY_TAG } from "./compose.ts";
import { createDeviceNotifier } from "./device.ts";
import type { Notifier, NotifyInput, NotifyResult } from "./types.ts";

function fakeNotifier(available = true) {
	const shown: NotifyInput[] = [];
	const notifier: Notifier = {
		backend: "linux",
		available: async () => available,
		notify: async (input): Promise<NotifyResult> => {
			shown.push(input);
			return { status: "sent", backend: "linux" };
		},
	};
	return { notifier, shown };
}

/** In-memory stand-in for the device database: first claim wins. */
function sharedClaims() {
	const claimed = new Set<string>();
	const calls: string[] = [];
	const claim = async (id: string) => {
		calls.push(id);
		if (claimed.has(id)) return false;
		claimed.add(id);
		return true;
	};
	return { claim, calls };
}

/** A manual clock; sleep advances it and records the requested waits. */
function fakeClock() {
	let time = 0;
	const sleeps: number[] = [];
	return {
		now: () => time,
		advance: (ms: number) => {
			time += ms;
		},
		sleep: async (ms: number) => {
			sleeps.push(ms);
			time += ms;
		},
		sleeps,
	};
}

const item: NotifyInput = { id: "msg-1", senderName: "Ada", kind: "message" };
const nth = (i: number): NotifyInput => ({ ...item, id: `msg-${i}` });

describe("createDeviceNotifier", () => {
	test("several processes sharing a device show one notification", async () => {
		const store = sharedClaims();
		const procs = [fakeNotifier(), fakeNotifier(), fakeNotifier()];
		const wrapped = procs.map((p) =>
			createDeviceNotifier({ notifier: p.notifier, claim: store.claim }),
		);
		const results = await Promise.all(wrapped.map((w) => w.notify(item)));
		expect(results.filter((r) => r.status === "sent").length).toBe(1);
		expect(results.filter((r) => r.status === "duplicate").length).toBe(2);
		expect(procs.reduce((n, p) => n + p.shown.length, 0)).toBe(1);
		// A different id is shown again.
		expect((await wrapped[1]?.notify(nth(2)))?.status).toBe("sent");
	});

	test("does not claim when the notifier is unavailable", async () => {
		const store = sharedClaims();
		const n = createDeviceNotifier({
			notifier: fakeNotifier(false).notifier,
			claim: store.claim,
		});
		expect((await n.notify(item)).status).toBe("unavailable");
		expect(store.calls).toEqual([]);
		expect(await n.available()).toBe(false);
	});

	test("claim errors fail closed", async () => {
		const p = fakeNotifier();
		const n = createDeviceNotifier({
			notifier: p.notifier,
			claim: async () => {
				throw new Error("database locked");
			},
		});
		const r = await n.notify(item);
		expect(r.status).toBe("failed");
		expect(r.detail).toContain("database locked");
		expect(p.shown.length).toBe(0);
	});

	test("rejects bad ids and kinds without claiming", async () => {
		const store = sharedClaims();
		const n = createDeviceNotifier({
			notifier: fakeNotifier().notifier,
			claim: store.claim,
		});
		expect((await n.notify({ ...item, id: "" })).status).toBe("invalid");
		expect((await n.notify({ ...item, id: "x".repeat(300) })).status).toBe(
			"invalid",
		);
		const freeText = { id: "m", title: "t", body: "b" } as unknown;
		expect((await n.notify(freeText as NotifyInput)).status).toBe("invalid");
		expect(store.calls).toEqual([]);
	});

	test("a throwing notifier yields a result, not an exception", async () => {
		const notifier: Notifier = {
			backend: "macos",
			available: async () => {
				throw new Error("x");
			},
			notify: async () => {
				throw new Error("y");
			},
		};
		const n = createDeviceNotifier({ notifier, claim: async () => true });
		expect(await n.available()).toBe(false);
		expect((await n.notify(item)).status).toBe("failed");
		const ok: Notifier = { ...notifier, available: async () => true };
		const m = createDeviceNotifier({ notifier: ok, claim: async () => true });
		expect((await m.notify(item)).status).toBe("failed");
	});
});

describe("queue and rate limit", () => {
	/** A notifier whose calls finish only when released; counts concurrency. */
	function slowNotifier() {
		const shown: NotifyInput[] = [];
		const waiting: (() => void)[] = [];
		let active = 0;
		let maxActive = 0;
		const notifier: Notifier = {
			backend: "wsl",
			available: async () => true,
			notify: async (input) => {
				active += 1;
				maxActive = Math.max(maxActive, active);
				shown.push(input);
				await new Promise<void>((resolve) => waiting.push(resolve));
				active -= 1;
				return { status: "sent", backend: "wsl" };
			},
		};
		const releaseAll = async () => {
			for (let i = 0; i < 50 && (waiting.length > 0 || i < 5); i++) {
				waiting.shift()?.();
				await new Promise((r) => setTimeout(r, 0));
			}
		};
		return { notifier, shown, releaseAll, maxActive: () => maxActive };
	}

	test("runs one OS notification at a time", async () => {
		const slow = slowNotifier();
		const n = createDeviceNotifier({
			notifier: slow.notifier,
			claim: sharedClaims().claim,
			rateLimit: { burst: 3, refillMs: 10_000 },
		});
		const results = Promise.all([1, 2, 3].map((i) => n.notify(nth(i))));
		await slow.releaseAll();
		expect((await results).map((r) => r.status)).toEqual([
			"sent",
			"sent",
			"sent",
		]);
		expect(slow.maxActive()).toBe(1);
		expect(slow.shown.map((s) => s.id)).toEqual(["msg-1", "msg-2", "msg-3"]);
	});

	test("folds items over the limit into one summary", async () => {
		const p = fakeNotifier();
		const store = sharedClaims();
		const clock = fakeClock();
		const summaries: NotifyResult[] = [];
		const n = createDeviceNotifier({
			notifier: p.notifier,
			claim: store.claim,
			rateLimit: { burst: 3, refillMs: 10_000 },
			now: clock.now,
			sleep: clock.sleep,
			onSummary: (r) => summaries.push(r),
		});
		const results = await Promise.all(
			[1, 2, 3, 4, 5, 6].map((i) => n.notify(nth(i))),
		);
		expect(results.map((r) => r.status)).toEqual([
			"sent",
			"sent",
			"sent",
			"coalesced",
			"coalesced",
			"coalesced",
		]);
		// Every id was claimed, including the folded ones.
		expect(store.calls).toEqual([
			"msg-1",
			"msg-2",
			"msg-3",
			"msg-4",
			"msg-5",
			"msg-6",
		]);
		// Let the queue wait for the next token and show the summary.
		await new Promise((r) => setTimeout(r, 0));
		expect(clock.sleeps).toEqual([10_000]);
		expect(p.shown.length).toBe(4);
		expect(p.shown[3]).toEqual({
			id: SUMMARY_TAG,
			senderName: "",
			kind: "items",
			count: 3,
		});
		expect(summaries).toEqual([{ status: "sent", backend: "linux" }]);
	});

	test("tokens refill over time", async () => {
		const p = fakeNotifier();
		const clock = fakeClock();
		const n = createDeviceNotifier({
			notifier: p.notifier,
			claim: sharedClaims().claim,
			rateLimit: { burst: 2, refillMs: 1000 },
			now: clock.now,
			sleep: clock.sleep,
		});
		expect((await n.notify(nth(1))).status).toBe("sent");
		expect((await n.notify(nth(2))).status).toBe("sent");
		expect((await n.notify(nth(3))).status).toBe("coalesced");
		await new Promise((r) => setTimeout(r, 0));
		// The summary used the token that refilled after 1 s.
		expect(p.shown.at(-1)?.count).toBe(1);
		clock.advance(5000);
		expect((await n.notify(nth(4))).status).toBe("sent");
		expect((await n.notify(nth(5))).status).toBe("sent");
		expect((await n.notify(nth(6))).status).toBe("coalesced");
	});

	test("items notifications count toward the summary with their count", async () => {
		const p = fakeNotifier();
		const clock = fakeClock();
		const n = createDeviceNotifier({
			notifier: p.notifier,
			claim: sharedClaims().claim,
			rateLimit: { burst: 1, refillMs: 1000 },
			now: clock.now,
			sleep: clock.sleep,
		});
		await Promise.all([
			n.notify(nth(1)),
			n.notify({ ...nth(2), kind: "items", count: 4 }),
			n.notify(nth(3)),
		]);
		await new Promise((r) => setTimeout(r, 0));
		expect(p.shown.at(-1)?.count).toBe(5);
		expect(p.shown.length).toBe(2);
	});

	test("a steady stream cannot starve a pending summary", async () => {
		const p = fakeNotifier();
		const clock = fakeClock();
		let n: ReturnType<typeof createDeviceNotifier> | undefined;
		const late: Promise<NotifyResult>[] = [];
		n = createDeviceNotifier({
			notifier: p.notifier,
			claim: sharedClaims().claim,
			rateLimit: { burst: 1, refillMs: 1000 },
			now: clock.now,
			// A new item arrives while the queue waits for the next token.
			sleep: async (ms) => {
				clock.advance(ms);
				if (late.length === 0 && n) {
					late.push(n.notify(nth(99)));
					await new Promise((r) => setTimeout(r, 0));
				}
			},
		});
		await Promise.all([n.notify(nth(1)), n.notify(nth(2))]);
		await new Promise((r) => setTimeout(r, 0));
		expect((await late[0])?.status).toBe("coalesced");
		expect(p.shown.map((s) => s.count ?? s.id)).toEqual(["msg-1", 2]);
	});

	test("a burst of many items spawns a bounded number of processes", async () => {
		const slow = slowNotifier();
		const clock = fakeClock();
		const n = createDeviceNotifier({
			notifier: slow.notifier,
			claim: sharedClaims().claim,
			rateLimit: { burst: 3, refillMs: 10_000 },
			now: clock.now,
			sleep: clock.sleep,
		});
		const results = Promise.all(
			Array.from({ length: 100 }, (_, i) => n.notify(nth(i))),
		);
		await slow.releaseAll();
		const statuses = (await results).map((r) => r.status);
		await slow.releaseAll();
		expect(statuses.filter((s) => s === "sent").length).toBe(3);
		expect(statuses.filter((s) => s === "coalesced").length).toBe(97);
		expect(slow.maxActive()).toBe(1);
		// Three items plus one summary.
		expect(slow.shown.length).toBe(4);
		expect(slow.shown[3]?.count).toBe(97);
	});
});
