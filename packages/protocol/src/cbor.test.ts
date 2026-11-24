import { describe, expect, test } from "bun:test";
import {
	CBOR_BYTES_PER_ITEM,
	CBOR_ITEMS_BASE,
	CborError,
	cborItemLimit,
	decodeCanonical,
	encodeCanonical,
	MAX_CBOR_DEPTH,
	MAX_CBOR_ITEMS,
} from "./cbor.ts";
import { fromHex, toHex } from "./envelope-vectors.ts";

function rejectReason(fn: () => unknown): string {
	try {
		fn();
	} catch (error) {
		expect(error).toBeInstanceOf(CborError);
		return (error as CborError).reason;
	}
	throw new Error("expected a CborError");
}

describe("encodeCanonical", () => {
	test("uses shortest forms (RFC 8949 Appendix A examples)", () => {
		const cases: [unknown, string][] = [
			[0, "00"],
			[23, "17"],
			[24, "1818"],
			[100, "1864"],
			[1000, "1903e8"],
			[1000000, "1a000f4240"],
			[1000000000000, "1b000000e8d4a51000"],
			[-1, "20"],
			[-1000, "3903e7"],
			["", "60"],
			["IETF", "6449455446"],
			[String.fromCharCode(0xfc), "62c3bc"],
			["\u{10151}", "64f0908591"],
			[new Uint8Array([1, 2, 3, 4]), "4401020304"],
			[[1, [2, 3], [4, 5]], "8301820203820405"],
			[{ a: 1, b: [2, 3] }, "a26161016162820203"],
			[true, "f5"],
			[false, "f4"],
			[null, "f6"],
		];
		for (const [value, hex] of cases) {
			expect(toHex(encodeCanonical(value))).toBe(hex);
		}
	});

	test("sorts map keys bytewise regardless of insertion order", () => {
		const a = encodeCanonical({ kind: 1, v: 2, from: 3, to: 4, "": 5 });
		const b = encodeCanonical({ "": 5, to: 4, from: 3, v: 2, kind: 1 });
		expect(toHex(a)).toBe(toHex(b));
		// "" < "v" < "to" < "from" < "kind"
		expect(toHex(a)).toBe("a5600561760262746f046466726f6d03646b696e6401");
	});

	test("normalizes -0 to 0", () => {
		expect(toHex(encodeCanonical(-0))).toBe("00");
	});

	test("rejects values outside the data model", () => {
		const bad: unknown[] = [
			1.5,
			Number.NaN,
			Number.POSITIVE_INFINITY,
			2 ** 53,
			undefined,
			{ a: undefined },
			10n,
			Symbol("x"),
			() => 1,
			new Date(0),
			new Map(),
			new Set(),
			new Uint16Array(2),
			new ArrayBuffer(2),
			"\ud800",
			"a\udc00",
			{ "\ud800": 1 },
			JSON.parse('{"__proto__": 1}'),
			// biome-ignore lint/suspicious/noSparseArray: intentional hole
			[1, , 2],
			{ [Symbol("k")]: 1 },
		];
		for (const value of bad) {
			expect(rejectReason(() => encodeCanonical(value))).toBe(
				"unsupported_value",
			);
		}
	});

	test("accepts objects with a null prototype", () => {
		const o = Object.create(null) as Record<string, number>;
		o.a = 1;
		expect(toHex(encodeCanonical(o))).toBe("a1616101");
	});

	test("limits nesting depth (also stops cycles)", () => {
		let ok: unknown = 0;
		for (let i = 0; i < MAX_CBOR_DEPTH; i++) ok = [ok];
		expect(() => encodeCanonical(ok)).not.toThrow();
		expect(rejectReason(() => encodeCanonical([ok]))).toBe("unsupported_value");
		const cycle: unknown[] = [];
		cycle.push(cycle);
		expect(rejectReason(() => encodeCanonical(cycle))).toBe(
			"unsupported_value",
		);
	});
});

