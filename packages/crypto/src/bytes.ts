import { CryptoError, callCrypto } from "./errors.ts";
import { raw } from "./wasm.ts";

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
	return callCrypto(() => raw.randomBytes(n));
}

/**
 * Compares two byte arrays in constant time (in WebAssembly, with the `subtle`
 * crate). Lengths are not secret: arrays of different length return false
 * immediately.
 */
export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
	assertBytes(a, "a");
	assertBytes(b, "b");
	if (a.length !== b.length) return false;
	return raw.constantTimeEqual(a, b);
}

// ---- module-internal (not exported from index.ts) ----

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

/**
 * The byte-array test of the CPace module of the TypeScript implementation
 * (`isBytes` of @noble/hashes): a Uint8Array, or an ArrayBuffer view that calls
 * itself one (cross-realm arrays).
 */
export function isBytes(value: unknown): value is Uint8Array {
	return (
		value instanceof Uint8Array ||
		(ArrayBuffer.isView(value) &&
			value.constructor.name === "Uint8Array" &&
			"BYTES_PER_ELEMENT" in value &&
			value.BYTES_PER_ELEMENT === 1)
	);
}
