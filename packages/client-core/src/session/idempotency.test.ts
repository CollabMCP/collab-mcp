import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isUuidV7 } from "@collab-mcp/protocol";
import { openStore, type Store } from "../store/store.ts";
import {
	IDEMPOTENCY_SECRET_META_KEY,
	idempotencySecret,
	idFromIdempotencyKey,
	isIdempotencyKey,
} from "./idempotency.ts";

let root: string;
let store: Store;

beforeEach(async () => {
	root = mkdtempSync(join(tmpdir(), "collab-idem-"));
	store = await openStore({ dataDir: join(root, "d") });
});
afterEach(() => {
	store.close();
	rmSync(root, { recursive: true, force: true });
});

describe("idempotency keys", () => {
	test("the same secret, scope and key give the same UUIDv7-shaped id", () => {
		const s = idempotencySecret(store.db);
		const a = idFromIdempotencyKey(s, "message\0dev1", "standup-1");
		expect(isUuidV7(a)).toBe(true);
		expect(idFromIdempotencyKey(s, "message\0dev1", "standup-1")).toBe(a);
		expect(idFromIdempotencyKey(s, "message\0dev2", "standup-1")).not.toBe(a);
		expect(idFromIdempotencyKey(s, "task\0dev1", "standup-1")).not.toBe(a);
		expect(idFromIdempotencyKey(s, "message\0dev1", "standup-2")).not.toBe(a);
	});

	test("the secret is random per device, stored once and not derivable from the key", async () => {
		const s = idempotencySecret(store.db);
		expect(s).toHaveLength(32);
		expect(idempotencySecret(store.db)).toEqual(s);
		// Another process of the device reads the same secret.
		const again = await openStore({ dataDir: join(root, "d") });
		try {
			expect(idempotencySecret(again.db)).toEqual(s);
		} finally {
			again.close();
		}
		const other = await openStore({ dataDir: join(root, "e") });
		try {
			const t = idempotencySecret(other.db);
			expect(t).not.toEqual(s);
			expect(idFromIdempotencyKey(t, "message\0dev1", "k")).not.toBe(
				idFromIdempotencyKey(s, "message\0dev1", "k"),
			);
		} finally {
			other.close();
		}
		// Not the unkeyed hash a server could compute from a guessed key.
		const unkeyed = createHash("sha256")
			.update("collab-mcp idempotency v1\0message\0dev1\0k", "utf8")
			.digest("hex")
			.slice(0, 8);
		expect(idFromIdempotencyKey(s, "message\0dev1", "k").slice(0, 8)).not.toBe(
			unkeyed,
		);
	});

	test("a corrupt stored secret fails closed", () => {
		store.db
			.prepare("INSERT INTO meta (key, value) VALUES (?, ?)")
			.run(IDEMPOTENCY_SECRET_META_KEY, "short");
		expect(() => idempotencySecret(store.db)).toThrow();
	});

	test("keys are 1..128 characters without control characters", () => {
		expect(isIdempotencyKey("a")).toBe(true);
		expect(isIdempotencyKey("x".repeat(128))).toBe(true);
		for (const bad of ["", "x".repeat(129), "a\nb", "a​b", 5]) {
			expect(isIdempotencyKey(bad)).toBe(false);
		}
		const s = idempotencySecret(store.db);
		expect(() => idFromIdempotencyKey(s, "s", "")).toThrow();
		expect(() => idFromIdempotencyKey(new Uint8Array(8), "s", "k")).toThrow();
	});
});
