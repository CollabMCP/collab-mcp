import { CpaceError } from "./errors.ts";

/** Number of secret digits in a connect code (e.g. `8741` in `bob#25-8741`). */
export const CONNECT_SECRET_DIGITS = 4;

/**
 * Converts the secret part of a connect code into the CPace password (PRS).
 * Accepts exactly 4 ASCII digits and returns their ASCII bytes (which is also
 * their RFC 8265 OpaqueString encoding). Any other input is rejected.
 */
export function connectSecretToPassword(digits: string): Uint8Array {
	if (typeof digits !== "string" || !/^[0-9]{4}$/.test(digits)) {
		throw new CpaceError(
			"INVALID_PARAMS",
			`connect secret must be exactly ${CONNECT_SECRET_DIGITS} ASCII digits`,
		);
	}
	const out = new Uint8Array(CONNECT_SECRET_DIGITS);
	for (let i = 0; i < CONNECT_SECRET_DIGITS; i++) {
		out[i] = digits.charCodeAt(i);
	}
	return out;
}
