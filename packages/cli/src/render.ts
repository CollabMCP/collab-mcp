// Text and JSON views of contacts, inbox items and tasks. Everything a
// contact or an agent wrote is untrusted: in text mode it is sanitized and
// shown inside a delimited block (or quoted on one line); JSON carries the
// raw values for programs, which must treat them as data.

import {
	type Contact,
	type ContactBook,
	formatHandle,
	type InboxItem,
	type SentItem,
	type TaskRecord,
} from "@collab-mcp/client-core";
import type { ItemPayload } from "@collab-mcp/protocol";
import type { CliContext } from "./command.ts";
import { sanitizeForTerminal, untrustedBlock } from "./prompt/terminal.ts";
import { contactName, contactTrust } from "./session.ts";

/** UTC timestamp, second precision. */
export function formatTime(ms: number | null | undefined): string {
	if (ms === null || ms === undefined || !Number.isFinite(ms)) return "-";
	return `${new Date(ms).toISOString().slice(0, 19).replace("T", " ")}Z`;
}

/** Untrusted text on one line: sanitized, whitespace folded, quoted, capped. */
export function quoted(text: string, max = 80): string {
	let s = sanitizeForTerminal(text).replace(/\s+/g, " ").trim();
	if ([...s].length > max) s = `${[...s].slice(0, max - 3).join("")}...`;
	return JSON.stringify(s);
}

/** `"name" (deviceId)` for a known contact, else the device id alone. */
export function peerLabel(book: ContactBook, deviceId: string): string {
	const c = book.get(deviceId);
	const name = c ? contactName(c) : "";
	return name ? `${quoted(name, 64)} (${deviceId})` : deviceId;
}

export function peerJson(book: ContactBook, deviceId: string) {
	const c = book.get(deviceId);
	return {
		deviceId,
		name: c ? contactName(c) || null : null,
		trust: c ? contactTrust(c, book.trustsControlPlaneVouches()) : null,
	};
}

export function contactJson(c: Contact, trustVouches: boolean) {
	return {
		deviceId: c.deviceId,
		name: contactName(c) || null,
		localName: c.localName || null,
		ownDevice: c.ownDeviceConfirmed ? c.ownDeviceLabel : null,
		trust: contactTrust(c, trustVouches),
		/** Account handle the server attested in the connect flow (not verified by the code). */
		serverAttestedHandle: formatHandle(c.handle) ?? null,
		status: c.status,
		statusReason: c.statusReason,
		keySource: c.keySource,
		serverDisplayName: c.serverDisplayName,
		sameAccountHint: c.sameAccountHint,
		createdAt: c.createdAt,
		updatedAt: c.updatedAt,
	};
}

/** The untrusted fields of an item payload, labelled (its data last). */
export function payloadParts(payload: ItemPayload): [string, string][] {
	const parts = ownPayloadParts(payload);
	const data = (payload as { data?: { type: string; body?: string } }).data;
	if (data) parts.push([`Data (${data.type})`, data.body ?? "(no body)"]);
	return parts;
}

function ownPayloadParts(payload: ItemPayload): [string, string][] {
	switch (payload.kind) {
		case "message":
			return [["Text", payload.text]];
		case "task_request":
			return [
				["Title", payload.title],
				["Instructions", payload.instructions],
			];
		case "task_progress":
			return [["Progress", payload.note]];
		case "task_input_request":
			return [["Question", payload.question]];
		case "task_input_answer":
			return [["Answer", payload.answer]];
		case "task_result": {
			const parts: [string, string][] = [];
			if (payload.status === "failed" && payload.errorCode) {
				parts.push(["Error code", payload.errorCode]);
			}
			parts.push(["Output", payload.output]);
			if (payload.status === "completed" && payload.filePending) {
				parts.push([
					"File announced (not transferred)",
					`${payload.filePending.name} (${payload.filePending.size} bytes)`,
				]);
			}
			return parts;
		}
		case "task_declined":
			return payload.reason ? [["Reason", payload.reason]] : [];
		default:
			return [];
	}
}

function itemSummary(payload: ItemPayload): string {
	if (payload.kind === "task_result") return `task_result (${payload.status})`;
	if (payload.kind === "signal" && payload.data) {
		return `signal (${payload.data.type})`;
	}
	return payload.kind;
}

export function itemJson(book: ContactBook, item: InboxItem) {
	return {
		direction: "in" as const,
		itemId: item.itemId,
		from: peerJson(book, item.senderDeviceId),
		kind: item.kind,
		threadId: item.threadId,
		taskId: item.taskId,
		replyTo: item.replyTo,
		deliveryClass: item.deliveryClass,
		createdMs: item.createdMs,
		receivedAt: item.receivedAt,
		read: item.readAt !== null,
		payload: item.payload,
	};
}

export function sentJson(book: ContactBook, item: SentItem) {
	return {
		direction: "out" as const,
		itemId: item.itemId,
		to: peerJson(book, item.recipientDeviceId),
		kind: item.kind,
		threadId: item.threadId,
		taskId: item.taskId,
		replyTo: item.replyTo,
		deliveryClass: item.deliveryClass,
		createdMs: item.createdMs,
		status: item.status,
		errorCode: item.errorCode,
		receiptState: item.receiptState,
		receiptAt: item.receiptAt,
		payload: item.payload,
	};
}

