/**
 * Error codes for crypto failures.
 *
 * - `invalid_input`: a caller-supplied argument has the wrong type or length
 *   (programming error or malformed local data).
 * - `open_failed`: HPKE decryption/authentication failed (wrong sender, wrong
 *   recipient, tampered ciphertext or enc, wrong aad, malformed input).
 * - `seal_failed`: HPKE encryption failed (for example a low-order recipient key).
 * - `unwrap_failed`: wrapped device keys could not be decrypted (wrong wrapping
 *   key, tampering, truncation).
 * - `unsupported_version`: wrapped device keys use an unknown format version.
 */
export type CryptoErrorCode =
	| "invalid_input"
	| "open_failed"
	| "seal_failed"
	| "unwrap_failed"
	| "unsupported_version";

/**
 * The only error type thrown by this module for crypto failures. Messages never
 * contain key material, and underlying library errors are not attached, so a
 * failure reveals nothing beyond its code.
 */
export class CryptoError extends Error {
	readonly code: CryptoErrorCode;

	constructor(code: CryptoErrorCode, message: string) {
		super(message);
		this.name = "CryptoError";
		this.code = code;
	}
}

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
	/** An internal invariant does not hold (should never happen). */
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

/**
 * Machine-readable reason for a failed group (MLS) operation (spec/groups.md).
 *
 * - `invalid_input`: a malformed argument.
 * - `mls_failed`: the MLS library refused the operation or the message.
 * - `rule_violation`: a commit or group breaks collab's membership rules.
 * - `wrong_group`: the state, Welcome or GroupInfo is of another group.
 * - `wrong_sender`: a Welcome or message from an unexpected device.
 * - `no_pending_commit`: nothing to merge.
 * - `state_failed`: an encrypted state or identity could not be decrypted.
 */
export type MlsErrorCode =
	| "invalid_input"
	| "mls_failed"
	| "rule_violation"
	| "wrong_group"
	| "wrong_sender"
	| "no_pending_commit"
	| "state_failed";

/** Error thrown by the group (MLS) functions. Messages never contain secrets. */
export class MlsError extends Error {
	readonly code: MlsErrorCode;

	constructor(code: MlsErrorCode, message: string) {
		super(message);
		this.name = "MlsError";
		this.code = code;
	}
}

// ---- module-internal (not exported from index.ts) ----

const MLS_CODES: ReadonlySet<string> = new Set<MlsErrorCode>([
	"invalid_input",
	"mls_failed",
	"rule_violation",
	"wrong_group",
	"wrong_sender",
	"no_pending_commit",
	"state_failed",
]);

/** Runs a call into the WebAssembly module and turns its failures into MlsError. */
export function callMls<T>(fn: () => T): T {
	try {
		return fn();
	} catch (thrown) {
		const failure = parseFailure(thrown, MLS_CODES);
		if (failure === undefined) throw thrown;
		throw new MlsError(failure.code as MlsErrorCode, failure.message);
	}
}

const CRYPTO_CODES: ReadonlySet<string> = new Set<CryptoErrorCode>([
	"invalid_input",
	"open_failed",
	"seal_failed",
	"unwrap_failed",
	"unsupported_version",
]);

const CPACE_CODES: ReadonlySet<string> = new Set<CpaceErrorCode>([
	"INVALID_PARAMS",
	"INVALID_MESSAGE",
	"INVALID_POINT",
	"REFLECTION",
	"CONFIRMATION_FAILED",
	"STATE_CONSUMED",
	"INTERNAL",
]);

/**
 * The WebAssembly module reports a failure by throwing the string
 * "<code>\n<message>". Returns its two parts, or undefined for anything else
 * (for example a WebAssembly trap), which callers must rethrow unchanged.
 */
function parseFailure(
	thrown: unknown,
	codes: ReadonlySet<string>,
): { code: string; message: string } | undefined {
	if (typeof thrown !== "string") return undefined;
	const split = thrown.indexOf("\n");
	if (split < 0) return undefined;
	const code = thrown.slice(0, split);
	if (!codes.has(code)) return undefined;
	return { code, message: thrown.slice(split + 1) };
}

/** Runs a call into the WebAssembly module and turns its failures into CryptoError. */
export function callCrypto<T>(fn: () => T): T {
	try {
		return fn();
	} catch (thrown) {
		const failure = parseFailure(thrown, CRYPTO_CODES);
		if (failure === undefined) throw thrown;
		throw new CryptoError(failure.code as CryptoErrorCode, failure.message);
	}
}

/** The CpaceError for a failure thrown by the WebAssembly module, if it is one. */
export function toCpaceError(thrown: unknown): CpaceError | undefined {
	const failure = parseFailure(thrown, CPACE_CODES);
	if (failure === undefined) return undefined;
	return new CpaceError(failure.code as CpaceErrorCode, failure.message);
}

/** Runs a call into the WebAssembly module and turns its failures into CpaceError. */
export function callCpace<T>(fn: () => T): T {
	try {
		return fn();
	} catch (thrown) {
		const error = toCpaceError(thrown);
		if (error === undefined) throw thrown;
		throw error;
	}
}
