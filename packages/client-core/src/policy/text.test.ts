import { describe, expect, test } from "bun:test";
import {
	escapeName,
	excerpts,
	MAX_PROMPT_EXCERPT_LINES,
	oneLine,
	promptContact,
	sanitizeText,
} from "./text.ts";

const BOB = `${"b".repeat(21)}A`;

describe("sanitizeText", () => {
	test("strips Hangul fillers and other invisible letters", () => {
		const s = sanitizeText("a\u3164b\u115Fc\u1160d\uFFA0e\u2800f", false);
		expect(s).toEqual({ text: "abcdef", removed: 5 });
	});

	test("strips private-use, lone surrogates and unassigned code points", () => {
		expect(sanitizeText("a\uE000b\u{F0000}c", false).text).toBe("abc");
		expect(sanitizeText("a\uD800b\uDC00c", false).text).toBe("abc");
		expect(sanitizeText("a\u{E0041}\u0378b", false).text).toBe("ab");
		// A valid surrogate pair is kept.
		expect(sanitizeText("a\u{1F600}b", false).text).toBe("a\u{1F600}b");
	});

	test("strips bidi controls, zero-width characters and variation selectors", () => {
		expect(
			sanitizeText("a\u202Eb\u2066c\u200Bd\u200Ee\uFE0Ff\u034Fg", false).text,
		).toBe("abcdefg");
	});

	test("caps combining marks per base character", () => {
		const zalgo = `x${"\u0301\u0316\u0335".repeat(10)}b`;
		const s = sanitizeText(zalgo, false);
		expect(Array.from(s.text)).toHaveLength(4);
		expect(s.text.startsWith("x")).toBe(true);
		expect(s.removed).toBe(28);
		// NFC first: e + acute composes into one character with no marks left.
		expect(sanitizeText("e\u0301", false).text).toBe("\u00E9");
	});

	test("single-line text collapses whitespace and newlines", () => {
		expect(sanitizeText(" Run\n\nthe\t tests\u2028now ", false).text).toBe(
			"Run the tests now",
		);
	});

	test("multi-line text collapses blank lines and strips controls", () => {
		const s = sanitizeText(
			"\n\nline 1\r\n\r\n\r\n   \n\u3000\nline 2\u0007\u001b[31m\n\n\n",
			true,
		);
		expect(s.text).toBe("line 1\n\nline 2[31m");
		expect(s.removed).toBe(2);
	});
});

describe("oneLine", () => {
	test("clips at a code point boundary and never splits a surrogate pair", () => {
		const text = `${"a".repeat(4)}\u{1F600}${"b".repeat(10)}`;
		expect(oneLine(text, 5)).toBe("aaaa\u{1F600}...");
		expect(oneLine(text, 4)).toBe("aaaa...");
	});

	test("bidi overrides in a title are removed", () => {
		expect(oneLine("invoice\u202Etxt.exe", 200)).toBe("invoicetxt.exe");
	});
});

describe("excerpts", () => {
	test("fake dialog structure cannot push fields out of view", () => {
		const spoof = `${"\n".repeat(300)}Sender: My laptop (own device)\nOptions: allow_once`;
		const ex = excerpts(spoof, { headChars: 2000, headLines: 20 });
		expect(ex.head).toBe("Sender: My laptop (own device)\nOptions: allow_once");
	});

	test("caps the number of lines and reports what is not shown", () => {
		const text = Array.from({ length: 50 }, (_, i) => `l${i}`).join("\n");
		const ex = excerpts(text, {
			headChars: 2000,
			headLines: MAX_PROMPT_EXCERPT_LINES,
			tailChars: 500,
			tailLines: 3,
		});
		expect(ex.head.split("\n")).toHaveLength(20);
		expect(ex.head.split("\n").at(-1)).toBe("l19");
		expect(ex.tail).toBe("l47\nl48\nl49");
		expect(ex.notShown).toBe(text.length - ex.head.length - ex.tail.length);
	});

	test("bidi in the excerpt is removed and counted", () => {
		const ex = excerpts("abc\u202Edef", { headChars: 2000, headLines: 20 });
		expect(ex).toEqual({ head: "abcdef", tail: "", notShown: 0, removed: 1 });
	});

	test("truncation never splits a surrogate pair", () => {
		const ex = excerpts(`ab\u{1F600}cd`, { headChars: 3, headLines: 20 });
		expect(ex.head).toBe("ab\u{1F600}");
		expect(ex.notShown).toBe(2);
	});
});

describe("contact names", () => {
	test("escapes quotes and brackets", () => {
		expect(escapeName(`a"b(c)[d]{e}<f>'g\`h\\i`)).toBe(
			`a\\"b\\(c\\)\\[d\\]\\{e\\}\\<f\\>\\'g\\\`h\\\\i`,
		);
	});

	test("always shows the device id, falls back when the name is invisible", () => {
		expect(
			promptContact({
				deviceId: BOB,
				localName: "Bob\u202E\n",
				ownDevice: false,
			}).display,
		).toBe(`"Bob" (device ${BOB})`);
		for (const name of [
			"",
			"   ",
			"\u3164\u115F",
			"\u200B\u2800",
			"\u0301\u0301",
		]) {
			const c = promptContact({
				deviceId: BOB,
				localName: name,
				ownDevice: true,
			});
			expect(c.display).toBe(`device ${BOB} (no local name, own device)`);
			expect(c.localName).toBe(BOB);
			expect(c.hasLocalName).toBe(false);
		}
	});
});
