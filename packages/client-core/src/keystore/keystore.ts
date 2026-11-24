import { existsSync } from "node:fs";
import { constantTimeEqual } from "@collab-mcp/crypto";
import { assertKeyRef, assertWrappingKey } from "./encoding.ts";
import { KeystoreError } from "./errors.ts";
import { createFileBackend } from "./file.ts";
import { createSecretToolBackend } from "./linux.ts";
import { createMacKeychainBackend } from "./macos.ts";
import { DEFAULT_KEYSTORE_TIMEOUT_MS, spawnSecretRunner } from "./runner.ts";
import type {
	KeyStorageKind,
	Keystore,
	KeystoreBackend,
	KeystoreStatus,
	SaveWrappingKeyResult,
	SecretRunner,
} from "./types.ts";
import { createDpapiBackend } from "./windows.ts";

/** Keychain attempts (store plus verify) before falling back to the file. */
export const DEFAULT_KEYCHAIN_ATTEMPTS = 3;
/** Pause before the 2nd attempt; doubled for each further one. */
export const DEFAULT_KEYCHAIN_RETRY_DELAY_MS = 500;

export interface KeystoreOptions {
	/** The device data dir (already created and checked). */
	dataDir: string;
	platform?: string;
	env?: Record<string, string | undefined>;
	/** Process runner; tests inject a fake so the real keychain is never touched. */
	run?: SecretRunner;
	fileExists?: (path: string) => boolean;
	/** Timeout of one keychain tool call. */
	timeoutMs?: number;
	/** Keychain attempts before the file fallback (transient failures). */
	keychainAttempts?: number;
	retryDelayMs?: number;
	/** Never use the OS keychain (owner-only file only). */
	fileOnly?: boolean;
	/** Replace the keychain backend entirely (tests). null disables it. */
	keychain?: KeystoreBackend | null;
}

function defaultFileExists(path: string): boolean {
	try {
		return existsSync(path);
	} catch {
		return false;
	}
}

const sleep = (ms: number) =>
	ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve();

/** The keychain backend for a platform, or null when there is none. */
export function keychainBackendFor(
	options: KeystoreOptions,
): KeystoreBackend | null {
	if (options.keychain !== undefined) return options.keychain;
	const platform = options.platform ?? process.platform;
	const common = {
		env: options.env ?? process.env,
		run: options.run ?? spawnSecretRunner,
		fileExists: options.fileExists ?? defaultFileExists,
		timeoutMs: options.timeoutMs ?? DEFAULT_KEYSTORE_TIMEOUT_MS,
	};
	switch (platform) {
		case "darwin":
			return createMacKeychainBackend(common);
		case "win32":
			return createDpapiBackend({
				...common,
				dataDir: options.dataDir,
				platform,
			});
		case "linux":
		case "freebsd":
		case "openbsd":
			// WSL reports "linux": secret-tool is usually missing there, so it
			// ends up on the file fallback.
			return createSecretToolBackend(common);
		default:
			return null;
	}
}

/**
 * Keeps the 32-byte wrapping key of the device keys, named by a random key
 * reference: OS keychain when it is available and works, otherwise an
 * owner-only file `wrapping-<keyRef>.key` (0600).
 */
export function createKeystore(options: KeystoreOptions): Keystore {
	const platform = options.platform ?? process.platform;
	const file = createFileBackend(options.dataDir, platform);
	const keychain = options.fileOnly ? null : keychainBackendFor(options);
	const attempts = Math.max(
		1,
		Math.floor(options.keychainAttempts ?? DEFAULT_KEYCHAIN_ATTEMPTS),
	);
	const retryDelayMs = options.retryDelayMs ?? DEFAULT_KEYCHAIN_RETRY_DELAY_MS;

	const status = async (): Promise<KeystoreStatus> => {
		if (options.fileOnly) {
			return { kind: "file", backend: "file", reason: "keychain disabled" };
		}
		if (!keychain) {
			return {
				kind: "file",
				backend: "file",
				reason: `no keychain support for ${platform}`,
			};
		}
		let ok = false;
		try {
			ok = await keychain.available();
		} catch {
			ok = false;
		}
		if (!ok) {
			return {
				kind: "file",
				backend: "file",
				reason: `${keychain.name} not available`,
			};
		}
		return { kind: "keychain", backend: keychain.name };
	};

	/** One store plus read-back; true when the keychain really holds `key`. */
	const tryKeychain = async (
		backend: KeystoreBackend,
		key: Uint8Array,
		keyRef: string,
	): Promise<boolean> => {
		await backend.store(key, keyRef);
		// Round trip: some tools exit 0 without storing (e.g. `security -i`).
		const back = await backend.load(keyRef);
		const same = constantTimeEqual(back, key);
		back.fill(0);
		return same;
	};

	return {
		dataDir: options.dataDir,
		status,
		async saveWrappingKey(key, keyRef): Promise<SaveWrappingKeyResult> {
			assertWrappingKey(key);
			assertKeyRef(keyRef);
			const st = await status();
			let fallbackReason = st.reason ?? "keychain not available";
			if (keychain && st.kind === "keychain") {
				let last = "read-back mismatch";
				for (let attempt = 0; attempt < attempts; attempt++) {
					if (attempt > 0) await sleep(retryDelayMs * 2 ** (attempt - 1));
					try {
						if (await tryKeychain(keychain, key, keyRef)) {
							return { kind: "keychain" };
						}
						last = "read-back mismatch";
					} catch (error) {
						last =
							error instanceof KeystoreError ? error.code : "unexpected error";
					}
				}
				fallbackReason = `${keychain.name} failed ${attempts} time(s) (${last})`;
				// Do not leave a half-stored or mismatching item behind.
				try {
					await keychain.remove(keyRef);
				} catch {
					// Best effort; the reference is random and unused.
				}
			}
			await file.store(key, keyRef);
			return { kind: "file", fallbackReason };
		},
		async loadWrappingKey(kind: KeyStorageKind, keyRef: string) {
			assertKeyRef(keyRef);
			if (kind === "file") return file.load(keyRef);
			if (kind !== "keychain") {
				throw new KeystoreError("key_invalid", "unknown key storage kind");
			}
			if (!keychain) {
				throw new KeystoreError(
					"keychain_unavailable",
					"the key is in the OS keychain, which is not usable here",
				);
			}
			return keychain.load(keyRef);
		},
		async discardWrappingKey(kind: KeyStorageKind, keyRef: string) {
			try {
				assertKeyRef(keyRef);
				const backend = kind === "file" ? file : keychain;
				await backend?.remove(keyRef);
			} catch {
				// Best effort: an orphaned key under a random reference is harmless.
			}
		},
	};
}

export function keystoreStatus(keystore: Keystore): Promise<KeystoreStatus> {
	return keystore.status();
}
