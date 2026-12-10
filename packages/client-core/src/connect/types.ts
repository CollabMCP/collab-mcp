// Connect flow types: results, failure reasons with user-facing messages, and
// the connect prompts (shown by the connector or CLI, never by the model).
//
// Rendering contract for prompters (as for the policy prompts): show the
// core-generated `summary` first and as plain text. Fields marked untrusted
// (self-declared or server-attested text) may only be shown inside a clearly
// delimited block after it.

import type { Contact } from "../contacts/contacts.ts";

/** Why connecting did not end with a new contact. */
export const CONNECT_FAILURES = [
	/** A CPace abort, a bad peer AD, a bad tag, or the peer reported one. */
	"possible_interception",
	/** This device (the typer) could not verify the peer's tag: a typo or an attack. */
	"wrong_code_or_interception",
	/** A user did not confirm the peer identity. */
	"rejected",
	/** The run (or waiting for the server) took too long. */
	"timeout",
	/** The connect window expired before anybody used the code. */
	"expired",
	/** The server or its control plane refused. */
	"denied",
	/** A connection was lost during the run. */
	"disconnected",
	/** Cancelled by the user of this device (a cancel after the join from elsewhere is `possible_interception`). */
	"cancelled",
	/** The typed code does not have the form name#12-3456. */
	"invalid_code",
	/** No open connect window for this code (unknown, used, expired or own). */
	"not_found",
	/** Too many connect attempts or open windows; try later. */
	"rate_limited",
	/** Connecting needs a user who can confirm (an interactive session). */
	"needs_interactive",
	/** This device is not connected to the server. */
	"not_connected",
	/** The server or the peer broke the protocol. */
	"protocol_error",
] as const;
export type ConnectFailure = (typeof CONNECT_FAILURES)[number];

const NEW_CODE = "Generate a new code and try again.";
const INTERCEPTION = `Connection failed, possible interception. ${NEW_CODE}`;

/** User-facing text of each failure (core-generated, plain ASCII). */
export const CONNECT_FAILURE_MESSAGES: Readonly<
	Record<ConnectFailure, string>
> = Object.freeze({
	possible_interception: INTERCEPTION,
	wrong_code_or_interception: `Connection failed: wrong code or possible interception. Check the code with the other person. ${NEW_CODE}`,
	rejected: `Connection failed: the connection was not confirmed on one side (possible interception if neither of you declined). ${NEW_CODE}`,
	timeout: `Connection failed: it took too long (possible interception). ${NEW_CODE}`,
	expired: `The connect code expired before it was used. ${NEW_CODE}`,
	denied: "Connecting is not allowed by the server's policy.",
	disconnected: `Connection failed: the connection to the server was lost (possible interception). ${NEW_CODE}`,
	cancelled: "Connecting was cancelled.",
	invalid_code:
		"That is not a valid connect code. A code looks like bob#25-8741.",
	not_found:
		"No open connect window for this code: it is wrong, already used or expired, or the other device is offline. Ask for a new code.",
	rate_limited: "Too many connect attempts. Wait a minute and try again.",
	needs_interactive:
		"Connecting needs an interactive session where you can confirm the other device.",
	not_connected:
		"This device is not connected to the server. Connect and try again.",
	protocol_error: INTERCEPTION,
});

export function connectFailureMessage(reason: ConnectFailure): string {
	return CONNECT_FAILURE_MESSAGES[reason];
}

/** The peer as authenticated by the PAKE run (from its AD, not from the server). */
export interface VerifiedPeer {
	deviceId: string;
	signingPublicKey: Uint8Array;
	encryptionPublicKey: Uint8Array;
	/** Display name the peer device declared in its AD. Untrusted text. */
	displayName: string;
}

export type ConnectRole = "owner" | "typer";

export type ConnectResult =
	| {
			ok: true;
			role: ConnectRole;
			contact: Contact;
			peer: VerifiedPeer;
			/** Server hint (cw_done): same account as this device. */
			sameAccountHint: boolean;
			/** True when the user confirmed the peer as an own device. */
			ownDevice: boolean;
			/** Server-attested handle of the peer's account (`cw_done.peerHandle`), if any. Untrusted. */
			peerHandle?: string;
			/** Server host the devices met on (`cw_done.serverHost`, else this device's server). */
			serverHost: string;
			/** Things that did not work out after the keys were pinned (invalid names, a label that could not be saved). */
			warnings: string[];
			group?: undefined;
	  }
	/**
	 * A group connect window (spec/connect.md section 8): no contact is made.
	 * The owner added the device (see `warnings`); the typer joins when the
	 * Welcome arrives.
	 */
	| {
			ok: true;
			role: ConnectRole;
			group: { groupId: string; name: string };
			peer: VerifiedPeer;
			serverHost: string;
			warnings: string[];
			contact?: undefined;
	  }
	| {
			ok: false;
			role: ConnectRole;
			reason: ConnectFailure;
			/** User-facing text (CONNECT_FAILURE_MESSAGES, plus the server's reason for `denied`). */
			message: string;
	  };

