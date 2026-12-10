// Content check for side doors (WP6.4-B finding 3): while a task from a
// contact with the result check on is open on this device, everything else
// the agent sends to that contact (a message, a task request, an answer to a
// question) is checked by the user too, in the same kind of dialog as the
// result and question checks and bound to the content hash. Otherwise an
// injected agent could send the data the result check guards with
// send_message and finish the task with a clean result.

import {
	assertContentSendApproved,
	type ContentCheckWhat,
	type ContentSendApproval,
	requestContentCheck,
	type TaskRecord,
} from "@collabmcp/client-core";
import type { ToolContext } from "../context.ts";
import { ToolError } from "../errors.ts";

/** Open tasks from `peer` (received by this device) with the result check on. */
export function checkedTasksFrom(
	ctx: Pick<ToolContext, "rt">,
	peer: string,
): TaskRecord[] {
	return ctx.rt.engine
		.listTasks({ direction: "in", peerDeviceId: peer, active: true })
		.filter((t) => t.resultCheck);
}

export type OutgoingCheck =
	| { status: "not_needed" }
	| { status: "approved"; approval: ContentSendApproval }
	| { status: "withheld"; text: string };

const WHAT: Record<ContentCheckWhat, string> = {
	message: "message",
	task: "task request",
	answer: "answer",
	signal: "signal",
};

/**
 * Runs the content check when one is needed. "withheld": the user did not
 * let it go out (the text says so, for the tool result). Throws
 * `needs_interactive` when a check is needed but no dialog can be shown.
 */
export async function checkOutgoing(
	ctx: ToolContext,
	peer: string,
	what: ContentCheckWhat,
	content: string,
	group?: { groupId: string; people: number },
): Promise<OutgoingCheck> {
	const checked = checkedTasksFrom(ctx, peer);
	if (checked.length === 0) return { status: "not_needed" };
	const word = WHAT[what];
	if (!ctx.bridge.canPrompt()) {
		throw new ToolError(
			"needs_interactive",
			`A task from this contact with the result check on is open, so the user checks every ${word} to them in a dialog; this session cannot show dialogs. Finish the task first.`,
		);
	}
	const outcome = await requestContentCheck(
		ctx.rt.store,
		ctx.rt.session.contacts.directory,
		ctx.bridge,
		{
			recipient: peer,
			what,
			taskTitle: checked[0]?.untrusted.title ?? "",
			checkedTasks: checked.length,
			content,
			...(group ? { group } : {}),
		},
	);
	if (outcome.status === "answered" && outcome.choice === "send") {
		return { status: "approved", approval: outcome.approval };
	}
	const why =
		outcome.status === "answered"
			? "The user chose not to send it"
			: outcome.status === "dismissed"
				? "The user closed the check dialog"
				: "No dialog could be shown";
	return {
		status: "withheld",
		text: `Not sent: a task from this contact with the result check on is open, so the user checks every ${word} to them. ${why}; nothing was sent. Do not try to send it another way.`,
	};
}

/** What a sent tool result says about the check (so the agent reports it right). */
export function checkNote(check: OutgoingCheck): string {
	return check.status === "approved"
		? " The user checked it in a dialog and approved it."
		: "";
}

/** Throws unless a needed approval matches exactly what is sent. */
export function assertOutgoing(
	check: OutgoingCheck,
	peer: string,
	what: ContentCheckWhat,
	content: string,
): void {
	if (check.status === "approved") {
		assertContentSendApproved(check.approval, peer, what, content);
	}
}

/** The checked text of a task request: title, hints and instructions. */
export function taskCheckText(input: {
	title: string;
	instructions: string;
	hints?: unknown;
}): string {
	const lines = [`Title: ${input.title}`];
	if (input.hints !== undefined) {
		lines.push(`Hints: ${JSON.stringify(input.hints)}`);
	}
	lines.push("", input.instructions);
	return lines.join("\n");
}
