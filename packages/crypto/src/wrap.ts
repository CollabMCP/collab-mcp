import { assertBytes } from "./bytes.ts";
import { callCrypto } from "./errors.ts";
import {
	type DeviceKeys,
	deviceKeysFromHandle,
	deviceKeysHandle,
} from "./keys.ts";
import { raw } from "./wasm.ts";

/**
 * Wrapped device keys format, version 1 (all lengths in bytes, see spec/crypto.md):
 *
 *   version (1) = 0x01 || nonce (24) || XChaCha20-Poly1305 ciphertext (64 + 16 tag)
 *
 * Total length: 105. Implemented in Rust (packages/crypto/crate/src/wrap.rs).
 */
export const WRAPPING_KEY_LENGTH = 32;
export const WRAP_NONCE_LENGTH = 24;
export const WRAPPED_LENGTH = 1 + WRAP_NONCE_LENGTH + 64 + 16;

/**
 * Encrypts the device's private keys under a caller-provided 32-byte wrapping
 * key. The wrapping key must be uniformly random (e.g. from the OS keychain;
 * not a password) and must be used only for wrapping device keys.
 */
export function wrapDeviceKeys(
	keys: DeviceKeys,
	wrappingKey: Uint8Array,
): Uint8Array {
	assertBytes(wrappingKey, "wrappingKey", WRAPPING_KEY_LENGTH);
	const handle = deviceKeysHandle(keys);
	return callCrypto(() => raw.wrapDeviceKeys(handle, wrappingKey));
}

/**
 * Decrypts wrapped device keys. Throws CryptoError with code
 * `unsupported_version` for an unknown version byte and `unwrap_failed` for a
 * wrong key, tampering or a wrong length.
 */
export function unwrapDeviceKeys(
	wrapped: Uint8Array,
	wrappingKey: Uint8Array,
): DeviceKeys {
	assertBytes(wrapped, "wrapped");
	assertBytes(wrappingKey, "wrappingKey", WRAPPING_KEY_LENGTH);
	return deviceKeysFromHandle(
		// Every blob longer than WRAPPED_LENGTH fails the same way, so at most one
		// extra byte of an oversized input is copied into the WebAssembly module.
		callCrypto(() =>
			raw.unwrapDeviceKeys(
				wrapped.length > WRAPPED_LENGTH
					? wrapped.subarray(0, WRAPPED_LENGTH + 1)
					: wrapped,
				wrappingKey,
			),
		),
	);
}
