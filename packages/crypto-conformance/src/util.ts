// Test helpers shared by the conformance suite and the differential tests.

import { readFileSync } from "node:fs";

export function h(hex: string): Uint8Array {
	if (hex.length % 2 !== 0 || /[^0-9a-f]/.test(hex)) {
		throw new Error("invalid hex");
	}
	const out = new Uint8Array(hex.length / 2);
	for (let i = 0; i < out.length; i++) {
		out[i] = Number.parseInt(hex.slice(2 * i, 2 * i + 2), 16);
	}
	return out;
}

export function toHex(bytes: Uint8Array): string {
	let out = "";
	for (const b of bytes) out += b.toString(16).padStart(2, "0");
	return out;
}

export function utf8(text: string): Uint8Array {
	return new TextEncoder().encode(text);
}

export function concat(...parts: Uint8Array[]): Uint8Array {
	const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
	let offset = 0;
	for (const p of parts) {
		out.set(p, offset);
		offset += p.length;
	}
	return out;
}

/** Bytes start, start+1, ..., start+length-1 (mod 256). */
export function sequence(start: number, length: number): Uint8Array {
	const out = new Uint8Array(length);
	for (let i = 0; i < length; i++) out[i] = (start + i) & 0xff;
	return out;
}

/** Loads spec/test-vectors/<name>. */
// biome-ignore lint/suspicious/noExplicitAny: test vectors are untyped JSON
export function vectors(name: string): any {
	return JSON.parse(
		readFileSync(
			new URL(`../../../spec/test-vectors/${name}`, import.meta.url),
			"utf8",
		),
	);
}

/** LEB128 length prefix as in draft-irtf-cfrg-cpace (independent of both implementations). */
export function prependLen(data: Uint8Array): Uint8Array {
	const prefix: number[] = [];
	let n = data.length;
	do {
		const low = n & 0x7f;
		n >>>= 7;
		prefix.push(n === 0 ? low : low | 0x80);
	} while (n !== 0);
	return concat(Uint8Array.from(prefix), data);
}

export function lvCat(...parts: Uint8Array[]): Uint8Array {
	return concat(...parts.map(prependLen));
}

/** The group order L of edwards25519 / ristretto255, little-endian. */
export const GROUP_ORDER_LE = h(
	"edd3f55c1a631258d69cf7a2def9de1400000000000000000000000000000010",
);

/**
 * Little-endian u-coordinates of low-order points on Curve25519 (RFC 7748
 * section 6.1 and the libsodium blocklist: 0, 1, p - 1 and the two order-8
 * points), non-canonical encodings of 0 and 1 (u = p, u = p + 1), and
 * encodings of 0 and 1 with the ignored top bit set.
 */
export const LOW_ORDER_U = [
	"0000000000000000000000000000000000000000000000000000000000000000",
	"0100000000000000000000000000000000000000000000000000000000000000",
	"ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
	"e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800",
	"5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157",
	"edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
	"eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
	"0000000000000000000000000000000000000000000000000000000000000080",
	"0100000000000000000000000000000000000000000000000000000000000080",
];

/**
 * Encodings of edwards25519 points that matter for strict verification: the 8
 * small-order points (canonical), and non-canonical encodings (y >= p, or
 * x = 0 with the sign bit set).
 */
export const SPECIAL_EDWARDS = [
	"0100000000000000000000000000000000000000000000000000000000000000",
	"ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
	"0000000000000000000000000000000000000000000000000000000000000080",
	"0000000000000000000000000000000000000000000000000000000000000000",
	"c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a",
	"c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03fa",
	"26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05",
	"26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc85",
	"edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
	"eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
	"edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
	"0100000000000000000000000000000000000000000000000000000000000080",
	"ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
	"ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
	"ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
];

/**
 * Deterministic pseudo-random generator for the differential tests (xoshiro128**
 * seeded with splitmix32). NOT cryptographic: it only chooses test inputs, so a
 * failing run can be reproduced from its seed.
 */
export class TestRandom {
	readonly seed: number;
	readonly #s: Uint32Array;

	constructor(seed: number) {
		this.seed = seed >>> 0;
		this.#s = new Uint32Array(4);
		let x = this.seed;
		for (let i = 0; i < 4; i++) {
			x = (x + 0x9e3779b9) >>> 0;
			let z = x;
			z = Math.imul(z ^ (z >>> 16), 0x85ebca6b);
			z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35);
			this.#s[i] = (z ^ (z >>> 16)) >>> 0;
		}
	}

	u32(): number {
		const s = this.#s;
		const s1 = s[1] as number;
		const r = Math.imul(s1, 5);
		const result = Math.imul((r << 7) | (r >>> 25), 9) >>> 0;
		const t = s1 << 9;
		s[2] = (s[2] as number) ^ (s[0] as number);
		s[3] = (s[3] as number) ^ s1;
		s[1] = s1 ^ (s[2] as number);
		s[0] = (s[0] as number) ^ (s[3] as number);
		s[2] = (s[2] as number) ^ t;
		const s3 = s[3] as number;
		s[3] = (s3 << 11) | (s3 >>> 21);
		return result;
	}

	/** Uniform integer in [0, n). */
	int(n: number): number {
		return this.u32() % n;
	}

	bool(): boolean {
		return (this.u32() & 1) === 1;
	}

	bytes(length: number): Uint8Array {
		const out = new Uint8Array(length);
		for (let i = 0; i < length; i++) out[i] = this.u32() & 0xff;
		return out;
	}

	pick<T>(items: readonly T[]): T {
		if (items.length === 0) throw new Error("pick from empty list");
		return items[this.int(items.length)] as T;
	}
}

/**
 * Seed of the differential tests: fixed by default so CI is reproducible; set
 * COLLAB_CRYPTO_CONFORMANCE_SEED to explore other inputs ("random" for a fresh one).
 */
export function differentialSeed(): number {
	const raw = process.env.COLLAB_CRYPTO_CONFORMANCE_SEED;
	if (raw === undefined || raw === "") return 0x636f6c6c;
	if (raw === "random") return (Math.random() * 2 ** 32) >>> 0;
	const seed = Number(raw);
	if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) {
		throw new Error("COLLAB_CRYPTO_CONFORMANCE_SEED must be a 32-bit integer");
	}
	return seed;
}

/** Iteration count multiplier (COLLAB_CRYPTO_CONFORMANCE_ITERATIONS, default 1). */
export function iterations(base: number): number {
	const raw = process.env.COLLAB_CRYPTO_CONFORMANCE_ITERATIONS;
	const scale = raw === undefined || raw === "" ? 1 : Number(raw);
	if (!Number.isFinite(scale) || scale <= 0) {
		throw new Error("COLLAB_CRYPTO_CONFORMANCE_ITERATIONS must be positive");
	}
	return Math.max(1, Math.round(base * scale));
}
