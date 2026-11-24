/**
 * TEST ONLY. Deterministic variants of key generation, wrapping, sealing and
 * CPace with fixed, caller-chosen "randomness", used to reproduce test vectors.
 * The first three functions are the exports of `@collab-mcp/crypto/testing`;
 * the others exist for the cross-implementation tests.
 *
 * Never import this module from production code and never export it from
 * index.ts: a fixed wrap nonce or a fixed ephemeral key reused for two inputs
 * breaks confidentiality (ChaCha20 keystream reuse), fixed device secrets are
 * not secret, and a fixed CPace scalar removes the protection of the code.
 *
 * These helpers run in a second WebAssembly module, built with the cargo
 * feature `unsafe-testing`. The production module has no entry point for raw
 * secrets or caller-chosen randomness, so device keys cross between the two
 * modules wrapped under a random one-time transfer key.
 */

import { assertBytes, isBytes, randomBytes } from "../bytes.ts";
import { CpaceError, callCpace, callCrypto } from "../errors.ts";
import { type SealedMessage, splitSealed } from "../hpke.ts";
import { type DeviceKeys, KEY_LENGTH } from "../keys.ts";
import {
	type CpaceInitiator,
	type CpaceParams,
	type CpaceResponder,
	checkedParams,
	initiatorFromHandle,
	responderFromHandle,
} from "../pake.ts";
import {
	unwrapDeviceKeys,
	WRAP_NONCE_LENGTH,
	WRAPPING_KEY_LENGTH,
	wrapDeviceKeys,
} from "../wrap.ts";
import { rawTesting } from "./wasm.ts";

/** Builds a device key handle from fixed secrets. */
export function unsafeDeviceKeysFromSecrets(
	signingSeed: Uint8Array,
	encryptionSecret: Uint8Array,
): DeviceKeys {
	assertBytes(signingSeed, "signingSeed", KEY_LENGTH);
	assertBytes(encryptionSecret, "encryptionSecret", KEY_LENGTH);
	const transferKey = randomBytes(WRAPPING_KEY_LENGTH);
	const wrapped = callCrypto(() =>
		rawTesting.unsafeWrapSecrets(
			signingSeed,
			encryptionSecret,
			transferKey,
			randomBytes(WRAP_NONCE_LENGTH),
		),
	);
	return unwrapDeviceKeys(wrapped, transferKey);
}

/** `wrapDeviceKeys` with a fixed nonce. */
export function unsafeWrapDeviceKeysWithNonce(
	keys: DeviceKeys,
	wrappingKey: Uint8Array,
	nonce: Uint8Array,
): Uint8Array {
	assertBytes(wrappingKey, "wrappingKey", WRAPPING_KEY_LENGTH);
	assertBytes(nonce, "nonce", WRAP_NONCE_LENGTH);
	const transferKey = randomBytes(WRAPPING_KEY_LENGTH);
	const transfer = wrapDeviceKeys(keys, transferKey);
	return callCrypto(() =>
		rawTesting.unsafeRewrapWithNonce(transfer, transferKey, wrappingKey, nonce),
	);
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
	assertBytes(ikmE, "ikm");
	assertBytes(
		recipientEncryptionPublicKey,
		"recipientEncryptionPublicKey",
		KEY_LENGTH,
	);
	assertBytes(plaintext, "plaintext");
	assertBytes(aad, "aad");
	assertBytes(info, "info");
	const transferKey = randomBytes(WRAPPING_KEY_LENGTH);
	const transfer = wrapDeviceKeys(senderKeys, transferKey);
	return splitSealed(
		callCrypto(() =>
			rawTesting.unsafeSealWithIkmE(
				transfer,
				transferKey,
				recipientEncryptionPublicKey,
				plaintext,
				aad,
				info,
				ikmE,
			),
		),
	);
}

// ---- not part of @collab-mcp/crypto/testing: for the cross-implementation tests ----

/** HPKE Auth open with an explicit `info` (the public `open` fixes `info`). */
export function unsafeOpenWithInfo(
	recipientKeys: DeviceKeys,
	senderEncryptionPublicKey: Uint8Array,
	enc: Uint8Array,
	ciphertext: Uint8Array,
	aad: Uint8Array,
	info: Uint8Array,
): Uint8Array {
	assertBytes(
		senderEncryptionPublicKey,
		"senderEncryptionPublicKey",
		KEY_LENGTH,
	);
	assertBytes(enc, "enc");
	assertBytes(ciphertext, "ciphertext");
	assertBytes(aad, "aad");
	assertBytes(info, "info");
	const transferKey = randomBytes(WRAPPING_KEY_LENGTH);
	const transfer = wrapDeviceKeys(recipientKeys, transferKey);
	return callCrypto(() =>
		rawTesting.unsafeOpenWithInfo(
			transfer,
			transferKey,
			senderEncryptionPublicKey,
			enc,
			ciphertext,
			aad,
			info,
		),
	);
}

function checkScalar(scalar: Uint8Array): void {
	if (!isBytes(scalar) || scalar.length !== 32) {
		throw new CpaceError("INVALID_PARAMS", "scalar must be 32 bytes");
	}
}

/**
 * CPace initiator with a fixed scalar (32 bytes, little-endian, in
 * [1, group order)). The session lives in the test module.
 */
export function unsafeCpaceInitiatorWithScalar(
	params: CpaceParams,
	scalar: Uint8Array,
): CpaceInitiator {
	const p = checkedParams(params);
	checkScalar(scalar);
	return initiatorFromHandle(
		callCpace(() =>
			rawTesting.unsafeCpaceInitiatorWithScalar(
				p.password,
				p.sid,
				p.ci,
				p.ad,
				scalar,
			),
		),
	);
}

/**
 * CPace responder with a fixed scalar (32 bytes, little-endian, in
 * [1, group order)). The session lives in the test module.
 */
export function unsafeCpaceResponderWithScalar(
	params: CpaceParams,
	initiatorMessage: Uint8Array,
	scalar: Uint8Array,
): CpaceResponder {
	const p = checkedParams(params);
	checkScalar(scalar);
	if (!isBytes(initiatorMessage)) {
		throw new CpaceError("INVALID_MESSAGE", "message must be a Uint8Array");
	}
	return responderFromHandle(
		callCpace(() =>
			rawTesting.unsafeCpaceResponderWithScalar(
				p.password,
				p.sid,
				p.ci,
				p.ad,
				initiatorMessage,
				scalar,
			),
		),
	);
}
