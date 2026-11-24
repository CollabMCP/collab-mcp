export type KeystoreErrorCode =
	/** The OS keychain tool is missing or failed. */
	| "keychain_unavailable"
	/** No key is stored where one was expected. */
	| "key_missing"
	/** A stored key has the wrong format or length. */
	| "key_invalid"
	/** The key file is readable by other users (POSIX). */
	| "insecure_permissions"
	/** Writing the key failed. */
	| "store_failed";

export class KeystoreError extends Error {
	readonly code: KeystoreErrorCode;

	constructor(code: KeystoreErrorCode, message: string) {
		super(message);
		this.name = "KeystoreError";
		this.code = code;
	}
}
