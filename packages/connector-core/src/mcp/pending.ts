// The short line appended to tool results: only what belongs to a flow the
// user started (a connect code someone used, a finished connect window) and
// handoff notes of threads moved to this session. Incoming items are not
// listed here: the hooks and the watcher deliver them, with ids, exactly once
// (hooks/pending.ts), and collab's own state (dropped items, connection)
// stays out of the conversation (shown by `account` status instead).
import type { ServerState } from "./context.ts";
import type { ElicitationBridge } from "./elicitation.ts";
import { plural } from "./format.ts";

const DROP_REASONS: Record<string, string> = {
	removed_contact: "from removed contacts",
	unverified: "from devices that are not verified contacts",
	needs_reconnecting: "from contacts that need reconnecting",
	unknown_sender: "from unknown devices",
	malformed: "that were malformed",
	rejected: "that failed verification",
	store_failed: "that could not be stored",
};

/**
 * "2 items from removed contacts, 1 item from ...": counts by reason only
 * (never names or content).
 */
export function droppedText(counts: Readonly<Record<string, number>>): string {
	return Object.entries(counts)
		.filter(([, n]) => n > 0)
		.map(
			([reason, n]) =>
				`${plural(n, "item")} ${DROP_REASONS[reason] ?? "for another reason"}`,
		)
		.join(", ");
}

export function pendingLine(
	bridge: ElicitationBridge,
	state: ServerState,
): string | undefined {
	const parts: string[] = [];
	const held = bridge.heldCount();
	if (held > 0) {
		parts.push(
			'A device used your connect code and waits for the user\'s confirmation: call connect with action "wait" now.',
		);
	}
	if (state.connect?.result) {
		parts.push(
			'The connect window finished: call connect with action "status" for the result.',
		);
	}
	parts.push(...state.notices.splice(0));
	return parts.length > 0 ? `[collab] ${parts.join(" ")}` : undefined;
}
