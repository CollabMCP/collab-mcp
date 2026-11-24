// C0 controls, DEL and C1 controls. Newlines and tabs are turned into spaces first.
// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters is the point
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g;
// Invisible or layout-changing characters that could disguise text: every format
// character (Cf: zero-width chars, bidi marks/embeddings/overrides/isolates, word
// joiner, invisible operators, BOM, interlinear annotations, tag characters), the
// combining grapheme joiner, variation selectors and the Hangul fillers.
const INVISIBLE =
	/[\p{Cf}\p{Variation_Selector}\u115f\u1160\u3164\uffa0\u{e0000}-\u{e007f}]|\u034f/gu;
const LONE_SURROGATE =
	/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;
const LINE_BREAKS = /[\r\n\t\v\f\u0085\u2028\u2029]+/g;
// All space separators (no-break, ideographic, en/em spaces...) collapse to one space.
const SPACES = /[\p{Zs}]+/gu;

/**
 * Make untrusted text safe to show in a notification: single line, no control or
 * invisible characters, well-formed UTF-16, at most `max` code points (truncated
 * with a trailing "..."). The input is capped before any processing, so huge
 * strings cost no more than short ones.
 */
export function sanitizeText(value: unknown, max: number): string {
	if (typeof value !== "string" || max <= 0) return "";
	// Generous cap: leaves room for stripped characters and surrogate pairs.
	let capped = value.length > max * 8 ? value.slice(0, max * 8) : value;
	// Do not leave half of a surrogate pair at the cut.
	if (/[\ud800-\udbff]$/.test(capped)) capped = capped.slice(0, -1);
	const cleaned = capped
		.replace(LONE_SURROGATE, "\ufffd")
		.replace(LINE_BREAKS, " ")
		.replace(CONTROL, "")
		.replace(INVISIBLE, "")
		.replace(SPACES, " ")
		.trim();
	const points = Array.from(cleaned);
	if (points.length <= max) return cleaned;
	if (max <= 3) return points.slice(0, max).join("");
	return `${points
		.slice(0, max - 3)
		.join("")
		.trimEnd()}...`;
}

/**
 * Reduce an item id to a short token safe for OS tags (Windows toast tags are
 * limited to 64 chars). Only used as a display grouping hint, never for dedup.
 */
export function toTag(id: unknown): string {
	if (typeof id !== "string") return "";
	return id
		.slice(0, 1024)
		.replace(/[^A-Za-z0-9._:-]/g, "")
		.slice(0, 64);
}
