import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { concatBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import { assertBytes, concatSecret, randomBytes, wipe } from "./bytes.ts";
import { CryptoError } from "./errors.ts";
import {
	type DeviceKeys,
	deviceKeysFromSecrets,
	deviceSecrets,
	KEY_LENGTH,
} from "./keys.ts";

/**
 * Wrapped device keys format, version 1 (all lengths in bytes, see spec/crypto.md):
 *
 *   version (1) = 0x01 || nonce (24) || XChaCha20-Poly1305 ciphertext (64 + 16 tag)
 *
 * AEAD key  = HKDF-SHA256(ikm = wrapping key, salt = empty, info = WRAP_KEY_LABEL, L = 32)
 * plaintext = Ed25519 seed (32) || X25519 secret (32)
 * AAD       = ASCII WRAP_AAD_LABEL || version byte
 * Total length: 105.
 */
export const WRAP_VERSION = 0x01;
export const WRAP_AAD_LABEL = "collab-mcp/v1/wrapped-device-keys";
export const WRAP_KEY_LABEL = "collab-mcp/v1/wrap-key";
export const WRAPPING_KEY_LENGTH = 32;
export const WRAP_NONCE_LENGTH = 24;
const WRAP_TAG_LENGTH = 16;
const WRAP_PLAINTEXT_LENGTH = 2 * KEY_LENGTH;
export const WRAPPED_LENGTH =
	1 + WRAP_NONCE_LENGTH + WRAP_PLAINTEXT_LENGTH + WRAP_TAG_LENGTH;

const AAD_V1 = concatBytes(
	utf8ToBytes(WRAP_AAD_LABEL),
	Uint8Array.of(WRAP_VERSION),
);
const WRAP_KEY_INFO = utf8ToBytes(WRAP_KEY_LABEL);
const EMPTY = new Uint8Array(0);

/** The XChaCha20-Poly1305 key derived from the wrapping key (spec section 5). */
function aeadKey(wrappingKey: Uint8Array): Uint8Array {
	return hkdf(sha256, wrappingKey, EMPTY, WRAP_KEY_INFO, 32);
}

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
	return unsafeWrapWithNonce(keys, wrappingKey, randomBytes(WRAP_NONCE_LENGTH));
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
	if (wrapped.length === 0) {
		throw new CryptoError("unwrap_failed", "wrapped device keys are empty");
	}
	if (wrapped[0] !== WRAP_VERSION) {
		throw new CryptoError(
			"unsupported_version",
			"unsupported wrapped device keys version",
		);
	}
	if (wrapped.length !== WRAPPED_LENGTH) {
		throw new CryptoError("unwrap_failed", "could not unwrap device keys");
	}
	const nonce = wrapped.subarray(1, 1 + WRAP_NONCE_LENGTH);
	const ciphertext = wrapped.subarray(1 + WRAP_NONCE_LENGTH);
	const key = aeadKey(wrappingKey);
	let plaintext: Uint8Array;
	try {
		plaintext = xchacha20poly1305(key, nonce, AAD_V1).decrypt(ciphertext);
	} catch {
		throw new CryptoError("unwrap_failed", "could not unwrap device keys");
	} finally {
		wipe(key);
	}
	try {
		return deviceKeysFromSecrets(
			plaintext.subarray(0, KEY_LENGTH),
			plaintext.subarray(KEY_LENGTH, WRAP_PLAINTEXT_LENGTH),
		);
	} finally {
		wipe(plaintext);
	}
}

// ---- module-internal (not exported from index.ts) ----

/**
 * Internal, UNSAFE: wrap with a caller-chosen nonce. Reusing a nonce under the
 * same wrapping key breaks XChaCha20-Poly1305. The only production caller is
 * `wrapDeviceKeys` (fresh random nonce); tests go through
 * src/testing/unsafe-deterministic.ts.
 */
export function unsafeWrapWithNonce(
	keys: DeviceKeys,
	wrappingKey: Uint8Array,
	nonce: Uint8Array,
): Uint8Array {
	assertBytes(wrappingKey, "wrappingKey", WRAPPING_KEY_LENGTH);
	assertBytes(nonce, "nonce", WRAP_NONCE_LENGTH);
	const secrets = deviceSecrets(keys);
	const plaintext = concatSecret(secrets.signingSeed, secrets.encryptionSecret);
	const key = aeadKey(wrappingKey);
	try {
		const ciphertext = xchacha20poly1305(key, nonce, AAD_V1).encrypt(plaintext);
		return concatBytes(Uint8Array.of(WRAP_VERSION), nonce, ciphertext);
	} finally {
		wipe(plaintext);
		wipe(key);
	}
}
