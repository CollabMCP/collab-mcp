import { ed25519 } from "@noble/curves/ed25519.js";
import { assertBytes } from "./bytes.ts";
import { type DeviceKeys, deviceSecrets, KEY_LENGTH } from "./keys.ts";

export const SIGNATURE_LENGTH = 64;

/** Ed25519 (RFC 8032, pure, no context) signature over `message`. */
export function sign(keys: DeviceKeys, message: Uint8Array): Uint8Array {
	assertBytes(message, "message");
	return ed25519.sign(message, deviceSecrets(keys).signingSeed);
}

/**
 * Strict Ed25519 verification (RFC 8032 / FIPS 186-5 encoding rules, not ZIP-215):
 * rejects non-canonical point encodings and S >= L. Returns false for any
 * invalid or malformed signature or public key; throws only on non-Uint8Array input.
 */
export function verify(
	signingPublicKey: Uint8Array,
	message: Uint8Array,
	signature: Uint8Array,
): boolean {
	assertBytes(signingPublicKey, "signingPublicKey");
	assertBytes(message, "message");
	assertBytes(signature, "signature");
	if (
		signingPublicKey.length !== KEY_LENGTH ||
		signature.length !== SIGNATURE_LENGTH
	) {
		return false;
	}
	try {
		return ed25519.verify(signature, message, signingPublicKey, {
			zip215: false,
		});
	} catch {
		return false;
	}
}
