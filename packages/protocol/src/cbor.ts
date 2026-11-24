import { decode, encode, rfc8949EncodeOptions } from "cborg";

/**
 * Deterministic CBOR (RFC 8949 section 4.2.1, core deterministic encoding) for
 * signed and encrypted envelopes. See spec/envelopes.md section 2.
 *
 * Data model (everything else is rejected on encode and on decode):
 * - unsigned and negative integers in the JavaScript safe integer range
 * - byte strings (Uint8Array), text strings (valid UTF-8 / well-formed UTF-16)
 * - arrays, maps with text string keys
 * - true, false, null
 *
 * Not allowed: floats, undefined, other simple values, tags, indefinite
 * lengths, big integers, non-text map keys, the map key "__proto__".
 */
export type CborValue =
	| null
	| boolean
	| number
	| string
	| Uint8Array
	| readonly CborValue[]
	| { readonly [key: string]: CborValue };

/**
 * Maximum number of nested arrays/maps, including the top-level item: 32
 * nested arrays are accepted, 33 are rejected.
 */
export const MAX_CBOR_DEPTH = 32;

/**
 * Absolute cap on the number of data items in one decoded value. v1 headers
 * and payloads have at most about 120 items (50 hint file paths); the cap
 * bounds the decoder's object graph to a few MB whatever the input size.
 */
export const MAX_CBOR_ITEMS = 4096;
/**
 * Proportional cap: at most CBOR_ITEMS_BASE + floor(length / CBOR_BYTES_PER_ITEM)
 * data items (and never more than the absolute cap). Our structures (headers,
 * payloads) have few, mostly large items; inputs made of many tiny items are
 * only useful to amplify decoder memory.
 */
export const CBOR_ITEMS_BASE = 64;
export const CBOR_BYTES_PER_ITEM = 8;

export interface DecodeCanonicalOptions {
	/** Lowers (never raises) the absolute item cap MAX_CBOR_ITEMS. */
	maxItems?: number;
}

export type CborErrorReason =
	/** The value cannot be represented in our data model (encode side). */
	| "unsupported_value"
	/** The bytes are not valid CBOR, or use a feature outside the data model. */
	| "malformed"
	/** Valid CBOR in the data model, but not in deterministic encoding. */
	| "non_canonical";

export class CborError extends Error {
	readonly reason: CborErrorReason;

	constructor(reason: CborErrorReason, message: string) {
		super(message);
		this.name = "CborError";
		this.reason = reason;
	}
}

const DECODE_OPTIONS = {
	strict: true,
	allowIndefinite: false,
	allowUndefined: false,
	allowNaN: false,
	allowInfinity: false,
	allowBigInt: false,
	rejectDuplicateMapKeys: true,
	rejectInvalidUtf8: true,
	useMaps: true,
	// No tag decoders: any tag is rejected.
	tags: [],
} as const;

