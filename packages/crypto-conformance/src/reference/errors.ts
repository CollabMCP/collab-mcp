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
