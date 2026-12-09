// Structured data (spec/signals.md): what the agent passes as `data` of a
// message or as a signal, and how received data is shown (as untrusted text).

import { ItemData, type TaskHints } from "@collabmcp/protocol";
import { z } from "zod";
import { ToolError } from "../errors.ts";

/** Tool input of structured data: the body is any JSON value. */
export const DataInput = z.strictObject({
	type: z
		.string()
		.min(3)
		.max(128)
		.describe(
			'What the data is, as "<namespace>.<name>" in lowercase, e.g. "myapp.calendar_slot" (namespace "collab" is reserved)',
		),
	body: z
		.unknown()
		.optional()
		.describe("Any JSON value (at most 64 KiB once encoded)"),
});
export type DataInput = z.infer<typeof DataInput>;

/** The protocol value of tool input; ToolError when it is not valid data. */
export function toItemData(input: DataInput): ItemData {
	let body: string | undefined;
	if (input.body !== undefined) {
		try {
			body = JSON.stringify(input.body);
		} catch {
			body = undefined;
		}
		if (body === undefined) {
			throw new ToolError("invalid_data", "data.body must be a JSON value.");
		}
	}
	const parsed = ItemData.safeParse({
		type: input.type,
		...(body !== undefined ? { body } : {}),
	});
	if (!parsed.success) {
		const issue = parsed.error.issues[0];
		throw new ToolError(
			"invalid_data",
			`Invalid data${issue ? ` (${issue.path.join(".") || "data"}: ${issue.message})` : ""}.`,
		);
	}
	return parsed.data;
}

/** Received data as text for the agent (shown inside an untrusted frame). */
export function dataText(data: ItemData): string {
	return `Data (${data.type}):\n${data.body ?? "(no body)"}`;
}

/**
 * The content of an outgoing item for the content check: its text and its
 * data, so data cannot carry what the check would stop in the text.
 */
export function checkedContent(
	text: string,
	data?: ItemData,
	hints?: TaskHints,
): string {
	const parts = [text];
	if (data) parts.push(`[data ${data.type}]\n${data.body ?? ""}`);
	// Hints reach the contact too (the topic is free text): checked as well.
	if (hints && Object.keys(hints).length > 0)
		parts.push(`[hints]\n${JSON.stringify(hints)}`);
	return parts.filter((p) => p !== "").join("\n\n");
}
