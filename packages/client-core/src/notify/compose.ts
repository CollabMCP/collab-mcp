// Turns a metadata-only request into the fixed notification text. This is the
// only place notification text is produced: callers cannot pass free text.

import { sanitizeText, toTag } from "./sanitize.ts";
import type { NotifyInput, NotifyKind } from "./types.ts";

/** Fixed title of every notification; the sender only appears in the body. */
export const APP_NAME = "collab";
export const MAX_SENDER_LENGTH = 40;
export const MAX_NOTIFY_ID_LENGTH = 256;
/** Counts above this are shown as "999+". */
export const MAX_SHOWN_COUNT = 999;
/** Tag used for the "N new items" summary of coalesced notifications. */
export const SUMMARY_TAG = "collab-summary";

export const NOTIFY_KINDS: readonly NotifyKind[] = [
	"message",
	"task",
	"result",
	"question",
	"items",
];

declare const composedBrand: unique symbol;

/**
 * Text ready for an OS notification. Only `composeNotification` and
 * `composeSummary` create it, so OS command builders never see caller text.
 */
export interface ComposedNotification {
	readonly title: typeof APP_NAME;
	readonly body: string;
	readonly tag: string;
	readonly [composedBrand]: true;
}

function make(body: string, tag: string): ComposedNotification {
	return { title: APP_NAME, body, tag } as ComposedNotification;
}

function isKind(value: unknown): value is NotifyKind {
	return (
		typeof value === "string" &&
		(NOTIFY_KINDS as readonly string[]).includes(value)
	);
}

function countText(count: number): string {
	return count > MAX_SHOWN_COUNT ? `${MAX_SHOWN_COUNT}+` : String(count);
}

/** A positive integer count, or undefined if absent or malformed. */
function validCount(count: unknown): number | undefined {
	return typeof count === "number" && Number.isInteger(count) && count > 0
		? count
		: undefined;
}

/** Why a request is invalid, or undefined if it is acceptable. */
export function checkNotifyInput(input: unknown): string | undefined {
	if (typeof input !== "object" || input === null) return "bad request";
	const { id, kind } = input as Partial<NotifyInput>;
	if (typeof id !== "string" || id.length === 0) return "bad notification id";
	if (id.length > MAX_NOTIFY_ID_LENGTH) return "bad notification id";
	if (!isKind(kind)) return "bad notification kind";
	return undefined;
}

/** Fixed text for one item, or undefined if the request is invalid. */
export function composeNotification(
	input: NotifyInput,
): ComposedNotification | undefined {
	if (checkNotifyInput(input) !== undefined) return undefined;
	const sender = sanitizeText(input.senderName, MAX_SENDER_LENGTH);
	const from = sender === "" ? "" : ` from ${sender}`;
	let body: string;
	switch (input.kind) {
		case "message":
			body = `New message${from}`;
			break;
		case "task":
			body = `New task${from}`;
			break;
		case "result":
			body = `Task result${from}`;
			break;
		case "question":
			body = `New question${from}`;
			break;
		default: {
			const count = validCount(input.count);
			body =
				count === undefined
					? `New items${from}`
					: `${countText(count)} new ${count === 1 ? "item" : "items"}${from}`;
		}
	}
	return make(body, toTag(input.id));
}

/** Number of items a request stands for (used when folding into a summary). */
export function itemCount(input: NotifyInput): number {
	return input.kind === "items" ? (validCount(input.count) ?? 1) : 1;
}
