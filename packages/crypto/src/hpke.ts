/**
 * RFC 9180 HPKE, mode_auth (0x02), single-shot, for exactly one suite:
 * DHKEM(X25519, HKDF-SHA256) / HKDF-SHA256 / ChaCha20Poly1305. Implemented in
 * Rust (packages/crypto/crate/src/hpke.rs); this file only validates
 * argument types and translates errors.
 */
import { assertBytes } from "./bytes.ts";
import { CryptoError, callCrypto } from "./errors.ts";
import { type DeviceKeys, deviceKeysHandle, KEY_LENGTH } from "./keys.ts";
import { raw } from "./wasm.ts";

/**
 * HPKE suite (RFC 9180): DHKEM(X25519, HKDF-SHA256) 0x0020, HKDF-SHA256 0x0001,
 * ChaCha20Poly1305 0x0003. Mode: mode_auth (0x02), single-shot.
 */
export const HPKE_KEM_ID = 0x0020;
export const HPKE_KDF_ID = 0x0001;
export const HPKE_AEAD_ID = 0x0003;

/** HPKE `info` for message sealing (ASCII). See spec/crypto.md. */
export const HPKE_INFO = "collab-mcp/v1/hpke-auth/message";

/** Size of `enc` (the encapsulated X25519 ephemeral public key). */
export const HPKE_ENC_LENGTH = 32;
/** AEAD tag length; a ciphertext is plaintext length + 16. */
export const HPKE_TAG_LENGTH = 16;

export interface SealedMessage {
	/** Encapsulated ephemeral public key (32 bytes). */
	enc: Uint8Array;
	/** AEAD ciphertext including the 16-byte tag. */
	ciphertext: Uint8Array;
}

/**
 * HPKE Auth mode seal: encrypts `plaintext` to `recipientEncryptionPublicKey`,
 * authenticated by the sender's static X25519 key. `aad` is authenticated but
 * not encrypted.
 */
export async function seal(
	senderKeys: DeviceKeys,
	recipientEncryptionPublicKey: Uint8Array,
	plaintext: Uint8Array,
	aad: Uint8Array,
): Promise<SealedMessage> {
	assertBytes(
		recipientEncryptionPublicKey,
		"recipientEncryptionPublicKey",
		KEY_LENGTH,
	);
	assertBytes(plaintext, "plaintext");
	assertBytes(aad, "aad");
	const handle = deviceKeysHandle(senderKeys);
	return splitSealed(
		callCrypto(() =>
			raw.seal(handle, recipientEncryptionPublicKey, plaintext, aad),
		),
	);
}

/**
 * HPKE Auth mode open. Throws CryptoError("open_failed") if the ciphertext was
 * not produced by the holder of `senderEncryptionPublicKey` for this recipient
 * with this aad, or was modified.
 */
export async function open(
	recipientKeys: DeviceKeys,
	senderEncryptionPublicKey: Uint8Array,
	enc: Uint8Array,
	ciphertext: Uint8Array,
	aad: Uint8Array,
): Promise<Uint8Array> {
	assertBytes(
		senderEncryptionPublicKey,
		"senderEncryptionPublicKey",
		KEY_LENGTH,
	);
	assertBytes(enc, "enc");
	assertBytes(ciphertext, "ciphertext");
	assertBytes(aad, "aad");
	// Same order as the TypeScript implementation: malformed lengths are
	// `open_failed` before the handle is looked at.
	if (enc.length !== HPKE_ENC_LENGTH || ciphertext.length < HPKE_TAG_LENGTH) {
		throw new CryptoError("open_failed", "HPKE open failed");
	}
	const handle = deviceKeysHandle(recipientKeys);
	return callCrypto(() =>
		raw.open(handle, senderEncryptionPublicKey, enc, ciphertext, aad),
	);
}

// ---- module-internal (not exported from index.ts) ----

/** Splits `enc (32 bytes) || ciphertext` as returned by the WebAssembly module. */
export function splitSealed(joined: Uint8Array): SealedMessage {
	return {
		enc: joined.slice(0, HPKE_ENC_LENGTH),
		ciphertext: joined.slice(HPKE_ENC_LENGTH),
	};
}
