// Pause and resume (the `policy` tool's actions "pause" and "resume").
//
// Pausing hides what contacts send, so a contact's message must not be able
// to make the agent pause collab (prompt injection, to hide later messages):
// every pause and resume is confirmed by the user in a dialog, sessions
// without dialogs refuse (the user runs the CLI in their own terminal), and
// after three unconfirmed pause proposals within an hour it refuses without
// a dialog. The pause itself stays visible: status line, account status and
// one line at the next prompt (hooks/handlers.ts).

import { isPaused, readReportStyle } from "@collab-mcp/client-core";
import { claimNewItems } from "../../hooks/pending.ts";
import { deviceViewOf } from "../../hooks/store.ts";
import {
	countItems,
	nextStepsText,
	renderSummary,
	youHaveText,
} from "../../hooks/summary.ts";
import type { ToolContext } from "../context.ts";
import { ToolError } from "../errors.ts";
import { isoTime } from "../format.ts";

/** Unconfirmed pause proposals per hour before the tool refuses (resume is never limited). */
export const MAX_REFUSED_PAUSES_PER_HOUR = 3;
const WINDOW_MS = 60 * 60_000;
/** Budget for the items that waited, listed in the resume result. */
const RESUME_SUMMARY_CHARS = 8_000;

export const NO_DIALOG_TEXT =
	"Pausing and resuming collab is confirmed by the user in a dialog, and this session cannot show dialogs. The user can pause or resume it with the collab command line (pause / resume, add global for the whole device) in their own terminal.";

/** One line for account status: what is paused, since when. */
export function pauseStatusLine(
	p: { device: number | null; session: number | null } | undefined,
): string {
	if (!p) return "Paused: unknown (could not be read right now)";
	if (p.device !== null && p.session !== null) {
		return `Paused: yes, on the whole device since ${isoTime(p.device)} and this session since ${isoTime(p.session)}`;
	}
	if (p.device !== null) {
		return `Paused: yes, on the whole device since ${isoTime(p.device)} (nothing is reported in any session)`;
	}
	if (p.session !== null) {
		return `Paused: yes, this session since ${isoTime(p.session)} (nothing new is reported here)`;
	}
	return "Paused: no";
}

/** This session's pauses, or undefined when they cannot be read right now. */
export function currentPause(
	rt: ToolContext["rt"],
): { device: number | null; session: number | null } | undefined {
	try {
		return rt.dispatcher.pauseOf(rt.instanceId);
	} catch {
		return undefined;
	}
}

function recentRefusals(ctx: ToolContext, now: number): number[] {
	const kept = ctx.state.pauseRefused.filter((t) => now - t < WINDOW_MS);
	ctx.state.pauseRefused.splice(0, ctx.state.pauseRefused.length, ...kept);
	return kept;
}

/** What waited for this session, claimed so the hooks do not repeat it. */
function waitedText(ctx: ToolContext): string {
	const { rt } = ctx;
	const view = {
		...deviceViewOf(rt.store, { harnessId: rt.harness.id }),
		close() {},
	};
	const items = claimNewItems(view, rt.instanceId, { now: Date.now() });
	if (items.length === 0) return "Nothing waited for this session.";
	return renderSummary({
		head: `While it was paused, this arrived for this session: you have ${youHaveText(countItems(items))}.`,
		tail: nextStepsText(items, { style: readReportStyle(rt.store.db) }),
		items,
		contacts: view.contacts,
		budget: RESUME_SUMMARY_CHARS,
	});
}

export async function pauseAction(
	action: "pause" | "resume",
	global: boolean,
	ctx: ToolContext,
): Promise<string> {
	const { rt, bridge } = ctx;
	const d = rt.dispatcher;
	const now = Date.now();
	const before = d.pauseOf(rt.instanceId);
	// Registered (also while its heartbeat is momentarily stale): a retired
	// helper process or a superseded one has no instance of its own.
	const registered = rt.retired === undefined && !rt.superseded;
	if (!global && !registered) {
		throw new ToolError(
			"not_registered",
			"This session does not take collab items (see account status), so there is nothing to pause or resume here; use global for the whole device.",
		);
	}
	// Nothing to change: no dialog.
	if (action === "pause") {
		if (global && before.device !== null) {
			return `collab is already paused on the whole device since ${isoTime(before.device)}.`;
		}
		if (!global && before.session !== null) {
			return `collab is already paused for this session since ${isoTime(before.session)}.`;
		}
	} else {
		if (global && before.device === null) {
			return before.session !== null
				? `collab is not paused on the whole device, but this session is paused since ${isoTime(before.session)} (resume without global).`
				: "collab is not paused.";
		}
		if (!global && before.session === null) {
			return before.device !== null
				? `This session is not paused on its own, but collab is paused on the whole device since ${isoTime(before.device)}: resume with global to end that.`
				: "collab is not paused.";
		}
	}
	if (!bridge.canPrompt())
		throw new ToolError("needs_interactive", NO_DIALOG_TEXT);
	// Only pausing is limited: resuming makes things visible again, so the
	// user's own resume is never blocked by refused pause proposals.
	if (
		action === "pause" &&
		recentRefusals(ctx, now).length >= MAX_REFUSED_PAUSES_PER_HOUR
	) {
		throw new ToolError(
			"too_many_proposals",
			`The user did not confirm ${MAX_REFUSED_PAUSES_PER_HOUR} pause dialogs within the hour; no dialog was shown. Do not propose it again; the user can pause from their own terminal.`,
		);
	}
	const where = global ? "on this whole device" : "for this session";
	const message =
		action === "pause"
			? [
					`collab: pause collab ${where}?`,
					global
						? "No session reports or is woken by new messages and tasks until you resume; they are still received and kept."
						: "Nothing new from contacts is reported here until you resume; new items go to your other sessions or wait.",
					"Only confirm if you asked for this yourself.",
				].join("\n")
			: [
					`collab: resume collab ${where}?`,
					"New messages and tasks are reported again, starting with what waited.",
				].join("\n");
	const yes = await bridge.confirm({
		message,
		yes: action === "pause" ? "Pause it" : "Resume it",
		no: action === "pause" ? "Keep it on" : "Keep it paused",
	});
	if (!yes) {
		if (action === "pause") ctx.state.pauseRefused.push(now);
		return `The user did not confirm; nothing changed (collab is ${isPaused(before) ? "still paused" : "still on"}).`;
	}
	if (global) d.setDevicePaused(action === "pause");
	else d.setInstancePaused(rt.instanceId, action === "pause");
	const after = d.pauseOf(rt.instanceId);
	if (action === "pause") {
		return global
			? "collab is paused on the whole device: nothing is reported in any session until the user resumes it (messages and tasks are still received and kept)."
			: "collab is paused for this session: nothing new is reported here until the user resumes it; new items go to other sessions or wait.";
	}
	const lead = global
		? "collab is resumed on the whole device."
		: "collab is resumed for this session.";
	if (isPaused(after)) {
		return `${lead} ${pauseStatusLine(after)}: nothing is reported here yet.`;
	}
	return `${lead}\n${waitedText(ctx)}`;
}
