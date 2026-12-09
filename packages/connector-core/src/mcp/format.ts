// Text helpers for tool results: contact labels, untrusted framing, size
// limits. Core text (ids, states, names the user assigned) is printed plain;
// anything a contact or the server supplied goes through `untrusted`.

import { frameUntrusted } from "@collabmcp/cli";
import type { Contact, ContactBook } from "@collabmcp/client-core";

/**
 * Hard cap of one tool result in characters. Harnesses cut MCP output at
 * about 25,000 tokens (the strictest default we know); odd text can cost a
 * token per 2 characters, so results stay at 40,000 characters.
 */
export const MAX_RESULT_CHARS = 40_000;
/** Budget of a full item body (inbox read, task instructions). */
export const MAX_BODY_CHARS = 30_000;
/** Budget of a one-item snippet in listings. */
export const SNIPPET_CHARS = 360;

/** A name as data: JSON-quoted (escapes quotes, control characters). */
export function quote(text: string): string {
	return JSON.stringify(text.length > 64 ? `${text.slice(0, 63)}~` : text);
}

/** The first 8 characters of a device id (for compact lines). */
export function shortId(id: string): string {
	return id.slice(0, 8);
}

export type TrustLabel =
	| "verified"
	| "vouched"
	| "unverified"
	| "needs reconnecting"
	| "removed";

/**
 * "verified": keys pinned through the connect flow (code + PAKE).
 * "vouched": linked by the control plane on a device set to trust vouches.
 * "unverified": only listed by the server; never used (connect with a code).
 */
export function trustOf(contact: Contact): TrustLabel {
	if (contact.status === "removed") return "removed";
	if (contact.status === "needs_reconnecting") return "needs reconnecting";
	if (contact.status === "unverified") return "unverified";
	return contact.keySource === "connect" ? "verified" : "vouched";
}

/** `handle@host` as reported by the server at connect time, if any. */
export function handleOf(contact: Contact): string | undefined {
	return contact.handle
		? `${contact.handle.handle}@${contact.handle.host}`
		: undefined;
}

/** Local name (user-assigned) or the own-device label; never the server's name. */
export function localNameOf(contact: Contact): string | undefined {
	if (contact.localName) return contact.localName;
	if (contact.ownDeviceConfirmed && contact.ownDeviceLabel) {
		return contact.ownDeviceLabel;
	}
	return undefined;
}

/** `"alice" (verified)`, or `device AbCdEfGh (unknown)`. */
export function contactLabel(
	contacts: Pick<ContactBook, "get">,
	deviceId: string,
): string {
	const contact = contacts.get(deviceId);
	if (!contact) return `device ${shortId(deviceId)} (not a contact)`;
	const name = localNameOf(contact);
	const who = name ? quote(name) : `device ${shortId(deviceId)}`;
	return `${who} (${trustOf(contact)})`;
}

/** Origin line for frames: `contact "alice" (device AbCd..., verified)`. */
export function originOf(
	contacts: Pick<ContactBook, "get">,
	deviceId: string,
): string {
	const contact = contacts.get(deviceId);
	if (!contact) return `unknown device ${deviceId}`;
	const name = localNameOf(contact);
	return `contact ${name ? quote(name) : "without a name"} (device ${deviceId}, ${trustOf(contact)})`;
}

/**
 * Frames contact- or agent-supplied text as data (see the CLI's
 * frameUntrusted): inside lines start with "| ", the closing delimiter is
 * always kept, a longer text is truncated with a "not shown" note.
 */
export function untrusted(
	text: string,
	budget: number,
	origin: string,
): string {
	return frameUntrusted(text, Math.max(budget, 200), { origin });
}

export function isoTime(ms: number | null | undefined): string {
	if (typeof ms !== "number" || !Number.isFinite(ms)) return "-";
	try {
		return `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
	} catch {
		return "-";
	}
}

const FRAME_OPEN = /(^|\n)----- untrusted data /g;

/**
 * True when text shown to the agent carries untrusted data (from a contact or
 * another agent): the session counts as exposed (spec/topics.md).
 */
export function hasUntrustedFrame(text: string): boolean {
	return /(^|\n)----- untrusted data /.test(text);
}

/** Marks the session exposed when `text` carries untrusted data; never throws. */
export function noteExposure(
	dispatcher: { markExposed(instanceId: string): void },
	instanceId: string,
	text: string | undefined,
): void {
	if (!text || !hasUntrustedFrame(text)) return;
	try {
		dispatcher.markExposed(instanceId);
	} catch {
		// best effort (an unknown instance has nothing to protect)
	}
}
const FRAME_CLOSE = /(^|\n)----- end of untrusted data -----(?=\n|$)/g;

function lastMatchEnd(re: RegExp, text: string): number {
	let end = -1;
	for (const m of text.matchAll(re)) end = (m.index ?? 0) + m[0].length;
	return end;
}

function lastMatchStart(re: RegExp, text: string): number {
	let start = -1;
	for (const m of text.matchAll(re))
		start = (m.index ?? 0) + (m[1]?.length ?? 0);
	return start;
}

/**
 * Cuts a result to MAX_RESULT_CHARS. A cut never leaves an untrusted block
 * open: when it would fall inside one, the result ends before that block.
 * (Inside a block every line starts with "| ", so only real delimiters
 * match.)
 */
export function capResult(text: string, max = MAX_RESULT_CHARS): string {
	if (text.length <= max) return text;
	const note = (n: number) => `\n[output cut: ${n} characters not shown]`;
	let head = text.slice(0, max - note(text.length).length);
	const open = lastMatchStart(FRAME_OPEN, head);
	if (open >= 0 && lastMatchEnd(FRAME_CLOSE, head) < open) {
		head = head.slice(0, open).replace(/\n$/, "");
	}
	return head + note(text.length - head.length);
}

/** "1 task", "2 messages". */
export function plural(n: number, word: string): string {
	return `${n} ${word}${n === 1 ? "" : "s"}`;
}

/**
 * Absolute local paths (POSIX, `~/...`, `C:\...`), including path segments
 * with spaces such as "Application Support/...". A path ends at whitespace
 * that is not followed by another path segment.
 */
const LOCAL_PATH =
	/(?:~(?=[\\/])|\b[A-Za-z]:[\\/]|(?<![\w.~:/-])\/)[^\s:;,"']*(?: [^\s:;,"'\\/]+[\\/][^\s:;,"']*)*/g;

/**
 * Replaces local file system paths in core-generated text (store, keystore
 * and policy errors, store warnings) with "<local path>". The model never
 * needs to know where the device store, its key files or review files are;
 * the user sees the paths with `collab status` in a terminal.
 */
export function redactLocalPaths(text: string): string {
	return text.replace(LOCAL_PATH, "<local path>");
}