/** Server status of a sent item, or the state its recipient reported. */
export function sentState(item: SentItem): string {
	if (item.receiptState !== null) {
		return `${item.receiptState} ${formatTime(item.receiptAt ?? item.updatedAt)}`;
	}
	return item.status;
}

function columns(ctx: CliContext): number {
	return ctx.io.stdout.columns ?? 80;
}

/**
 * A one-line list entry cut to the terminal width (only when stdout is a
 * terminal), so a quoted untrusted tail never wraps into an unframed line
 * starting at column 0. Non-ASCII counts as two columns, as in prompts.
 */
export function fitLine(ctx: CliContext, line: string): string {
	const width = ctx.io.stdout.isTTY ? ctx.io.stdout.columns : undefined;
	if (width === undefined || width < 20) return line;
	let used = 0;
	let out = "";
	for (const ch of line) {
		const w = (ch.codePointAt(0) ?? 0) < 0x80 ? 1 : 2;
		if (used + w > width - 3) {
			// Only cut when the rest does not fit either.
			const rest = [...line.slice(out.length)].reduce(
				(n, c) => n + ((c.codePointAt(0) ?? 0) < 0x80 ? 1 : 2),
				0,
			);
			return used + rest <= width ? line : `${out}...`;
		}
		out += ch;
		used += w;
	}
	return line;
}

/** Header line (core-generated) plus the delimited untrusted content. */
export function itemLines(
	ctx: CliContext,
	book: ContactBook,
	item: InboxItem,
	options: { maxLines?: number } = {},
): string[] {
	const head = [
		`${item.readAt === null ? "*" : " "} ${formatTime(item.receivedAt)}`,
		`from ${peerLabel(book, item.senderDeviceId)}`,
		itemSummary(item.payload),
		`item ${item.itemId}`,
	];
	const refs: string[] = [];
	if (item.threadId) refs.push(`thread ${item.threadId}`);
	if (item.taskId) refs.push(`task ${item.taskId}`);
	if (item.replyTo) refs.push(`reply to ${item.replyTo}`);
	const parts = payloadParts(item.payload);
	return [
		head.join("  "),
		...(refs.length ? [`  ${refs.join("  ")}`] : []),
		...(parts.length
			? untrustedBlock(
					`from ${peerLabel(book, item.senderDeviceId)}`,
					parts,
					columns(ctx),
					options.maxLines ?? 10,
				)
			: []),
	];
}

export function sentLines(
	ctx: CliContext,
	book: ContactBook,
	item: SentItem,
): string[] {
	return [
		`> ${formatTime(item.createdMs)}  to ${peerLabel(book, item.recipientDeviceId)}  ${item.kind}  item ${item.itemId}  ${sentState(item)}`,
		...untrustedBlock(
			"sent by this device",
			payloadParts(item.payload),
			columns(ctx),
			10,
		),
	];
}

// ---- tasks ----

export function taskJson(book: ContactBook, t: TaskRecord) {
	return {
		taskId: t.taskId,
		direction: t.direction,
		peer: peerJson(book, t.peerDeviceId),
		status: t.status,
		state: t.state,
		threadId: t.threadId,
		requestItemId: t.requestItemId,
		deliveryClass: t.deliveryClass,
		policyEffect: t.policyEffect,
		resultCheck: t.resultCheck,
		pendingQuestionItemId: t.pendingQuestionItemId,
		outcomeSent: t.outcomeSent,
		error: t.error,
		createdAt: t.createdAt,
		updatedAt: t.updatedAt,
		finalAt: t.finalAt,
		/** Contact- or agent-supplied: title, open question, outcome. */
		untrusted: t.untrusted,
	};
}

/** One line per task: direction, status, peer, id, quoted title. */
export function taskLine(book: ContactBook, t: TaskRecord): string {
	const dir = t.direction === "out" ? "to  " : "from";
	return `${t.status.padEnd(15)} ${dir} ${peerLabel(book, t.peerDeviceId)}  task ${t.taskId}  ${quoted(t.untrusted.title, 60)}`;
}

export function taskDetailLines(
	ctx: CliContext,
	book: ContactBook,
	t: TaskRecord,
): string[] {
	const lines = [
		`Task:      ${t.taskId}`,
		`Direction: ${t.direction === "out" ? "sent to" : "received from"} ${peerLabel(book, t.peerDeviceId)}`,
		`Status:    ${t.status}`,
		`Created:   ${formatTime(t.createdAt)}`,
		`Updated:   ${formatTime(t.updatedAt)}`,
	];
	if (t.threadId) lines.push(`Thread:    ${t.threadId}`);
	if (t.policyEffect) {
		lines.push(
			`Policy:    ${t.policyEffect}${t.direction === "in" ? `, result check ${t.resultCheck ? "on" : "off"}` : ""}`,
		);
	}
	if (t.outcomeSent) lines.push(`Outcome:   ${t.outcomeSent}`);
	if (t.error) lines.push(`Error:     ${sanitizeForTerminal(t.error)}`);
	const origin =
		t.direction === "out"
			? `from ${peerLabel(book, t.peerDeviceId)}`
			: "from the sender and this device";
	const u = t.untrusted;
	const parts: [string, string][] = [["Title", u.title]];
	if (u.pendingQuestion) parts.push(["Open question", u.pendingQuestion]);
	if (u.outcome) parts.push(...payloadParts(u.outcome));
	lines.push(...untrustedBlock(origin, parts, columns(ctx), 40));
	return lines;
}
