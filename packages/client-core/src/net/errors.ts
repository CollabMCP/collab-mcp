import type { ErrorCode } from "@collab-mcp/protocol";

export type NetErrorCode =
	/** The server could not be reached, or answered 5xx. */
	| "unavailable"
	/** The server answered an HTTP error (see `status` and `protocolCode`). */
	| "http_error"
	/** The server's answer did not match the protocol. */
	| "bad_response"
	/** No connection to the server (not started, or reconnecting). */
	| "not_connected"
	/** The connection stopped for good (see the connection state). */
	| "stopped"
	/** The server answered a `send` with an error frame (see `protocolCode`). */
	| "send_failed"
	/** No answer to a `send` in time. */
	| "send_timeout"
	/** The connection dropped before the server answered a live-only send. */
	| "connection_lost"
	/** The recipient is not an active contact (unknown, removed or needs reconnecting). */
	| "unknown_contact"
	/**
	 * The recipient removed this device as a contact (the server no longer
	 * lists the link). `detail` says so in plain words; connect again with a code.
	 */
	| "contact_removed"
	/** The challenge named another server than the one configured. */
	| "server_mismatch"
	/** Invalid argument from the caller. */
	| "invalid_argument";

export class NetError extends Error {
	readonly code: NetErrorCode;
	readonly status: number | undefined;
	readonly protocolCode: ErrorCode | undefined;
	/** Human-readable detail (also in `message`, after the code). */
	readonly detail: string | undefined;

	constructor(
		code: NetErrorCode,
		detail?: string,
		extra: { status?: number; protocolCode?: ErrorCode } = {},
	) {
		super(detail ? `${code}: ${detail}` : code);
		this.name = "NetError";
		this.code = code;
		this.status = extra.status;
		this.protocolCode = extra.protocolCode;
		this.detail = detail;
	}
}
