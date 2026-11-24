export type TaskErrorCode =
	/** Invalid argument from the caller. */
	| "invalid_argument"
	/** No task request with this item or task id in the inbox / task log. */
	| "unknown_task"
	/** More than one sender used this task id: pass the sender device id. */
	| "ambiguous_task"
	/** The task already reached a final state (see `state`). */
	| "task_final"
	/** Another instance of this device holds the claim lease. */
	| "claimed_elsewhere"
	/** This process already has an open handle (or an open in progress) for the task. */
	| "already_open"
	/**
	 * The task needs a dialog with the user (or this instance cannot prompt and
	 * did not register for unattended tasks), and no user can be asked here.
	 * Nothing was claimed, or the lease was released.
	 */
	| "cannot_prompt"
	/** The user closed the approval prompt without answering; the lease was released. */
	| "approval_dismissed"
	/** The sender is no longer an active (trusted) contact; nothing was claimed. */
	| "contact_not_active"
	/** The recipient removed this device as a contact; connect again with a code. */
	| "contact_removed"
	/** Free-text progress is off while the task's result check is on. */
	| "free_text_not_allowed"
	/** A deadline expired the task. */
	| "expired"
	/** The sender cancelled the task. */
	| "cancelled"
	/**
	 * The execution lease was lost. Never retried automatically: side effects
	 * may have happened; the sender has to resubmit.
	 */
	| "lease_lost"
	/** The handle is closed (task finished, lost, or closed by the caller or the engine). */
	| "handle_closed"
	/** The task is not in a state that allows this operation. */
	| "invalid_state"
	/** A live-only task was rejected: no recipient instance was online. */
	| "recipient_offline"
	/** The server refused a task frame (see `protocolCode`). */
	| "server_error"
	/** No answer in time (from the server, or from the sender for a question). */
	| "timeout"
	/** Not connected to the server. */
	| "not_connected";

const MAX_REASON_LENGTH = 120;

/** A short, single-line, printable ASCII reason (or undefined). */
function sanitizeReason(reason: string | undefined): string | undefined {
	if (reason === undefined) return undefined;
	const s = reason
		.replace(/[^\x20-\x7e]+/g, " ")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, MAX_REASON_LENGTH);
	return s === "" ? undefined : s;
}

/** Protocol error codes are short snake_case words; anything else is dropped. */
function sanitizeProtocolCode(code: string | undefined): string | undefined {
	return code !== undefined && /^[a-z][a-z0-9_]{0,63}$/.test(code)
		? code
		: undefined;
}

/**
 * Error of the task engine. The message is built from the code and a short
 * reason written by the client core only; text from the server or a contact
 * never ends up in it.
 */
export class TaskError extends Error {
	readonly code: TaskErrorCode;
	/** Error code of the server's error frame, when there was one (validated). */
	readonly protocolCode: string | undefined;
	/** Sanitized short reason (core-generated). */
	readonly reason: string | undefined;

	constructor(
		code: TaskErrorCode,
		reason?: string,
		extra: { protocolCode?: string | undefined } = {},
	) {
		const r = sanitizeReason(reason);
		super(r ? `${code}: ${r}` : code);
		this.name = "TaskError";
		this.code = code;
		this.reason = r;
		this.protocolCode = sanitizeProtocolCode(extra.protocolCode);
	}
}
