// Sanitizing text shown in prompts. Contact- and agent-supplied text must not
// be able to hide content, impersonate dialog fields or fake extra entries.

import type { ResolvedContact } from "./contacts.ts";
import type { PromptContact } from "./prompt.ts";

export const MAX_PROMPT_DISPLAY_LENGTH = 64;
export const MAX_PROMPT_TITLE_LENGTH = 200;
/** Head excerpt of contact-supplied instructions and of a result. */
export const MAX_PROMPT_EXCERPT_LENGTH = 2000;
export const MAX_PROMPT_EXCERPT_LINES = 20;
/** Tail excerpt of a result (shown in addition to the head). */
export const MAX_PROMPT_TAIL_LENGTH = 500;
export const MAX_PROMPT_TAIL_LINES = 10;
/** Combining marks kept per base character (more are removed). */
export const MAX_COMBINING_MARKS = 2;

// Removed everywhere: format characters (bidi controls, zero-width, tags),
// private-use, lone surrogates, unassigned code points, and letters or
// symbols that render as nothing (Hangul fillers, braille blank, Khmer
// inherent vowels, grapheme joiner, Mongolian free variation selectors,
// variation selectors). Line and paragraph separators become whitespace.
const STRIP =
	/[\p{Cf}\p{Co}\p{Cs}\p{Cn}\u115F\u1160\u3164\uFFA0\u2800]|[\u180B-\u180F]|\u034F|\u17B4|\u17B5|[\uFE00-\uFE0F]|[\u{E0100}-\u{E01EF}]/gu;
const CONTROL = /\p{Cc}/gu;
const MULTI_LINE_CONTROL = /[^\P{Cc}\n\t]/gu;
const EXCESS_MARKS = new RegExp(
	`(\\p{M}{${MAX_COMBINING_MARKS}})\\p{M}+`,
	"gu",
);
const VISIBLE = /[^\s\p{M}]/u;

export interface SanitizedText {
	text: string;
	/** Code points removed as invisible, control or excess combining marks. */
	removed: number;
}

function codePoints(value: string): number {
	let n = 0;
	for (const _ of value) n++;
	return n;
}

/**
 * Normalizes text for display. Single-line text has every whitespace run
 * (including newlines) collapsed to one space. Multi-line text keeps
 * newlines and tabs, drops trailing whitespace, keeps at most one blank line
 * in a row and drops leading and trailing blank lines.
 */
export function sanitizeText(
	value: unknown,
	multiLine: boolean,
): SanitizedText {
	let removed = 0;
	const drop = () => {
		removed++;
		return "";
	};
	let s = (typeof value === "string" ? value : "").normalize("NFC");
	s = s.replace(STRIP, drop);
	if (multiLine) {
		s = s
			.replace(/\r\n?|[\u2028\u2029]/g, "\n")
			.replace(MULTI_LINE_CONTROL, drop);
	} else {
		s = s.replace(CONTROL, (c) => (/\s/.test(c) ? " " : drop()));
	}
	s = s.replace(EXCESS_MARKS, (match, keep: string) => {
		removed += codePoints(match) - codePoints(keep);
		return keep;
	});
	if (!multiLine) return { text: s.replace(/\s+/g, " ").trim(), removed };
	const lines: string[] = [];
	for (const line of s.split("\n")) {
		const trimmed = line.trimEnd();
		if (trimmed === "" && (lines.length === 0 || lines.at(-1) === "")) {
			continue;
		}
		lines.push(trimmed);
	}
	while (lines.at(-1) === "") lines.pop();
	return { text: lines.join("\n"), removed };
}

/** True when the text contains at least one visible character. */
export function hasVisibleText(text: string): boolean {
	return VISIBLE.test(text);
}

/** A sanitized single-line field, clipped to `max` code points (+ "..."). */
export function oneLine(value: unknown, max: number): string {
	const { text } = sanitizeText(value, false);
	const chars = Array.from(text);
	if (chars.length <= max) return text;
	return `${chars.slice(0, max).join("").trimEnd()}...`;
}

/** Escapes characters that could fake quoting or structure around a name. */
export function escapeName(name: string): string {
	return name.replace(/[\\"'`()[\]{}<>]/g, (c) => `\\${c}`);
}

/**
 * The prompt rendering of a contact: always the local name (escaped and
 * quoted) and the device id. Falls back to the device id alone when the
 * sanitized name is empty or invisible.
 */
export function promptContact(contact: ResolvedContact): PromptContact {
	const name = oneLine(contact.localName, MAX_PROMPT_DISPLAY_LENGTH);
	const hasLocalName = name !== "" && hasVisibleText(name);
	const own = contact.ownDevice ? ", own device" : "";
	return {
		display: hasLocalName
			? `"${escapeName(name)}" (device ${contact.deviceId}${own})`
			: `device ${contact.deviceId} (no local name${own})`,
		localName: hasLocalName ? name : contact.deviceId,
		hasLocalName,
		deviceId: contact.deviceId,
		ownDevice: contact.ownDevice,
	};
}

export interface Excerpts {
	/** Sanitized text from the start. */
	head: string;
	/** Sanitized text from the end; "" when the head shows everything. */
	tail: string;
	/** Sanitized code points between head and tail that are not shown. */
	notShown: number;
	/** Code points removed by sanitizing (invisible, control, excess marks). */
	removed: number;
}

/**
 * Splits multi-line text into a head excerpt (at most `headChars` code points
 * and `headLines` lines) and optionally a tail excerpt, after sanitizing.
 */
export function excerpts(
	value: unknown,
	limits: {
		headChars: number;
		headLines: number;
		tailChars?: number;
		tailLines?: number;
	},
): Excerpts {
	const { text, removed } = sanitizeText(value, true);
	const cps = Array.from(text);
	let end = 0;
	let lines = 1;
	while (end < cps.length && end < limits.headChars) {
		if (cps[end] === "\n") {
			if (lines === limits.headLines) break;
			lines++;
		}
		end++;
	}
	let start = cps.length;
	const tailChars = limits.tailChars ?? 0;
	const tailLines = limits.tailLines ?? 0;
	if (tailChars > 0 && tailLines > 0) {
		lines = 1;
		while (start > end && cps.length - start < tailChars) {
			if (cps[start - 1] === "\n") {
				if (lines === tailLines) break;
				lines++;
			}
			start--;
		}
	}
	const head = cps.slice(0, end).join("");
	const tail = cps.slice(start).join("");
	return {
		head: head.trimEnd(),
		tail: tail.replace(/^\n+/, ""),
		notShown: start - end,
		removed,
	};
}

/** Length of the raw text in code points and UTF-8 bytes. */
export function textSize(value: string): { characters: number; bytes: number } {
	return {
		characters: codePoints(value),
		bytes: new TextEncoder().encode(value).length,
	};
}
