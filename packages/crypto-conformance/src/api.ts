// The API of the encryption core as one structural type, generic in the
// (opaque, implementation-specific) device key handle. Two implementations are
// assigned to it below without a cast: the package itself (@collab-mcp/crypto,
// Rust compiled to WebAssembly) and the independent TypeScript implementation
// on @noble/* kept in ./reference for differential testing. The reference is
// test-only: nothing outside this package imports it.

import * as rustApi from "@collab-mcp/crypto";
import * as rustTesting from "@collab-mcp/crypto/testing";
import * as tsApi from "./reference/index.ts";
import * as tsTesting from "./reference/testing/unsafe-deterministic.ts";

export type CryptoErrorCode = tsApi.CryptoErrorCode;
export type CpaceErrorCode = tsApi.CpaceErrorCode;

export interface DevicePublicKeys {
	signing: Uint8Array;
	encryption: Uint8Array;
}

export interface SealedMessage {
	enc: Uint8Array;
	ciphertext: Uint8Array;
}

export interface CpaceParams {
	readonly password: Uint8Array;
	readonly sid: Uint8Array;
	readonly ci: Uint8Array;
	readonly ad: Uint8Array;
}

export interface CryptoErrorLike extends Error {
	readonly code: CryptoErrorCode;
}

export interface CpaceErrorLike extends Error {
	readonly code: CpaceErrorCode;
}

export type CpaceInitiatorResult =
	| {
			readonly ok: true;
			readonly confirmationTag: Uint8Array;
			readonly peerAd: Uint8Array;
	  }
	| { readonly ok: false; readonly error: CpaceErrorLike };

export type CpaceResponderResult =
	| { readonly ok: true; readonly peerAd: Uint8Array }
	| { readonly ok: false };

export interface CpaceInitiator {
	readonly message: Uint8Array;
	readonly consumed: boolean;
	receive(
		responderMessage: Uint8Array,
		responderTag: Uint8Array,
	): CpaceInitiatorResult;
	toJSON(): string;
	toString(): string;
}

export interface CpaceResponder {
	readonly message: Uint8Array;
	readonly confirmationTag: Uint8Array;
	readonly consumed: boolean;
	verify(initiatorTag: Uint8Array): CpaceResponderResult;
	toJSON(): string;
	toString(): string;
}

/** The exports of the package entry point. `K` is the device key handle. */
export interface CryptoApi<K> {
	readonly packageName: string;

	randomBytes(n: number): Uint8Array;
	constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean;

	readonly CryptoError: new (
		code: CryptoErrorCode,
		message: string,
	) => CryptoErrorLike;

	readonly HPKE_KEM_ID: number;
	readonly HPKE_KDF_ID: number;
	readonly HPKE_AEAD_ID: number;
	readonly HPKE_INFO: string;
	seal(
		senderKeys: K,
		recipientEncryptionPublicKey: Uint8Array,
		plaintext: Uint8Array,
		aad: Uint8Array,
	): Promise<SealedMessage>;
	open(
		recipientKeys: K,
		senderEncryptionPublicKey: Uint8Array,
		enc: Uint8Array,
		ciphertext: Uint8Array,
		aad: Uint8Array,
	): Promise<Uint8Array>;

	readonly DEVICE_ID_PREFIX: string;
	generateDeviceKeys(): K;
	devicePublicKeys(keys: K): DevicePublicKeys;
	disposeDeviceKeys(keys: K): void;
	deviceIdFromSigningKey(signingPublicKey: Uint8Array): string;

	sign(keys: K, message: Uint8Array): Uint8Array;
	verify(
		signingPublicKey: Uint8Array,
		message: Uint8Array,
		signature: Uint8Array,
	): boolean;

	readonly WRAPPED_LENGTH: number;
	readonly WRAPPING_KEY_LENGTH: number;
	wrapDeviceKeys(keys: K, wrappingKey: Uint8Array): Uint8Array;
	unwrapDeviceKeys(wrapped: Uint8Array, wrappingKey: Uint8Array): K;

	readonly CONFIRMATION_TAG_LENGTH: number;
	readonly CONNECT_SECRET_DIGITS: number;
	readonly CPACE_DRAFT: string;
	readonly CPACE_SUITE: string;
	readonly CPACE_LIMITS: {
		readonly minSidLength: number;
		readonly maxSidLength: number;
		readonly maxCiLength: number;
		readonly minAdLength: number;
		readonly maxAdLength: number;
		readonly maxPasswordLength: number;
	};
	readonly CpaceError: new (
		code: CpaceErrorCode,
		message: string,
	) => CpaceErrorLike;
	connectSecretToPassword(digits: string): Uint8Array;
	cpaceInitiator(params: CpaceParams): CpaceInitiator;
	cpaceResponder(
		params: CpaceParams,
		initiatorMessage: Uint8Array,
	): CpaceResponder;
}

/** The exports of the test-only `./testing` subpath. */
export interface TestingApi<K> {
	unsafeDeviceKeysFromSecrets(
		signingSeed: Uint8Array,
		encryptionSecret: Uint8Array,
	): K;
	unsafeWrapDeviceKeysWithNonce(
		keys: K,
		wrappingKey: Uint8Array,
		nonce: Uint8Array,
	): Uint8Array;
	unsafeSealWithIkmE(
		senderKeys: K,
		recipientEncryptionPublicKey: Uint8Array,
		plaintext: Uint8Array,
		aad: Uint8Array,
		info: Uint8Array,
		ikmE: Uint8Array,
	): SealedMessage;
}

/**
 * Test-only helpers that only the package exports; the reference keeps the
 * equivalent functions module-internal.
 */
export interface ExtraTestingApi<K> {
	unsafeOpenWithInfo(
		recipientKeys: K,
		senderEncryptionPublicKey: Uint8Array,
		enc: Uint8Array,
		ciphertext: Uint8Array,
		aad: Uint8Array,
		info: Uint8Array,
	): Uint8Array;
	unsafeCpaceInitiatorWithScalar(
		params: CpaceParams,
		scalar: Uint8Array,
	): CpaceInitiator;
	unsafeCpaceResponderWithScalar(
		params: CpaceParams,
		initiatorMessage: Uint8Array,
		scalar: Uint8Array,
	): CpaceResponder;
}

export interface Implementation<K> {
	/** Short name used in test titles. */
	readonly name: string;
	readonly api: CryptoApi<K>;
	readonly testing: TestingApi<K>;
	readonly extra?: ExtraTestingApi<K>;
}

// No casts: these two assignments only compile while both packages have the
// same API shape.
export const typescript: Implementation<tsApi.DeviceKeys> = {
	name: "typescript",
	api: tsApi,
	testing: tsTesting,
};

export const rust: Implementation<rustApi.DeviceKeys> = {
	name: "rust",
	api: rustApi,
	testing: rustTesting,
	extra: rustTesting,
};

/**
 * The same two implementations with the handle type erased, for tests that
 * move keys from one to the other (always in wrapped form).
 */
export const implementations: readonly Implementation<unknown>[] = [
	typescript as unknown as Implementation<unknown>,
	rust as unknown as Implementation<unknown>,
];
