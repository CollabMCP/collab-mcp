import { randomBytes as nobleRandomBytes } from "@noble/hashes/utils.js";
import { CryptoError } from "./errors.ts";

/** Upper bound for a single randomBytes call (1 MiB); larger requests are a bug. */
const MAX_RANDOM_BYTES = 1024 * 1024;

/** Returns `n` cryptographically secure random bytes (CSPRNG of the platform). */
export function randomBytes(n: number): Uint8Array {
	if (!Number.isSafeInteger(n) || n < 0 || n > MAX_RANDOM_BYTES) {
		throw new CryptoError(
			"invalid_input",
			`randomBytes: n must be an integer in [0, ${MAX_RANDOM_BYTES}]`,
		);
	}
	return nobleRandomBytes(n);
}

/**
 * Compares two byte arrays without an early exit on the first differing byte.
 * Lengths are not secret: arrays of different length return false immediately.
 * Best effort only: JavaScript gives no constant-time guarantee (see spec/crypto.md).
 */
export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
	assertBytes(a, "a");
	assertBytes(b, "b");
	if (a.length !== b.length) return false;
	let diff = 0;
	for (let i = 0; i < a.length; i++) {
		diff |= (a[i] as number) ^ (b[i] as number);
	}
	return diff === 0;
}

export function assertBytes(
	value: unknown,
	name: string,
	length?: number,
): asserts value is Uint8Array {
	if (!(value instanceof Uint8Array)) {
		throw new CryptoError("invalid_input", `${name} must be a Uint8Array`);
	}
	if (length !== undefined && value.length !== length) {
		throw new CryptoError("invalid_input", `${name} must be ${length} bytes`);
	}
}

// Captured at module load so later changes to the global do not affect copies.
const U8 = Uint8Array;

/** Returns a copy backed by its own ArrayBuffer (detaches from caller buffers). */
export function copyBytes(value: Uint8Array): Uint8Array {
	const out = new U8(value.length);
	for (let i = 0; i < value.length; i++) out[i] = value[i] as number;
	return out;
}

/**
 * Best-effort zeroing of a temporary secret buffer. Uses a plain loop instead of
 * `Uint8Array.prototype.fill`, so a replaced prototype method does not see the
 * bytes. This is not a security boundary (see spec/crypto.md section 9).
 */
export function wipe(value: Uint8Array): void {
	for (let i = 0; i < value.length; i++) value[i] = 0;
}

/** Concatenation without prototype method calls (used for secret material). */
export function concatSecret(...parts: Uint8Array[]): Uint8Array {
	let length = 0;
	for (let j = 0; j < parts.length; j++)
		length += (parts[j] as Uint8Array).length;
	const out = new U8(length);
	let offset = 0;
	for (let j = 0; j < parts.length; j++) {
		const p = parts[j] as Uint8Array;
		for (let i = 0; i < p.length; i++) out[offset + i] = p[i] as number;
		offset += p.length;
	}
	return out;
}

const B64URL =
	"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/** RFC 4648 section 5 base64url without padding. */
export function base64UrlEncode(bytes: Uint8Array): string {
	let out = "";
	let i = 0;
	for (; i + 3 <= bytes.length; i += 3) {
		const n =
			((bytes[i] as number) << 16) |
			((bytes[i + 1] as number) << 8) |
			(bytes[i + 2] as number);
		out +=
			B64URL.charAt((n >> 18) & 63) +
			B64URL.charAt((n >> 12) & 63) +
			B64URL.charAt((n >> 6) & 63) +
			B64URL.charAt(n & 63);
	}
	const rest = bytes.length - i;
	if (rest === 1) {
		const n = (bytes[i] as number) << 16;
		out += B64URL.charAt((n >> 18) & 63) + B64URL.charAt((n >> 12) & 63);
	} else if (rest === 2) {
		const n = ((bytes[i] as number) << 16) | ((bytes[i + 1] as number) << 8);
		out +=
			B64URL.charAt((n >> 18) & 63) +
			B64URL.charAt((n >> 12) & 63) +
			B64URL.charAt((n >> 6) & 63);
	}
	return out;
}
