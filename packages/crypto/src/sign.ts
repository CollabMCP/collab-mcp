import { assertBytes } from "./bytes.ts";
import { type DeviceKeys, deviceKeysHandle, KEY_LENGTH } from "./keys.ts";
import { raw } from "./wasm.ts";

export const SIGNATURE_LENGTH = 64;

/** Ed25519 (RFC 8032, pure, no context) signature over `message`. */
export function sign(keys: DeviceKeys, message: Uint8Array): Uint8Array {
	assertBytes(message, "message");
	return raw.sign(deviceKeysHandle(keys), message);
}

/**
 * Strict Ed25519 verification, exactly the algorithm of spec/crypto.md section
 * 3.1 (RFC 8032 / FIPS 186-5 encoding rules, not ZIP-215): rejects non-canonical
 * point encodings, S >= L and small-order public keys, and uses the cofactored
 * equation. Returns false for any invalid or malformed signature or public key;
 * throws only on non-Uint8Array input.
 */
export function verify(
	signingPublicKey: Uint8Array,
	message: Uint8Array,
	signature: Uint8Array,
): boolean {
	assertBytes(signingPublicKey, "signingPublicKey");
	assertBytes(message, "message");
	assertBytes(signature, "signature");
	// Checked here as well (the Rust code checks again) so that an oversized key
	// or signature is not copied into the WebAssembly module first.
	if (
		signingPublicKey.length !== KEY_LENGTH ||
		signature.length !== SIGNATURE_LENGTH
	) {
		return false;
	}
	return raw.verify(signingPublicKey, message, signature);
}