// ---- prompts ----

export const CONNECT_CONFIRM_OPTIONS = ["accept", "reject"] as const;
export type ConnectConfirmChoice = (typeof CONNECT_CONFIRM_OPTIONS)[number];

export const CONNECT_OWN_DEVICE_OPTIONS = [
	"own_device",
	"not_own_device",
] as const;
export type ConnectOwnDeviceChoice =
	(typeof CONNECT_OWN_DEVICE_OPTIONS)[number];

/** The peer as shown in connect prompts. */
export interface ConnectPromptPeer {
	/** Device id, derived from the PAKE-verified signing key. */
	deviceId: string;
	/** Always true: the device keys were verified with the code. */
	keysVerified: true;
	/** Self-declared by the peer device (untrusted), sanitized, one line. */
	displayName: string;
	/** Server-attested account handle as `handle@host`, when the server sends one. Untrusted. */
	serverAttestedHandle?: string;
	/** The server the devices meet on (host of this device's server URL). */
	serverHost: string;
	/** Local state when this device is already a contact (re-connect). */
	existing?: {
		localName: string;
		status: Contact["status"];
	};
}

/** Asked after a successful PAKE run, before accepting. */
export interface ConnectConfirmPrompt {
	kind: "connect_confirm";
	role: ConnectRole;
	peer: ConnectPromptPeer;
	/**
	 * Typer side: who supplied the code, "user" (typed in a dialog) or
	 * "agent" (passed by the model). Absent on the owner side.
	 */
	codeFrom?: "user" | "agent";
	/** Core-generated explanation (who, what is verified, what is only a hint). */
	summary: string;
	/**
	 * Suggested local friendly name: the server-attested handle when there is
	 * one, else the peer's self-declared display name (sanitized). Only a
	 * suggestion; the user confirms or types the name.
	 */
	suggestedLocalName: string;
	options: readonly ConnectConfirmChoice[];
}

/**
 * Asked after the connection was made, when the server hints that the peer
 * belongs to the same account. Only a "yes" with a label marks it as own device.
 */
export interface ConnectOwnDevicePrompt {
	kind: "connect_own_device";
	peer: ConnectPromptPeer;
	summary: string;
	/** Example labels to suggest ("laptop", "desktop"). */
	suggestedLabels: readonly string[];
	options: readonly ConnectOwnDeviceChoice[];
}

export type ConnectPromptRequest =
	| ConnectConfirmPrompt
	| ConnectOwnDevicePrompt;
export type ConnectPromptKind = ConnectPromptRequest["kind"];

export interface ConnectConfirmAnswer {
	kind: "connect_confirm";
	choice: ConnectConfirmChoice;
	/** Local friendly name for the contact (accept only); stored on this device only. */
	localName?: string;
}

export interface ConnectOwnDeviceAnswer {
	kind: "connect_own_device";
	choice: ConnectOwnDeviceChoice;
	/** Required for "own_device", e.g. "laptop". */
	label?: string;
}

export interface ConnectPromptDismissed {
	kind: ConnectPromptKind;
	dismissed: true;
}

export interface ConnectPromptAnswers {
	connect_confirm: ConnectConfirmAnswer;
	connect_own_device: ConnectOwnDeviceAnswer;
}

export type ConnectPromptResponse<
	K extends ConnectPromptKind = ConnectPromptKind,
> = ConnectPromptAnswers[K] | ConnectPromptDismissed;

/**
 * Shows connect prompts to the user. Kept separate from the policy
 * UserPrompter so existing prompters stay valid; a connector usually
 * implements both on one object.
 */
export interface ConnectPrompter {
	/** False when no user can be asked (headless): connecting is refused. */
	canPrompt(): boolean;
	/**
	 * `options.signal` is aborted when the run ends (failure, cancel, timeout)
	 * before the user answered: close the prompt. The flow then treats the
	 * prompt as dismissed and ignores a later answer.
	 */
	askConnect<R extends ConnectPromptRequest>(
		request: R,
		options?: ConnectPromptOptions,
	): Promise<ConnectPromptResponse<R["kind"]>>;
}

export interface ConnectPromptOptions {
	signal?: AbortSignal;
}
