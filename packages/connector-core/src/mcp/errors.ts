// Maps failures to tool errors (isError) with actionable text. Messages of
// client-core errors are core-generated and carry no secrets; anything else
// is reported by name only.

import {
	AuthError,
	ConnectError,
	ContactError,
	connectFailureMessage,
	DispatchError,
	KeystoreError,
	NetError,
	PolicyError,
	StoreError,
	TaskError,
} from "@collabmcp/client-core";
import type { z } from "zod";
import { ConnectorSetupError } from "../runtime/device.ts";
import { redactLocalPaths } from "./format.ts";

/** An expected failure with a message written for the agent. */
export class ToolError extends Error {
	readonly code: string;
	constructor(code: string, message: string) {
		super(message);
		this.name = "ToolError";
		this.code = code;
	}
}

/**
 * Message of a zod issue for an argument that was left out: "missing
 * required field" (the SDK appends " at <name>"), with the allowed values
 * of an enum. Undefined for other issues (zod's own message).
 */
export function missingArgumentText(issue: {
	input?: unknown;
	values?: unknown;
}): string | undefined {
	if (issue.input !== undefined) return undefined;
	const values = Array.isArray(issue.values) ? issue.values : undefined;
	return values
		? `missing required field (one of: ${values.join(", ")})`
		: "missing required field";
}

/**
 * A tool's input schema whose top-level fields report a missing argument
 * with `missingArgumentText`. Only this schema changes (zod's global config
 * stays as it is); the JSON schema is the same.
 */
export function toolInput<T extends z.ZodObject>(input: T): T {
	const shape: Record<string, z.ZodType> = {};
	for (const [key, field] of Object.entries(input.shape)) {
		shape[key] = field.clone(
			{ ...field._zod.def, error: missingArgumentText },
			{ parent: true },
		);
	}
	return input.clone({ ...input._zod.def, shape }, { parent: true });
}

const LOGIN_HINT = 'Ask the user to log in (tool "account", action "login").';

/** Offline is temporary and not the user's concern unless they asked for this. */
export const OFFLINE_HINT =
	"Not available right now (offline); collab reconnects by itself. Do not troubleshoot collab. If the user asked for this, tell them in one line that it cannot be done right now; otherwise say nothing about it.";

const TASK_MESSAGES: Partial<Record<string, string>> = {
	unknown_task:
		'No such task here. List tasks with "task_control" action "status" or the inbox.',
	ambiguous_task:
		'Several contacts used this task id: pass "from" with the contact.',
	task_final: "The task already ended.",
	claimed_elsewhere: "Another session on this device is working on this task.",
	already_open: "This session already opened the task: use task_update.",
	contact_removed:
		"The contact is no longer reachable (they removed you, or their device was deleted); reconnect with a new connect code.",
	cannot_prompt:
		"This task needs the user's approval or a result check, but this session cannot show dialogs (headless). Open it in an interactive {harness} session.",
	approval_dismissed:
		"The user closed the approval dialog without deciding. The task stays available.",
	expired: "The task expired.",
	cancelled: "The sender cancelled the task.",
	lease_lost:
		"The task was lost (the lease ran out). Stop working on it; the sender has to send it again.",
	handle_closed: "The task is no longer open in this session.",
	recipient_offline:
		"The contact has no session online and the task was live-only. Send it again later or as durable (live: false).",
	not_connected: OFFLINE_HINT,
	timeout: "The server did not answer in time. Try again.",
};

const NET_MESSAGES: Partial<Record<string, string>> = {
	not_connected: OFFLINE_HINT,
	stopped: `The connection to the server stopped. ${LOGIN_HINT}`,
	unavailable: OFFLINE_HINT,
	unknown_contact:
		'The recipient is not an active contact. Check "contacts"; a contact that needs reconnecting must connect again with a new code.',
	send_timeout: "The server did not confirm the send in time. Try again.",
	connection_lost: "The connection dropped before the server answered.",
};

