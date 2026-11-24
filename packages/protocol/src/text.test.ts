import { describe, expect, test } from "bun:test";
import { z } from "zod";
import {
	isJsonText,
	jsonNestingDepth,
	longText,
	MAX_JSON_DEPTH,
	maxUtf8Bytes,
	singleLine,
	utf8ByteLength,
} from "./text.ts";

describe("utf8ByteLength", () => {
	test.each([
		["", 0],
		["a", 1],
		["\u00e9", 2],
		["\u20ac", 3],
		["\u{1f600}", 4],
		["a\u{1f600}\u4e2d", 8],
		["\ud800", 3], // lone high surrogate: size of U+FFFD
		["\udc00a", 4], // lone low surrogate
	])("%j -> %d", (s, n) => {
		expect(utf8ByteLength(s)).toBe(n);
	});

	test("matches TextEncoder on random strings", () => {
		const enc = new TextEncoder();
		for (let i = 0; i < 500; i++) {
			const units = Array.from({ length: 20 }, () =>
				Math.floor(Math.random() * 0x10000),
			);
			const s = String.fromCharCode(...units);
			expect(utf8ByteLength(s)).toBe(enc.encode(s).length);
		}
	});
});

describe("maxUtf8Bytes", () => {
	const s = z.string().check(maxUtf8Bytes(4));
	test.each([
		["abcd", true],
		["abcde", false],
		["\u00e9\u00e9", true],
		["\u00e9\u00e9a", false],
		["\u{1f600}", true],
		["\u{1f600}a", false],
	])("%j -> %p", (v, ok) => {
		expect(s.safeParse(v).success).toBe(ok);
	});
});

describe("singleLine", () => {
	const s = singleLine(1, 16);
	test.each([
		["plain", true],
		["caf\u00e9 \u4e2d\u6587", true],
		["emoji \u{1f600}", true],
		["", false],
		["a\nb", false],
		["a\tb", false],
		["a\u0000", false],
		["a\u001b[31m", false],
		["a\u007f", false],
		["a\u0085", false], // C1 NEL
		["a\u009b", false], // C1 CSI
		["a\u200b", false], // zero-width space
		["a\u200d", false], // zero-width joiner
		["a\u200e", false], // LRM
		["a\u202e", false], // RLO
		["a\u2066", false], // LRI
		["a\u2069", false], // PDI
		["a\ufeff", false], // BOM
		["a\u2028", false], // line separator
		["a\u2029", false], // paragraph separator
		["a\ud800", false], // lone high surrogate
		["\udc00a", false], // lone low surrogate
		["x".repeat(16), true],
		["x".repeat(17), false],
		["\u4e2d".repeat(5), true], // 15 bytes
		["\u4e2d".repeat(6), false], // 18 bytes, 6 code units
	])("%j -> %p", (v, ok) => {
		expect(s.safeParse(v).success).toBe(ok);
	});
});

describe("longText", () => {
	const s = longText(0, 16);
	test.each([
		["", true],
		["line 1\nline 2", true],
		["a\r\nb\tc", true],
		["\u202eab\u200d", true], // format characters are allowed in long text
		["\u{1f600}", true],
		["a\u0000", false],
		["a\u001b[2J", false],
		["a\u0007", false],
		["a\u000b", false],
		["a\u000c", false],
		["a\u007f", false],
		["a\u009b", false],
		["a\ud800", false],
		["\udc00", false],
		["x".repeat(16), true],
		["\u4e2d".repeat(6), false],
	])("%j -> %p", (v, ok) => {
		expect(s.safeParse(v).success).toBe(ok);
	});
});

describe("JSON text", () => {
	const nest = (n: number, open = "[", close = "]") =>
		`${open.repeat(n)}${close.repeat(n)}`;
	const deepObject = (n: number) =>
		`${'{"a":'.repeat(n - 1)}{}${"}".repeat(n - 1)}`;

	test("nesting depth ignores brackets inside strings", () => {
		expect(jsonNestingDepth("[]")).toBe(1);
		expect(jsonNestingDepth('["[[[[[[[["]')).toBe(1);
		expect(jsonNestingDepth('["\\"[[[", {"]":"{"}]')).toBe(2);
		expect(jsonNestingDepth(nest(MAX_JSON_DEPTH))).toBe(MAX_JSON_DEPTH);
		expect(jsonNestingDepth(nest(MAX_JSON_DEPTH + 1))).toBe(-1);
	});

	test.each([
		["array at the depth limit", nest(MAX_JSON_DEPTH)],
		["object at the depth limit", deepObject(MAX_JSON_DEPTH)],
		["brackets in strings", `["${"[".repeat(100)}"]`],
		["escapes", '{"a":"tab\\t lf\\n \\u00e9 \\ud83d\\ude00 \\"q\\""}'],
		["same key in sibling objects", '[{"a":1},{"a":2}]'],
		["same key at different levels", '{"a":{"a":1}}'],
		["scalar", "1.5e3"],
		["bidi character (allowed like in message text)", '"\u202e"'],
	])("accepts %s", (_name, text) => {
		expect(isJsonText(text)).toBe(true);
	});

	test.each([
		["too deep array", nest(MAX_JSON_DEPTH + 1)],
		["too deep object", deepObject(MAX_JSON_DEPTH + 1)],
		["unbalanced", `${"[".repeat(5)}${"]".repeat(6)}`],
		["negative depth first", "]["],
		["escaped lone high surrogate", '"\\ud800"'],
		["escaped lone low surrogate as key", '{"\\udc00":1}'],
		["escaped NUL", '"\\u0000"'],
		["escaped ESC", '"\\u001b[31m"'],
		["raw DEL", '"\u007f"'],
		["raw C1 CSI", '"\u009b"'],
		["duplicate key", '{"a":1,"a":2}'],
		["duplicate key after decoding", '{"a":1,"\\u0061":2}'],
		["duplicate key in a nested object", '[{"x":{"b":1,"c":2,"b":3}}]'],
		["__proto__ key", '{"__proto__":{"admin":true}}'],
		["empty", ""],
		["two values", "1 2"],
	])("rejects %s", (_name, text) => {
		expect(isJsonText(text)).toBe(false);
	});
});
