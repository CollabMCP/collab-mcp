import {
	AuthError,
	ConnectError,
	ContactError,
	createKeystore,
	type Keystore,
	KeystoreError,
	NetError,
	openStore,
	PolicyError,
	type Store,
	StoreError,
	TaskError,
} from "@collab-mcp/client-core";
import type { CliContext } from "./command.ts";
import { CliError, UsageError } from "./errors.ts";

/**
 * Key storage: "file" keeps the wrapping key in the owner-only file and never
 * touches the OS keychain (tests, CI, machines where the keychain prompts);
 * "keychain" (same as unset) uses the OS keychain when available. Any other
 * value is a usage error.
 */
export const KEYSTORE_ENV = "COLLAB_KEYSTORE";
export const KEYSTORE_ENV_VALUES = ["file", "keychain"] as const;

/** Turns client-core failures into CLI errors with actionable messages. */
export function toCliError(error: unknown): unknown {
	if (error instanceof StoreError) {
		switch (error.code) {
			case "store_newer_than_client":
				return new CliError(
					error.code,
					"the device store was written by a newer collab version; update this binary",
				);
			case "data_dir_invalid":
				return new CliError(
					error.code,
					`${error.message}. Fix the permissions or set COLLAB_DATA_DIR to another directory`,
				);
			default:
				return new CliError(error.code, error.message);
		}
	}
	if (error instanceof PolicyError) {
		return new CliError(`policy_${error.code}`, error.message);
	}
	if (error instanceof KeystoreError) {
		return new CliError(
			`keystore_${error.code}`,
			`could not access the device key: ${error.message}`,
		);
	}
	if (error instanceof AuthError) {
		const hint =
			error.code === "not_configured" || error.code === "login_required"
				? ' (run "collab login")'
				: "";
		return new CliError(`auth_${error.code}`, `${error.message}${hint}`);
	}
	if (error instanceof NetError) {
		if (error.code === "contact_removed" && error.detail !== undefined) {
			return new CliError("contact_removed", error.detail);
		}
		return new CliError(
			`net_${error.code}`,
			error.protocolCode
				? `${error.message} (${error.protocolCode})`
				: error.message,
		);
	}
	if (error instanceof TaskError) {
		if (error.code === "contact_removed") {
			return new CliError(
				"contact_removed",
				"the contact is no longer reachable (they removed you, or their device was deleted); reconnect with a new connect code",
			);
		}
		return new CliError(`task_${error.code}`, error.message);
	}
	if (error instanceof ContactError) {
		return new CliError(`contact_${error.code}`, error.message);
	}
	if (error instanceof ConnectError) {
		return new CliError(`connect_${error.reason}`, error.message);
	}
	return error;
}

/** Opens the shared device store (creating the data dir and database when missing). */
export async function openCliStore(ctx: CliContext): Promise<Store> {
	try {
		return await openStore({ env: { ...ctx.env }, platform: ctx.platform });
	} catch (error) {
		throw toCliError(error);
	}
}

export function createCliKeystore(ctx: CliContext, store: Store): Keystore {
	const mode = ctx.env[KEYSTORE_ENV];
	if (
		mode !== undefined &&
		mode !== "" &&
		!(KEYSTORE_ENV_VALUES as readonly string[]).includes(mode)
	) {
		throw new UsageError(
			`${KEYSTORE_ENV} must be ${KEYSTORE_ENV_VALUES.join(" or ")}`,
		);
	}
	return createKeystore({
		dataDir: store.dataDir,
		platform: ctx.platform,
		env: { ...ctx.env },
		fileOnly: mode === "file",
	});
}
