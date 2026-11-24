import { describe, expect, test } from "bun:test";
import { sanitizeText, toTag } from "./sanitize.ts";

const ch = (...codes: number[]) => String.fromCodePoint(...codes);

describe("sanitizeText", () => {
	test("turns line breaks, tabs and line separators into single spaces", () => {
		expect(sanitizeText("a\nb\r\nc\td", 50)).toBe("a b c d");
		expect(sanitizeText(`x${ch(0x2028)}y${ch(0x2029)}z`, 50)).toBe("x y z");
	});

	test("removes C0, DEL and C1 control characters", () => {
		const input = `a${ch(0)}b${ch(7)}c${ch(0x1b)}[31md${ch(0x7f)}e${ch(0x9b)}f`;
		expect(sanitizeText(input, 50)).toBe("abc[31mdef");
	});

	test("removes bidi overrides, zero-width chars and BOM", () => {
		const input = `pay${ch(0x202e)}fdp.exe${ch(0x200b)}${ch(0xfeff)}${ch(0x2066)}x`;
		expect(sanitizeText(input, 50)).toBe("payfdp.exex");
	});

	test("removes other invisible characters", () => {
		const invisible = [
			0x034f, // combining grapheme joiner
			0x115f,
			0x1160,
			0x3164,
			0xffa0, // Hangul fillers
			0xfe0f, // variation selector
			0xfff9,
			0xfffb, // interlinear annotation
			0xe0001,
			0xe0041,
			0xe007f, // tag characters
			0xe0100, // variation selector supplement
			0x00ad, // soft hyphen
			0x2064, // invisible plus
		];
		for (const code of invisible) {
			expect(sanitizeText(`a${ch(code)}b`, 10)).toBe("ab");
		}
	});

	test("collapses unusual spaces", () => {
		expect(sanitizeText(`a${ch(0xa0)}${ch(0x3000)} ${ch(0x2003)}b`, 10)).toBe(
			"a b",
		);
	});

	test("replaces lone surrogates", () => {
		const out = sanitizeText(`a${ch(0xd800)}b`, 10);
		expect(out).toBe(`a${ch(0xfffd)}b`);
	});

	test("keeps ordinary unicode and emoji", () => {
		const text = `caf${ch(0xe9)} ${ch(0x1f600)} ok`;
		expect(sanitizeText(text, 50)).toBe(text);
	});

	test("truncates by code points with an ASCII ellipsis", () => {
		expect(sanitizeText("abcdefghij", 8)).toBe("abcde...");
		expect(sanitizeText("abcdefgh", 8)).toBe("abcdefgh");
		const emoji = ch(0x1f600).repeat(10);
		const out = sanitizeText(emoji, 5);
		expect(out).toBe(`${ch(0x1f600).repeat(2)}...`);
	});

	test("caps huge input before processing", () => {
		const huge = "x".repeat(5_000_000);
		const start = performance.now();
		expect(sanitizeText(huge, 40)).toBe(`${"x".repeat(37)}...`);
		expect(performance.now() - start).toBeLessThan(100);
		// The cut never leaves half a surrogate pair behind.
		const astral = `${"a".repeat(319)}${ch(0x1f600)}`;
		expect(sanitizeText(astral, 40)).not.toContain(ch(0xfffd));
		// Mostly invisible input still yields a bounded result.
		const hidden = `${ch(0x200b).repeat(1000)}visible`;
		expect(sanitizeText(hidden, 40)).toBe("");
	});

	test("non-strings become empty", () => {
		expect(sanitizeText(undefined, 10)).toBe("");
		expect(sanitizeText(42, 10)).toBe("");
	});
});

test("toTag keeps a safe charset and 64 chars", () => {
	expect(toTag("msg_01H'; rm -rf /$(x)")).toBe("msg_01Hrm-rfx");
	expect(toTag("a".repeat(100)).length).toBe(64);
	expect(toTag(undefined)).toBe("");
});
