import { z } from "zod";

/*
 * Text field validation. All bounds are in UTF-8 bytes, because the inline
 * payload limit is measured in encoded bytes (see MAX_INLINE_PAYLOAD_BYTES).
 * Minimum lengths are in characters (only 0 or 1 are used, so the unit does
 * not matter).
 */

/**
 * Single-line text: no control characters (Cc: C0, DEL, C1), no format
 * characters (Cf: bidi controls, zero-width characters, BOM), no lone
 * surrogates (Cs) and no line/paragraph separators (Zl, Zp). Used for titles,
 * names and paths, which end up in prompts, approval dialogs and terminals.
 */
export const SINGLE_LINE_PATTERN = /^[^\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]*$/u;

/**
 * Multi-line text: well-formed (no lone surrogates), no C0 controls except
 * tab, line feed and carriage return, no DEL and no C1 controls. This rejects
 * NUL and ESC, so terminal escape sequences cannot be carried.
 */
export const MULTI_LINE_PATTERN =
	// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional, rejects control characters
	/^[^\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\p{Cs}]*$/u;

/** JSON Schema keyword carrying the UTF-8 byte bound, which JSON Schema cannot express. */
export const MAX_UTF8_BYTES_KEYWORD = "x-maxUtf8Bytes";

/**
 * Number of bytes of the UTF-8 encoding of `s`. A lone surrogate counts as 3
 * bytes (the size of its U+FFFD replacement); validated text never has one.
 */
export function utf8ByteLength(s: string): number {
	let n = 0;
	for (let i = 0; i < s.length; i++) {
		const c = s.charCodeAt(i);
		if (c < 0x80) n += 1;
		else if (c < 0x800) n += 2;
		else if (c >= 0xd800 && c <= 0xdbff) {
			const d = s.charCodeAt(i + 1);
			if (d >= 0xdc00 && d <= 0xdfff) {
				n += 4;
				i++;
			} else n += 3;
		} else n += 3;
	}
	return n;
}

/** Zod check: the string's UTF-8 encoding is at most `max` bytes. Use with `.check()`. */
export function maxUtf8Bytes(max: number) {
	return z.refine<string>((s) => utf8ByteLength(s) <= max, {
		message: `must be at most ${max} bytes of UTF-8`,
	});
}

function boundedText(
	min: number,
	maxBytes: number,
	pattern: RegExp,
	message: string,
) {
	// .max(maxBytes) counts UTF-16 code units (Zod) or code points (JSON
	// Schema). Both are implied by the byte bound, so it is only a weaker
	// bound that JSON Schema can express; the byte check is authoritative.
	return z
		.string()
		.min(min)
		.max(maxBytes)
		.regex(pattern, message)
		.check(maxUtf8Bytes(maxBytes))
		.meta({ [MAX_UTF8_BYTES_KEYWORD]: maxBytes });
}

/** Single-line text (see SINGLE_LINE_PATTERN), at most `maxBytes` bytes of UTF-8. */
export function singleLine(min: number, maxBytes: number) {
	return boundedText(
		min,
		maxBytes,
		SINGLE_LINE_PATTERN,
		"control, format and separator characters are not allowed",
	);
}

/** Multi-line free text (see MULTI_LINE_PATTERN), at most `maxBytes` bytes of UTF-8. */
export function longText(min: number, maxBytes: number) {
	return boundedText(
		min,
		maxBytes,
		MULTI_LINE_PATTERN,
		"control characters other than tab and newline are not allowed",
	);
}

/** Maximum nesting depth of arrays and objects in a JSON text field. */
export const MAX_JSON_DEPTH = 32;

/**
 * Nesting depth of the arrays and objects in `s`, or -1 when it exceeds
 * `limit` (scanning stops there). Brackets inside strings do not count.
 */
export function jsonNestingDepth(s: string, limit = MAX_JSON_DEPTH): number {
	let depth = 0;
	let max = 0;
	let inString = false;
	for (let i = 0; i < s.length; i++) {
		const c = s.charCodeAt(i);
		if (inString) {
			// A backslash escapes the next character.
			if (c === 0x5c) i++;
			else if (c === 0x22) inString = false;
		} else if (c === 0x22) inString = true;
		else if (c === 0x5b || c === 0x7b) {
			depth++;
			if (depth > limit) return -1;
			if (depth > max) max = depth;
		} else if (c === 0x5d || c === 0x7d) depth--;
	}
	return max;
}

/**
 * True if `s` is one JSON text (RFC 8259) nested at most MAX_JSON_DEPTH deep
 * whose decoded strings and keys follow the multi-line text rules (well formed,
 * no control characters but tab, line feed and carriage return), with no
 * duplicate keys in an object and no key `__proto__`.
 */
export function isJsonText(s: string): boolean {
	// The depth check runs first, so JSON.parse never sees deep nesting.
	if (jsonNestingDepth(s) < 0) return false;
	try {
		JSON.parse(s);
	} catch {
		return false;
	}
	return jsonStringsAndKeysValid(s);
}

/**
 * Checks the string literals of a syntactically valid JSON text: decoded
 * strings follow MULTI_LINE_PATTERN (escapes such as \u0000 or a lone
 * \ud800 are caught here, after decoding), and object keys are unique and
 * never `__proto__` (parsers disagree on duplicates; `__proto__` is unsafe to
 * merge in JavaScript).
 */
function jsonStringsAndKeysValid(s: string): boolean {
	// One entry per open container: the keys of an object, or null for an array.
	const stack: (Set<string> | null)[] = [];
	let expectKey = false;
	for (let i = 0; i < s.length; i++) {
		const c = s.charCodeAt(i);
		if (c === 0x22) {
			let j = i + 1;
			while (s.charCodeAt(j) !== 0x22) j += s.charCodeAt(j) === 0x5c ? 2 : 1;
			const decoded = JSON.parse(s.slice(i, j + 1)) as string;
			if (!MULTI_LINE_PATTERN.test(decoded)) return false;
			const keys = stack[stack.length - 1];
			if (expectKey && keys) {
				if (decoded === "__proto__" || keys.has(decoded)) return false;
				keys.add(decoded);
				expectKey = false;
			}
			i = j;
		} else if (c === 0x7b) {
			stack.push(new Set());
			expectKey = true;
		} else if (c === 0x5b) {
			stack.push(null);
			expectKey = false;
		} else if (c === 0x7d || c === 0x5d) {
			stack.pop();
			expectKey = false;
		} else if (c === 0x2c) {
			expectKey = stack[stack.length - 1] != null;
		}
	}
	return true;
}

/** JSON Schema keyword marking a string that must hold a JSON text. */
export const JSON_TEXT_KEYWORD = "x-jsonText";

/**
 * A JSON text (RFC 8259) of at most `maxBytes` bytes of UTF-8 that passes
 * isJsonText (depth, decoded string rules, unique keys).
 * Carried as a string, so the deterministic CBOR rules (no floats, item
 * limits) do not apply to its content.
 */
export function jsonText(maxBytes: number) {
	return z
		.string()
		.min(1)
		.max(maxBytes)
		.regex(/^[^\p{Cs}]*$/u, "lone surrogates are not allowed")
		.check(maxUtf8Bytes(maxBytes))
		.refine(isJsonText, {
			message: `must be a JSON text nested at most ${MAX_JSON_DEPTH} deep, with unique keys and no control characters`,
		})
		.meta({
			[MAX_UTF8_BYTES_KEYWORD]: maxBytes,
			[JSON_TEXT_KEYWORD]: true,
		});
}
