export {
	assertKeyRef,
	isKeyRef,
	KEY_REF_BYTES,
	KEYCHAIN_SERVICE,
	newKeyRef,
	WRAPPING_KEY_BYTES,
} from "./encoding.ts";
export { KeystoreError, type KeystoreErrorCode } from "./errors.ts";
export { wrappingKeyFileName } from "./file.ts";
export {
	createKeystore,
	DEFAULT_KEYCHAIN_ATTEMPTS,
	DEFAULT_KEYCHAIN_RETRY_DELAY_MS,
	type KeystoreOptions,
	keychainBackendFor,
	keystoreStatus,
} from "./keystore.ts";
export { TRUSTED_BIN_DIRS } from "./path.ts";
export { DEFAULT_KEYSTORE_TIMEOUT_MS, spawnSecretRunner } from "./runner.ts";
export type * from "./types.ts";
export { dpapiKeyFileName } from "./windows.ts";
