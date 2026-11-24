/**
 * TEST ONLY. Deterministic variants of key generation, wrapping and sealing with
 * fixed, caller-chosen "randomness", used to reproduce test vectors.
 *
 * Never import this module from production code and never export it from
 * index.ts: a fixed wrap nonce or a fixed ephemeral key reused for two inputs
 * breaks confidentiality (ChaCha20 keystream reuse), and fixed device secrets
 * are not secret.
 *
 * Other packages reach it only through the `@collab-mcp/crypto/testing`
 * subpath, and only from tests and test-only vector builders (each package
 * has a test that enforces this).
 */

import {
	deriveX25519Secret,
	type SealedMessage,
	unsafeSealWithEphemeral,
} from "../hpke.ts";
import { type DeviceKeys, deviceKeysFromSecrets } from "../keys.ts";
import { unsafeWrapWithNonce } from "../wrap.ts";

/** Builds a device key handle from fixed secrets. */
export function unsafeDeviceKeysFromSecrets(
	signingSeed: Uint8Array,
	encryptionSecret: Uint8Array,
): DeviceKeys {
	return deviceKeysFromSecrets(signingSeed, encryptionSecret);
}

/** `wrapDeviceKeys` with a fixed nonce. */
export function unsafeWrapDeviceKeysWithNonce(
	keys: DeviceKeys,
	wrappingKey: Uint8Array,
	nonce: Uint8Array,
): Uint8Array {
	return unsafeWrapWithNonce(keys, wrappingKey, nonce);
}

/**
 * HPKE Auth seal with an explicit `info` and the ephemeral key
 * DeriveKeyPair(ikmE) (RFC 9180 7.1.3), as in the RFC test vectors.
 */
export function unsafeSealWithIkmE(
	senderKeys: DeviceKeys,
	recipientEncryptionPublicKey: Uint8Array,
	plaintext: Uint8Array,
	aad: Uint8Array,
	info: Uint8Array,
	ikmE: Uint8Array,
): SealedMessage {
	return unsafeSealWithEphemeral(
		senderKeys,
		recipientEncryptionPublicKey,
		plaintext,
		aad,
		info,
		deriveX25519Secret(ikmE),
	);
}
