/** Where the wrapping key of the device keys lives. Stored on the device row. */
export type KeyStorageKind = "keychain" | "file";

/** The concrete mechanism behind a storage kind. */
export type KeystoreBackendName =
	| "macos-keychain"
	| "windows-dpapi"
	| "linux-secret-service"
	| "file";

/** A process invocation with an argument array; never run through a shell. */
export interface SecretCommand {
	file: string;
	args: string[];
	/** Extra environment variables merged over the inherited environment. */
	env?: Record<string, string>;
}

export interface SecretRunOptions {
	/** Written to the child's stdin, then stdin is closed. Secrets go here, never in args. */
	stdin?: string;
	timeoutMs: number;
}

export interface SecretRunResult {
	/** Exit code 0 and no spawn error. */
	ok: boolean;
	code: number | null;
	stdout: string;
	stderr: string;
	timedOut: boolean;
	/** Spawn error text (e.g. ENOENT), if any. */
	error?: string;
}

/** Runs a command with a timeout. Must never throw. */
export type SecretRunner = (
	command: SecretCommand,
	options: SecretRunOptions,
) => Promise<SecretRunResult>;

/**
 * One place a 32-byte wrapping key can be kept. Every key is named by a
 * random key reference (32 lowercase hex chars) stored on the device row.
 */
export interface KeystoreBackend {
	readonly name: KeystoreBackendName;
	readonly kind: KeyStorageKind;
	/** Cheap check whether the mechanism exists on this machine. Never throws. */
	available(): Promise<boolean>;
	/** Stores (replacing any previous value). Throws KeystoreError on failure. */
	store(key: Uint8Array, keyRef: string): Promise<void>;
	/** Loads the key. Throws KeystoreError when missing or unreadable. */
	load(keyRef: string): Promise<Uint8Array>;
	/** Deletes the key; a missing key is not an error. Throws on failure. */
	remove(keyRef: string): Promise<void>;
}

export interface KeystoreStatus {
	/** Kind that a new key would be stored with (keychain preferred). */
	kind: KeyStorageKind;
	backend: KeystoreBackendName;
	/** Why the keychain is not used, when kind is "file". */
	reason?: string;
}

export interface SaveWrappingKeyResult {
	kind: KeyStorageKind;
	/**
	 * Set when the key went to the owner-only file instead of the OS keychain:
	 * why (no keychain, or it kept failing). Callers record it and show it as a
	 * warning in status.
	 */
	fallbackReason?: string;
}

export interface Keystore {
	readonly dataDir: string;
	/** Which storage new keys would use on this machine. */
	status(): Promise<KeystoreStatus>;
	/**
	 * Stores a new wrapping key under `keyRef`: OS keychain when available and
	 * working (retried a few times on failure), otherwise the owner-only file.
	 */
	saveWrappingKey(
		key: Uint8Array,
		keyRef: string,
	): Promise<SaveWrappingKeyResult>;
	/** Loads the wrapping key from the given kind of storage (no fallback). */
	loadWrappingKey(kind: KeyStorageKind, keyRef: string): Promise<Uint8Array>;
	/** Best-effort removal of a key that no device row refers to. Never throws. */
	discardWrappingKey(kind: KeyStorageKind, keyRef: string): Promise<void>;
}