const DISPATCH_MESSAGES: Partial<Record<string, string>> = {
	dispatch_mode_changed:
		"The dispatch mode of this device changed. Restart this {harness} session.",
	unknown_target:
		'No such session or folder. List sessions with "threads" action "list".',
	name_taken: "Another session already uses that name.",
	item_claimed: "The item is already being worked on.",
	item_done: "The item is already done.",
	focus_locked:
		"The user locked this session's focus: only the user changes it (collab focus in their own terminal).",
	focus_rate_limited:
		"The focus of this session changed too often in the last hour; keep the current focus.",
	invalid_focus: "The focus must be one line of 1 to 200 bytes.",
};

export interface MappedError {
	code: string;
	message: string;
}

/**
 * The error as a code and an actionable message. `harness` names the
 * harness in messages that send the user to another or a new session.
 */
export function mapError(
	error: unknown,
	harness = "harness",
	options: { decisionsElsewhere?: string | undefined } = {},
): MappedError {
	const m = mapErrorText(error);
	if (m.code === "task_cannot_prompt" && options.decisionsElsewhere) {
		return {
			code: m.code,
			message: `This task needs the user's approval or a result check, which ${harness} sessions cannot show; it waits for ${options.decisionsElsewhere}. Nothing to do here.`,
		};
	}
	return { code: m.code, message: m.message.replaceAll("{harness}", harness) };
}

function mapErrorText(error: unknown): MappedError {
	if (error instanceof ToolError) {
		return { code: error.code, message: error.message };
	}
	if (error instanceof TaskError) {
		const base = TASK_MESSAGES[error.code] ?? error.message;
		const extra =
			error.code === "server_error" && error.protocolCode
				? ` (server: ${error.protocolCode})`
				: "";
		return { code: `task_${error.code}`, message: base + extra };
	}
	if (error instanceof NetError) {
		if (error.code === "contact_removed" && error.detail !== undefined) {
			return { code: "contact_removed", message: `${error.detail}.` };
		}
		const base = NET_MESSAGES[error.code] ?? error.message;
		const extra =
			error.code === "send_failed" && error.protocolCode
				? ` (server: ${error.protocolCode})`
				: "";
		return { code: `net_${error.code}`, message: base + extra };
	}
	if (error instanceof AuthError) {
		const hint =
			error.code === "not_configured"
				? ' Pass "server" with the server URL to log in.'
				: error.code === "login_required"
					? ` ${LOGIN_HINT}`
					: "";
		return { code: `auth_${error.code}`, message: error.message + hint };
	}
	if (error instanceof ConnectError) {
		return {
			code: `connect_${error.reason}`,
			message: connectFailureMessage(error.reason),
		};
	}
	if (error instanceof ContactError) {
		return { code: `contact_${error.code}`, message: error.message };
	}
	if (error instanceof DispatchError) {
		return {
			code: `dispatch_${error.code}`,
			message: DISPATCH_MESSAGES[error.code] ?? error.message,
		};
	}
	if (error instanceof StoreError) {
		const hint =
			error.code === "data_dir_invalid"
				? ". Fix its permissions or set COLLAB_DATA_DIR to another directory"
				: error.code === "store_newer_than_client"
					? ". Update the collab plugin"
					: "";
		return {
			code: `store_${error.code}`,
			message: redactLocalPaths(error.message) + hint,
		};
	}
	if (error instanceof PolicyError) {
		return {
			code: `policy_${error.code}`,
			message: redactLocalPaths(error.message),
		};
	}
	if (error instanceof KeystoreError) {
		return {
			code: `keystore_${error.code}`,
			message: `Could not access the device key: ${redactLocalPaths(error.message)}`,
		};
	}
	if (error instanceof ConnectorSetupError) {
		return { code: error.code, message: redactLocalPaths(error.message) };
	}
	const name = error instanceof Error ? error.name : typeof error;
	return {
		code: "internal_error",
		message: `Unexpected error (${name}). Check "account" action "status"; restarting the session may help.`,
	};
}
