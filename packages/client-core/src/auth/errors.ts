export type AuthErrorCode =
	/** The server URL is malformed or not https (http only for loopback). */
	| "invalid_server_url"
	/** No server is configured yet. */
	| "not_configured"
	/** The device is registered with an account on another server. */
	| "server_change_refused"
	/** The discovery document is unreachable or invalid. */
	| "discovery_failed"
	/** The browser did not complete the login in time. */
	| "login_timeout"
	/** The login was cancelled by the caller. */
	| "login_cancelled"
	/**
	 * The callback's state did not match (possible CSRF). Not raised by
	 * startLogin any more: such a request is refused and the login keeps
	 * waiting. Kept for callers that match on it.
	 */
	| "state_mismatch"
	/** The callback named another issuer than the server's (mix-up attack). */
	| "issuer_mismatch"
	/** The authorization server returned an error to the callback. */
	| "authorization_denied"
	/** The token endpoint rejected the request or answered garbage. */
	| "token_exchange_failed"
	/** The refresh token was rejected (expired, revoked, reuse detected). */
	| "login_required"
	/** The control plane or server could not be reached. */
	| "unavailable"
	/** The login belongs to another account than the one this device is registered with. */
	| "account_mismatch"
	/** The server refused the device registration. */
	| "registration_failed"
	/** The account row is unreadable. */
	| "store_corrupt";

const MESSAGES: Record<AuthErrorCode, string> = {
	invalid_server_url: "invalid server URL",
	not_configured: "no server configured: log in first",
	server_change_refused:
		"this device is registered with another server; use another data directory",
	discovery_failed: "could not read the server's discovery document",
	login_timeout: "the login was not completed in time",
	login_cancelled: "the login was cancelled",
	state_mismatch: "the login callback did not match this login attempt",
	issuer_mismatch: "the login callback came from an unexpected issuer",
	authorization_denied: "the login was denied",
	token_exchange_failed: "the token request failed",
	login_required: "the login expired or was revoked: please log in again",
	unavailable: "the server could not be reached",
	account_mismatch:
		"this device is registered with another account; use another data directory",
	registration_failed: "the server refused the device registration",
	store_corrupt: "the stored account data is inconsistent",
};

export class AuthError extends Error {
	readonly code: AuthErrorCode;

	constructor(code: AuthErrorCode, detail?: string) {
		super(detail ? `${MESSAGES[code]} (${detail})` : MESSAGES[code]);
		this.name = "AuthError";
		this.code = code;
	}
}
