// The user-confirmed way to change the local opt-in to control-plane vouches.
//
// @security Turning the opt-in on loosens the trust rule (contacts.ts): keys
// the control plane vouches for are then accepted without a code. Like a
// policy change, it is applied only after the user confirmed a
// `policy_change` prompt whose description is generated here from local data
// (never by the model). Turning it off only tightens trust and needs no
// prompt. Connectors and the CLI use this function; the raw
// `ContactBook.setTrustControlPlaneVouches` is for tests (and installers that
// own the device store). A deployment that starts the client as a child
// process pins the setting instead with COLLAB_TRUST_CONTROL_PLANE_VOUCHES
// (contacts.ts): while it is set, this function changes nothing (`pinned`).

import {
	POLICY_CHANGE_OPTIONS,
	type PolicyChangePrompt,
	type UserPrompter,
} from "../policy/prompt.ts";
import type { ContactBook } from "./contacts.ts";

/** `action` of the `policy_change` prompt that asks for this setting. */
export const TRUST_VOUCHES_ACTION = "trust_control_plane_vouches";

export interface TrustVouchesChangeOutcome {
	/**
	 * `applied`: the setting is now `on`. `unchanged`: it already was.
	 * `cannot_prompt`, `dismissed`, `rejected`: nothing changed (the user
	 * was not asked, closed the prompt, or said no). `stale`: the setting
	 * changed while the prompt was open; nothing was written. `pinned`:
	 * COLLAB_TRUST_CONTROL_PLANE_VOUCHES fixes the setting; nothing was
	 * asked or written.
	 */
	status:
		| "pinned"
		| "applied"
		| "unchanged"
		| "cannot_prompt"
		| "dismissed"
		| "rejected"
		| "stale";
	/** The setting after the call. */
	on: boolean;
	/** The core-generated description (shown in the prompt when one was shown). */
	description: string;
	/**
	 * Contacts the change affects: turning on, the unverified contacts only
	 * listed by the server (each becomes trusted if the control plane vouches
	 * for it); turning off, the contacts trusted through a vouch now.
	 */
	affected: number;
}

function count(book: ContactBook, on: boolean): number {
	return book
		.list()
		.filter((c) =>
			on
				? c.status === "unverified" && c.keySource === "server"
				: c.keySource === "vouched",
		).length;
}

function plural(n: number, one: string, many: string): string {
	return `${n} ${n === 1 ? one : many}`;
}

/** The text the user confirms; generated from local data only. */
export function describeTrustVouchesChange(
	on: boolean,
	affected: number,
): string {
	return on
		? `Trust contacts the control plane (the server operator) vouches for, without connecting by code: their keys are then accepted on the server's word. ${plural(affected, "contact is", "contacts are")} only listed by the server now; each becomes trusted at the next contact sync if the control plane vouches for it, and so does any device it vouches for later.`
		: `Stop trusting contacts vouched for by the control plane. ${plural(affected, "contact becomes", "contacts become")} unverified at once until connected with a code.`;
}

/**
 * Changes the local opt-in to control-plane vouches. Turning it on needs a
 * `policy_change` prompt answered "confirm"; without a user who can be
 * prompted it is refused (`cannot_prompt`). Turning it off is applied at
 * once (it only tightens trust). The caller syncs contacts afterwards when
 * it wants vouched contacts to appear now.
 */
export async function requestTrustVouchesChange(
	book: ContactBook,
	prompter: UserPrompter,
	on: boolean,
): Promise<TrustVouchesChangeOutcome> {
	if (typeof on !== "boolean") throw new TypeError("expected a boolean");
	const current = book.trustsControlPlaneVouches();
	const affected = count(book, on);
	const description = describeTrustVouchesChange(on, affected);
	const result = (status: TrustVouchesChangeOutcome["status"]) => ({
		status,
		on: book.trustsControlPlaneVouches(),
		description,
		affected,
	});
	if (current === on) return result("unchanged");
	// The deployment fixed it (trusted base): no dialog can override it.
	if (book.trustVouchesPinned()) return result("pinned");
	if (!on) {
		book.setTrustControlPlaneVouches(false);
		return result("applied");
	}
	if (!prompter.canPrompt()) return result("cannot_prompt");
	const prompt: PolicyChangePrompt = {
		kind: "policy_change",
		subject: { scope: "default" },
		action: TRUST_VOUCHES_ACTION,
		description,
		// Only the CLI turns this on (the user typed the command).
		proposedBy: "user",
		warnings: [
			"Contacts the control plane links to you will be trusted without a connect code.",
		],
		options: POLICY_CHANGE_OPTIONS,
	};
	const response: unknown = await prompter.ask(prompt);
	// Own properties only; anything malformed counts as no confirmation.
	const field = (name: string): unknown =>
		response !== null &&
		typeof response === "object" &&
		Object.hasOwn(response, name)
			? (response as Record<string, unknown>)[name]
			: undefined;
	if (field("kind") !== "policy_change") return result("dismissed");
	if (field("dismissed") === true) return result("dismissed");
	if (field("choice") !== "confirm") return result("rejected");
	if (book.trustsControlPlaneVouches() !== current) return result("stale");
	book.setTrustControlPlaneVouches(true);
	return result("applied");
}