describe("decodeCanonical", () => {
	test("round trips the data model", () => {
		const value = {
			n: [0, 1, 23, 24, 255, 256, 65535, 65536, 2 ** 32, -1, -(2 ** 40)],
			s: [
				"",
				"x",
				`gr${String.fromCharCode(0xfc)}e ${String.fromCodePoint(0x1f600)}`,
			],
			b: new Uint8Array([0, 255]),
			x: [true, false, null, [], {}],
			nested: { a: { b: { c: "d" } } },
		};
		const bytes = encodeCanonical(value);
		expect(decodeCanonical(bytes)).toEqual(value);
	});

	test("returns byte strings that do not alias the input", () => {
		const bytes = encodeCanonical([new Uint8Array([1, 2, 3])]);
		const out = decodeCanonical(bytes) as Uint8Array[];
		const first = out[0] as Uint8Array;
		first[0] = 9;
		expect(bytes[2]).toBe(1);
	});

	test("returns plain objects without prototype tricks", () => {
		const out = decodeCanonical(fromHex("a1616101")) as Record<string, number>;
		expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
		expect(out.a).toBe(1);
	});

	const rejected: [string, string, string][] = [
		["empty input", "", "malformed"],
		["trailing bytes", "0000", "malformed"],
		["truncated", "6261", "malformed"],
		["non-shortest uint", "1817", "malformed"],
		["non-shortest uint 16", "190017", "malformed"],
		["non-shortest negint", "3800", "malformed"],
		["non-shortest text length", "780161", "malformed"],
		["non-shortest array length", "980100", "malformed"],
		["indefinite array", "9f01ff", "malformed"],
		["indefinite map", "bf616101ff", "malformed"],
		["indefinite text", "7f6161ff", "malformed"],
		["indefinite bytes", "5f4101ff", "malformed"],
		["unsorted map keys", "a2616201616101", "non_canonical"],
		["longer key first", "a262616101616202", "non_canonical"],
		["duplicate map key", "a2616101616102", "malformed"],
		["integer map key", "a10101", "malformed"],
		["bytes map key", "a1410101", "malformed"],
		["proto map key", "a1695f5f70726f746f5f5f01", "malformed"],
		["float16 integral", "f93c00", "non_canonical"],
		["float16 fractional", "f93e00", "malformed"],
		["float32", "fa47c35000", "non_canonical"],
		["float64", "fb3ff8000000000000", "malformed"],
		["NaN", "f97e00", "malformed"],
		["Infinity", "f97c00", "malformed"],
		["undefined", "f7", "malformed"],
		["simple value 16", "f0", "malformed"],
		["simple value 255", "f8ff", "malformed"],
		["tag 1", "c11a514b67b0", "malformed"],
		["tag 24", "d818420102", "malformed"],
		["bignum tag", "c249010000000000000000", "malformed"],
		["uint above 2^53", "1b0020000000000000", "malformed"],
		["negint below -2^53", "3b0020000000000000", "malformed"],
		["invalid UTF-8", "62c328", "malformed"],
		["lone surrogate in UTF-8", "63eda080", "malformed"],
		["break outside indefinite", "ff", "malformed"],
		["reserved additional info", "1c", "malformed"],
	];
	for (const [name, hex, reason] of rejected) {
		test(`rejects ${name}`, () => {
			expect(rejectReason(() => decodeCanonical(fromHex(hex)))).toBe(reason);
		});
	}

	test("rejects nesting deeper than MAX_CBOR_DEPTH", () => {
		const ok = new Uint8Array(MAX_CBOR_DEPTH + 1).fill(0x81);
		ok[MAX_CBOR_DEPTH] = 0x00;
		expect(() => decodeCanonical(ok)).not.toThrow();
		const deep = new Uint8Array(MAX_CBOR_DEPTH + 2).fill(0x81);
		deep[MAX_CBOR_DEPTH + 1] = 0x00;
		expect(rejectReason(() => decodeCanonical(deep))).toBe("malformed");
	});

	test("rejects pathological nesting without a stack overflow escaping", () => {
		const deep = new Uint8Array(200_001).fill(0x81);
		deep[200_000] = 0x00;
		expect(rejectReason(() => decodeCanonical(deep))).toBe("malformed");
	});

	test("item count: proportional limit and absolute cap", () => {
		expect(cborItemLimit(0)).toBe(CBOR_ITEMS_BASE);
		expect(cborItemLimit(800)).toBe(
			CBOR_ITEMS_BASE + 800 / CBOR_BYTES_PER_ITEM,
		);
		expect(cborItemLimit(100_000_000)).toBe(MAX_CBOR_ITEMS);
		expect(cborItemLimit(100_000_000, 10)).toBe(10);
		// An array of n zeros (24 <= n < 256) is n + 1 items in n + 2 bytes.
		const zeros = (n: number) => {
			const bytes = new Uint8Array(n + 2);
			bytes.set([0x98, n]);
			return bytes;
		};
		// Largest n with n + 1 <= 64 + floor((n + 2) / 8) is 72.
		expect(() => decodeCanonical(zeros(72))).not.toThrow();
		expect(rejectReason(() => decodeCanonical(zeros(73)))).toBe("malformed");
		// Large items are fine: a few big strings in a big input.
		const big = encodeCanonical(["x".repeat(500_000), "y".repeat(500_000)]);
		expect(decodeCanonical(big)).toHaveLength(2);
		expect(rejectReason(() => decodeCanonical(big, { maxItems: 2 }))).toBe(
			"malformed",
		);
		expect(() => decodeCanonical(big, { maxItems: 0 })).toThrow(RangeError);
	});

	test("depth counts the top-level item: 32 nested arrays/maps pass, 33 fail", () => {
		// `levels` one-element arrays around `inner`.
		const nested = (levels: number, inner: number) => {
			const bytes = new Uint8Array(levels + 1).fill(0x81);
			bytes[levels] = inner;
			return bytes;
		};
		expect(() => decodeCanonical(nested(32, 0x00))).not.toThrow();
		expect(() => decodeCanonical(nested(31, 0x80))).not.toThrow();
		expect(rejectReason(() => decodeCanonical(nested(32, 0x80)))).toBe(
			"malformed",
		);
		expect(rejectReason(() => decodeCanonical(nested(32, 0xa0)))).toBe(
			"malformed",
		);
	});

	test("hostile 1 MB inputs are rejected fast and without allocating", () => {
		const size = 1_049_600;
		const hostile = (head: number[], fill: number) => {
			const bytes = new Uint8Array(size).fill(fill);
			bytes.set(head);
			return bytes;
		};
		const n = size - 5;
		const count = [
			0x9a,
			n >>> 24,
			(n >>> 16) & 0xff,
			(n >>> 8) & 0xff,
			n & 0xff,
		];
		// Small, honest counts at every level (255 x 255 x 23 empty arrays), so
		// no single count claim exceeds the cap and the scanner has to walk
		// items until the cap stops it.
		const leaf = [0x97, ...new Array<number>(23).fill(0x80)];
		const middle = [0x98, 0xff];
		for (let i = 0; i < 255; i++) middle.push(...leaf);
		const walk = new Uint8Array(size);
		walk.set([0x98, 0xff]);
		for (let pos = 2; pos < size; pos += middle.length) {
			walk.set(middle.slice(0, size - pos), pos);
		}
		const cases: [string, Uint8Array][] = [
			["1M empty arrays", hostile(count, 0x80)],
			["1M empty maps", hostile(count, 0xa0)],
			["1M empty byte strings", hostile(count, 0x40)],
			["1M zeros", hostile(count, 0x00)],
			["walk to the item cap", walk],
			["deep nesting", hostile([], 0x81)],
			["deep nesting of maps", hostile([], 0xa1)],
			["huge byte string claim", hostile([0x5b, 0, 0, 0, 1, 0, 0, 0, 0], 0)],
			[
				"huge 2^64 text claim",
				hostile([0x7b, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff], 0),
			],
			[
				"huge array claim",
				hostile([0x9b, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff], 0),
			],
			["huge map claim", hostile([0xbb, 0, 0, 0, 1, 0, 0, 0, 0], 0)],
		];
		Bun.gc(true);
		const heapBefore = process.memoryUsage().heapUsed;
		for (const [name, bytes] of cases) {
			const start = performance.now();
			const reason = rejectReason(() => decodeCanonical(bytes));
			const elapsed = performance.now() - start;
			expect([name, reason]).toEqual([name, "malformed"]);
			expect([name, elapsed < 20]).toEqual([name, true]);
		}
		const growth = process.memoryUsage().heapUsed - heapBefore;
		expect(growth).toBeLessThan(16 * 1024 * 1024);
	});

	test("rejects non-Uint8Array input", () => {
		expect(
			rejectReason(() => decodeCanonical("00" as unknown as Uint8Array)),
		).toBe("malformed");
	});
});
