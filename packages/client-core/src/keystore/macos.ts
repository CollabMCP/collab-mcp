import {
	assertKeyRef,
	KEYCHAIN_SERVICE,
	keyFromHex,
	keyToHex,
} from "./encoding.ts";
import { KeystoreError } from "./errors.ts";
import type { KeystoreBackend, SecretCommand, SecretRunner } from "./types.ts";

export const SECURITY_PATH = "/usr/bin/security";

export interface MacKeychainOptions {
	run: SecretRunner;
	fileExists: (path: string) => boolean;
	timeoutMs: number;
	file?: string;
}

/**
 * Command for storing: `security -i` reads its commands from stdin, so the key
 * (hex, no quoting needed) never appears in any process's argv. `-U` updates
 * an existing item. The returned stdin line is the only place the key is.
 */
export function buildMacStore(
	file: string,
	account: string,
	key: Uint8Array,
): { command: SecretCommand; stdin: string } {
	return {
		command: { file, args: ["-i"] },
		stdin: `add-generic-password -U -s ${KEYCHAIN_SERVICE} -a ${account} -w ${keyToHex(key)}\n`,
	};
}

/** Command for loading: prints only the password (hex) on stdout. */
export function buildMacLoad(file: string, account: string): SecretCommand {
	return {
		file,
		args: [
			"find-generic-password",
			"-s",
			KEYCHAIN_SERVICE,
			"-a",
			account,
			"-w",
		],
	};
}

/** Command for deleting the item (exit 44 when there is none). */
export function buildMacDelete(file: string, account: string): SecretCommand {
	return {
		file,
		args: ["delete-generic-password", "-s", KEYCHAIN_SERVICE, "-a", account],
	};
}

/** macOS login keychain via `/usr/bin/security` (generic password item). */
export function createMacKeychainBackend(
	options: MacKeychainOptions,
): KeystoreBackend {
	const file = options.file ?? SECURITY_PATH;
	// The key reference is the account; it is validated hex, safe as a token.
	const account = (keyRef: string): string => {
		assertKeyRef(keyRef);
		return keyRef;
	};
	return {
		name: "macos-keychain",
		kind: "keychain",
		available: async () => options.fileExists(file),
		store: async (key, keyRef) => {
			const { command, stdin } = buildMacStore(file, account(keyRef), key);
			const r = await options.run(command, {
				stdin,
				timeoutMs: options.timeoutMs,
			});
			// `security -i` may exit 0 even when a command failed; the caller
			// verifies by loading the key back.
			if (!r.ok) {
				throw new KeystoreError(
					"keychain_unavailable",
					r.timedOut
						? "security timed out"
						: "security add-generic-password failed",
				);
			}
		},
		load: async (keyRef) => {
			const r = await options.run(buildMacLoad(file, account(keyRef)), {
				timeoutMs: options.timeoutMs,
			});
			if (!r.ok) {
				// Exit 44: errSecItemNotFound.
				throw new KeystoreError(
					r.code === 44 ? "key_missing" : "keychain_unavailable",
					r.timedOut
						? "security timed out"
						: "security find-generic-password failed",
				);
			}
			return keyFromHex(r.stdout);
		},
		remove: async (keyRef) => {
			const r = await options.run(buildMacDelete(file, account(keyRef)), {
				timeoutMs: options.timeoutMs,
			});
			if (!r.ok && !(r.code === 44 && !r.timedOut)) {
				throw new KeystoreError(
					"keychain_unavailable",
					r.timedOut
						? "security timed out"
						: "security delete-generic-password failed",
				);
			}
		},
	};
}
