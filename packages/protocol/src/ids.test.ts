import { describe, expect, test } from "bun:test";
import {
	AccountId,
	DeviceId,
	isUuidV7,
	newId,
	TaskId,
	uuidV7Timestamp,
} from "./ids.ts";

describe("newId", () => {
	test("produces canonical UUIDv7", () => {
		for (let i = 0; i < 1000; i++) {
			const id = newId();
			expect(id).toMatch(
				/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
			);
			expect(TaskId.safeParse(id).success).toBe(true);
		}
	});

	test("is strictly increasing and unique", () => {
		const ids = Array.from({ length: 20_000 }, () => newId());
		for (let i = 1; i < ids.length; i++) {
			expect((ids[i - 1] ?? "") < (ids[i] ?? "")).toBe(true);
		}
		expect(new Set(ids).size).toBe(ids.length);
	});

	test("embeds the current time", () => {
		const before = Date.now();
		const ts = uuidV7Timestamp(newId());
		// May run slightly ahead of the clock after counter overflow.
		expect(ts).toBeGreaterThanOrEqual(before);
		expect(ts).toBeLessThan(Date.now() + 1000);
	});

	test("counter overflow within one millisecond advances the timestamp", () => {
		const realNow = Date.now;
		const frozen = realNow() + 10;
		Date.now = () => frozen;
		try {
			// The counter is seeded below 2048 and has 12 bits, so 5000 IDs in
			// one frozen millisecond must overflow it at least once.
			const ids = Array.from({ length: 5000 }, () => newId());
			for (let i = 1; i < ids.length; i++) {
				expect((ids[i - 1] ?? "") < (ids[i] ?? "")).toBe(true);
			}
			const first = uuidV7Timestamp(ids[0] ?? "");
			const last = uuidV7Timestamp(ids[ids.length - 1] ?? "");
			expect(first).toBe(frozen);
			expect(last).toBeGreaterThan(frozen);
			expect(last).toBeLessThanOrEqual(frozen + 3);
		} finally {
			Date.now = realNow;
		}
	});

	test("clock going backwards keeps IDs increasing", () => {
		const realNow = Date.now;
		const t0 = realNow() + 20;
		let now = t0;
		Date.now = () => now;
		try {
			const a = newId();
			now = t0 - 5000;
			const b = newId();
			const c = newId();
			now = t0 + 1;
			const d = newId();
			expect(a < b && b < c && c < d).toBe(true);
			expect(uuidV7Timestamp(b)).toBeGreaterThanOrEqual(t0);
			expect(uuidV7Timestamp(c)).toBeGreaterThanOrEqual(t0);
		} finally {
			Date.now = realNow;
		}
	});

	test("uuidV7Timestamp decodes a known value", () => {
		// RFC 9562 appendix A.6 example.
		expect(uuidV7Timestamp("017f22e2-79b0-7cc3-98c4-dc0c0c07398f")).toBe(
			0x017f22e279b0,
		);
		expect(() => uuidV7Timestamp("not-a-uuid")).toThrow();
	});
});

describe("UUIDv7 validation", () => {
	test.each([
		["017f22e2-79b0-7cc3-98c4-dc0c0c07398f", true],
		["017F22E2-79B0-7CC3-98C4-DC0C0C07398F", false], // uppercase not canonical
		["017f22e2-79b0-4cc3-98c4-dc0c0c07398f", false], // version 4
		["017f22e2-79b0-7cc3-c8c4-dc0c0c07398f", false], // wrong variant
		["017f22e279b07cc398c4dc0c0c07398f", false], // no hyphens
		["", false],
	])("%s -> %p", (value, ok) => {
		expect(isUuidV7(value)).toBe(ok);
	});
});

describe("DeviceId", () => {
	test.each([
		["AAAAAAAAAAAAAAAAAAAAAA", true],
		["abcdefghij_-0123456789w", false], // 23 chars
		["abcdefghij_-012345678w", true],
		["abcdefghij_-012345678B", false], // non-canonical trailing bits
		["abcdefghij+/012345678A", false], // not base64url
		["abcdefghij_-012345678A=", false], // padding
		["", false],
	])("%s -> %p", (value, ok) => {
		expect(DeviceId.safeParse(value).success).toBe(ok);
	});
});

describe("AccountId", () => {
	test.each([
		["acct_123", true],
		["a:b.c-d", true],
		["", false],
		["a".repeat(129), false],
		["has space", false],
		["slash/no", false],
	])("%s -> %p", (value, ok) => {
		expect(AccountId.safeParse(value).success).toBe(ok);
	});
});
