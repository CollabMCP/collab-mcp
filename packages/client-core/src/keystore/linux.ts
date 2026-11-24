import {
	assertKeyRef,
	KEYCHAIN_SERVICE,
	keyFromHex,
	keyToHex,
} from "./encoding.ts";
import { KeystoreError } from "./errors.ts";
import { findTrustedExecutable } from "./path.ts";
import type { KeystoreBackend, SecretCommand, SecretRunner } from "./types.ts";

export interface SecretToolOptions {
	env: Record<string, string | undefined>;
	run: SecretRunner;
	fileExists: (path: string) => boolean;
	timeoutMs: number;
}

const LABEL = "collaboratormcp wrapping key";

/** `secret-tool store` reads the secret from stdin when stdin is not a TTY. */
export function buildSecretToolStore(
	file: string,
	account: string,
): SecretCommand {
	return {
		file,
		args: [
			"store",
			`--label=${LABEL}`,
			"service",
			KEYCHAIN_SERVICE,
			"account",
			account,
		],
	};
}

export function buildSecretToolLookup(
	file: string,
	account: string,
): SecretCommand {
	return {
		file,
		args: ["lookup", "service", KEYCHAIN_SERVICE, "account", account],
	};
}

/** `secret-tool clear` deletes matching items (exit 0 also when none match). */
export function buildSecretToolClear(
	file: string,
	account: string,
): SecretCommand {
	return {
		file,
		args: ["clear", "service", KEYCHAIN_SERVICE, "account", account],
	};
}

/** A D-Bus session bus is needed to reach the Secret Service. */
export function hasSessionBus(
	env: Record<string, string | undefined>,
	fileExists: (path: string) => boolean,
): boolean {
	if (env.DBUS_SESSION_BUS_ADDRESS) return true;
	const runtime = env.XDG_RUNTIME_DIR;
	return Boolean(runtime?.startsWith("/") && fileExists(`${runtime}/bus`));
}

/**
 * Linux Secret Service (GNOME Keyring, KWallet, KeePassXC, ...) via libsecret's
 * `secret-tool`. Used only when the tool exists in a trusted system directory
 * (never looked up on PATH) and a session bus is reachable; WSL usually has
 * neither and falls back to the file.
 */
export function createSecretToolBackend(
	options: SecretToolOptions,
): KeystoreBackend {
	// The key reference is the account; it is validated hex, safe as a token.
	const account = (keyRef: string): string => {
		assertKeyRef(keyRef);
		return keyRef;
	};
	const tool = () => findTrustedExecutable("secret-tool", options.fileExists);
	const requireTool = (): string => {
		const file = tool();
		if (!file || !hasSessionBus(options.env, options.fileExists)) {
			throw new KeystoreError(
				"keychain_unavailable",
				"secret-tool is not usable",
			);
		}
		return file;
	};
	return {
		name: "linux-secret-service",
		kind: "keychain",
		available: async () =>
			Boolean(tool()) && hasSessionBus(options.env, options.fileExists),
		store: async (key, keyRef) => {
			const r = await options.run(
				buildSecretToolStore(requireTool(), account(keyRef)),
				{
					stdin: keyToHex(key),
					timeoutMs: options.timeoutMs,
				},
			);
			if (!r.ok) {
				throw new KeystoreError(
					"keychain_unavailable",
					r.timedOut ? "secret-tool timed out" : "secret-tool store failed",
				);
			}
		},
		load: async (keyRef) => {
			const r = await options.run(
				buildSecretToolLookup(requireTool(), account(keyRef)),
				{
					timeoutMs: options.timeoutMs,
				},
			);
			if (!r.ok) {
				// lookup exits 1 with empty output when nothing matches.
				throw new KeystoreError(
					r.code === 1 && r.stdout === "" && !r.timedOut
						? "key_missing"
						: "keychain_unavailable",
					r.timedOut ? "secret-tool timed out" : "secret-tool lookup failed",
				);
			}
			return keyFromHex(r.stdout);
		},
		remove: async (keyRef) => {
			const r = await options.run(
				buildSecretToolClear(requireTool(), account(keyRef)),
				{ timeoutMs: options.timeoutMs },
			);
			if (!r.ok) {
				throw new KeystoreError(
					"keychain_unavailable",
					r.timedOut ? "secret-tool timed out" : "secret-tool clear failed",
				);
			}
		},
	};
}
