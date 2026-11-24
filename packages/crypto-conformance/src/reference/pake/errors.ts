/** Machine-readable reason for a CPace failure. */
export type CpaceErrorCode =
	/** A caller-supplied parameter (password, sid, CI, AD, secret code) is malformed. */
	| "INVALID_PARAMS"
	/** A received protocol message is not a well-formed lv_cat(Y, AD) encoding. */
	| "INVALID_MESSAGE"
	/** A received point is not a valid ristretto255 encoding or is the identity element. */
	| "INVALID_POINT"
	/** A received message carries the receiver's own point, or MSGa == MSGb (reflection). */
	| "REFLECTION"
	/** The peer's key confirmation tag is wrong: wrong code, tampering, or an attack. */
	| "CONFIRMATION_FAILED"
	/** The session object was already used (one run, one guess, per object). */
	| "STATE_CONSUMED"
	/** The underlying library is missing a required function (should never happen). */
	| "INTERNAL";

/**
 * Error thrown by the CPace module. Messages never contain secret material.
 * Callers must treat any CpaceError during a run as a failed exchange (fail closed).
 */
export class CpaceError extends Error {
	readonly code: CpaceErrorCode;

	constructor(code: CpaceErrorCode, message: string) {
		super(message);
		this.name = "CpaceError";
		this.code = code;
	}
}