const LONE_SURROGATE =
	/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function isPlainObject(value: object): boolean {
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

function checkKey(key: string, fail: (message: string) => never): void {
	if (key === "__proto__") fail("map key __proto__ is not allowed");
	if (LONE_SURROGATE.test(key)) fail("map key is not well-formed UTF-16");
}

/** Validates a value for encoding; returns a copy with -0 normalized to 0. */
function prepare(value: unknown, depth: number): CborValue {
	const fail = (message: string): never => {
		throw new CborError("unsupported_value", message);
	};
	if (value === null || typeof value === "boolean") return value;
	if (typeof value === "number") {
		if (!Number.isSafeInteger(value)) {
			fail("only safe integers are supported (no floats)");
		}
		return value === 0 ? 0 : value;
	}
	if (typeof value === "string") {
		if (LONE_SURROGATE.test(value)) fail("string is not well-formed UTF-16");
		return value;
	}
	if (value instanceof Uint8Array) return value;
	if (typeof value !== "object") {
		return fail(`unsupported type ${typeof value}`);
	}
	if (depth >= MAX_CBOR_DEPTH) fail("nesting too deep");
	if (Array.isArray(value)) {
		const out: CborValue[] = [];
		for (let i = 0; i < value.length; i++) {
			if (!(i in value)) fail("sparse arrays are not supported");
			out.push(prepare(value[i], depth + 1));
		}
		return out;
	}
	if (!isPlainObject(value)) fail("only plain objects are supported");
	if (Object.getOwnPropertySymbols(value).length > 0) {
		fail("symbol keys are not supported");
	}
	const out: Record<string, CborValue> = {};
	for (const [key, item] of Object.entries(value)) {
		checkKey(key, fail);
		out[key] = prepare(item, depth + 1);
	}
	return out;
}

/**
 * Encodes `value` in deterministic CBOR (shortest integer and length forms,
 * definite lengths, map keys sorted bytewise by their encoding). Throws
 * CborError("unsupported_value") for values outside the data model.
 */
export function encodeCanonical(value: unknown): Uint8Array {
	const prepared = prepare(value, 0);
	try {
		return encode(prepared, rfc8949EncodeOptions);
	} catch {
		throw new CborError("unsupported_value", "CBOR encoding failed");
	}
}

/** Converts decoder output (Maps for CBOR maps) into the CborValue model. */
function fromDecoded(value: unknown, depth: number): CborValue {
	const fail = (message: string): never => {
		throw new CborError("malformed", message);
	};
	if (
		value === null ||
		typeof value === "boolean" ||
		typeof value === "string"
	) {
		return value;
	}
	if (value instanceof Uint8Array) return new Uint8Array(value);
	if (typeof value === "number") {
		// Floats with an integral value are caught by the re-encoding check.
		if (!Number.isSafeInteger(value)) fail("floats are not supported");
		return value;
	}
	if (typeof value !== "object") return fail("unsupported item");
	if (depth >= MAX_CBOR_DEPTH) fail("nesting too deep");
	if (Array.isArray(value)) {
		return value.map((item) => fromDecoded(item, depth + 1));
	}
	if (value instanceof Map) {
		const out: Record<string, CborValue> = {};
		for (const [key, item] of value) {
			if (typeof key !== "string") fail("map keys must be text strings");
			checkKey(key, fail);
			out[key] = fromDecoded(item, depth + 1);
		}
		return out;
	}
	return fail("unsupported item");
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
	return true;
}

/** Upper bound on the number of data items allowed for an input of `length` bytes. */
export function cborItemLimit(
	length: number,
	maxItems = MAX_CBOR_ITEMS,
): number {
	return Math.min(
		maxItems,
		MAX_CBOR_ITEMS,
		CBOR_ITEMS_BASE + Math.floor(length / CBOR_BYTES_PER_ITEM),
	);
}

function malformed(message: string): never {
	throw new CborError("malformed", message);
}

/**
 * Allocation-free pre-scan over the CBOR heads, run before the generic decoder
 * builds anything. Enforces: exactly one complete item and no trailing bytes,
 * byte/text string lengths and element counts within the remaining input,
 * nesting depth <= MAX_CBOR_DEPTH, total item count <= `limit`, no indefinite
 * lengths, no tags, no reserved additional info. Time is O(min(items, limit))
 * and the only state is a stack of at most MAX_CBOR_DEPTH counters.
 * Value-level rules (shortest forms, floats, UTF-8, key order) are left to the
 * decoder and the re-encoding check.
 */
function prescan(bytes: Uint8Array, limit: number): void {
	const fail: (message: string) => never = malformed;
	const length = bytes.length;
	// remaining[d] = items still expected in the open container at depth d.
	const remaining: number[] = [];
	let pos = 0;
	let items = 0;
	do {
		if (pos >= length) fail("truncated CBOR");
		const initial = bytes[pos] as number;
		pos++;
		const major = initial >> 5;
		const info = initial & 0x1f;
		let arg: number;
		if (info < 24) {
			arg = info;
		} else if (info <= 27) {
			const size = 1 << (info - 24);
			if (pos + size > length) fail("truncated CBOR");
			arg = 0;
			for (let i = 0; i < size; i++)
				arg = arg * 256 + (bytes[pos + i] as number);
			pos += size;
		} else {
			// 28-30 reserved, 31 indefinite length or break.
			fail("indefinite length, break or reserved additional info");
		}
		items++;
		if (items > limit) fail("too many CBOR items");
		if (remaining.length > 0) {
			remaining[remaining.length - 1] = (remaining.at(-1) as number) - 1;
		}
		if (major === 2 || major === 3) {
			if (arg > length - pos) fail("string length beyond input");
			pos += arg;
		} else if (major === 4 || major === 5) {
			const children = major === 5 ? arg * 2 : arg;
			// Every child needs at least one byte and counts as one item.
			if (children > length - pos || items + children > limit) {
				fail("container count beyond input or item limit");
			}
			// This container is nested in remaining.length open containers.
			if (remaining.length + 1 > MAX_CBOR_DEPTH) fail("nesting too deep");
			if (children > 0) remaining.push(children);
		} else if (major === 6) {
			fail("tags are not supported");
		}
		// major 0, 1, 7: head only (floats and simple values are rejected later).
		while (remaining.length > 0 && remaining.at(-1) === 0) remaining.pop();
	} while (remaining.length > 0);
	if (pos !== length) fail("trailing bytes after CBOR item");
}

/**
 * Strict decoder: accepts exactly one data item in deterministic encoding and
 * nothing else. Throws CborError("malformed") for invalid CBOR, trailing bytes
 * or items outside the data model, and CborError("non_canonical") when the
 * input is not byte-identical to the deterministic encoding of its value
 * (non-shortest integers, lengths or floats, unsorted map keys).
 * Byte strings in the result are fresh copies (not views into `bytes`).
 */
export function decodeCanonical(
	bytes: Uint8Array,
	options: DecodeCanonicalOptions = {},
): CborValue {
	if (!(bytes instanceof Uint8Array)) {
		throw new CborError("malformed", "input must be a Uint8Array");
	}
	const { maxItems = MAX_CBOR_ITEMS } = options;
	if (!Number.isSafeInteger(maxItems) || maxItems < 1) {
		throw new RangeError("maxItems must be a positive integer");
	}
	prescan(bytes, cborItemLimit(bytes.length, maxItems));
	let raw: unknown;
	try {
		raw = decode(bytes, DECODE_OPTIONS);
	} catch {
		throw new CborError("malformed", "invalid CBOR");
	}
	const value = fromDecoded(raw, 0);
	let reencoded: Uint8Array;
	try {
		reencoded = encodeCanonical(value);
	} catch {
		throw new CborError("malformed", "item outside the supported data model");
	}
	if (!bytesEqual(reencoded, bytes)) {
		throw new CborError(
			"non_canonical",
			"CBOR is not deterministically encoded",
		);
	}
	return value;
}
