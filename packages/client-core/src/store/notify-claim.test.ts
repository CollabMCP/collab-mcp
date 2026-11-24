import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDeviceNotifier } from "../notify/device.ts";
import type { Notifier } from "../notify/types.ts";
import {
	createNotificationClaim,
	pruneNotificationClaims,
} from "./notify-claim.ts";
import { openStore, type Store } from "./store.ts";

let root: string;
let stores: Store[];
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "collab-claim-"));
	stores = [];
});
afterEach(() => {
	for (const s of stores) s.close();
	rmSync(root, { recursive: true, force: true });
});

async function open(): Promise<Store> {
	const s = await openStore({ dataDir: join(root, "d") });
	stores.push(s);
	return s;
}

test("first claim wins, later ones lose, across connections", async () => {
	const a = createNotificationClaim(await open());
	const b = createNotificationClaim(await open());
	expect(await a("m1")).toBe(true);
	expect(await b("m1")).toBe(false);
	expect(await a("m1")).toBe(false);
	expect(await b("m2")).toBe(true);
});

test("invalid ids are rejected", async () => {
	const claim = createNotificationClaim(await open());
	await expect(claim("")).rejects.toThrow();
	await expect(claim("x".repeat(257))).rejects.toThrow();
});

test("old rows are pruned", async () => {
	const store = await open();
	let now = 1_000_000;
	const claim = createNotificationClaim(store, {
		retentionMs: 1000,
		now: () => now,
	});
	expect(await claim("old")).toBe(true);
	now += 2 * 60 * 60 * 1000; // past retention and the prune interval
	expect(await claim("new")).toBe(true);
	const ids = store.db
		.prepare("SELECT id FROM notifications_sent ORDER BY id")
		.all()
		.map((r) => r.id);
	expect(ids).toEqual(["new"]);
	expect(pruneNotificationClaims(store, now + 1)).toBe(1);
});

test("plugs into createDeviceNotifier", async () => {
	const shown: string[] = [];
	const fake: Notifier = {
		backend: "linux",
		available: async () => true,
		notify: async (input) => {
			shown.push(input.id);
			return { status: "sent", backend: "linux" };
		},
	};
	const n1 = createDeviceNotifier({
		notifier: fake,
		claim: createNotificationClaim(await open()),
	});
	const n2 = createDeviceNotifier({
		notifier: fake,
		claim: createNotificationClaim(await open()),
	});
	const input = { id: "task-1", senderName: "bob", kind: "task" as const };
	expect((await n1.notify(input)).status).toBe("sent");
	expect((await n2.notify(input)).status).toBe("duplicate");
	expect(shown).toEqual(["task-1"]);
});
