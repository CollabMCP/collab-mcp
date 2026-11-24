// Opening the shared device state from a connector process (MCP server or
// hook). Harness-neutral location: the device store is shared with the CLI
// and future connectors on the same machine (COLLAB_DATA_DIR overrides it).

import {
	createDispatcher,
	createKeystore,
	type Dispatcher,
	type DispatcherOptions,
	type Keystore,
	openStore,
	type Store,
} from "@collab-mcp/client-core";
import type { Env } from "../harness.ts";

/** The connector runs several sessions per device: routed is its default. */
export const DEFAULT_DISPATCH_MODE = "routed" as const;

export const KEYSTORE_ENV = "COLLAB_KEYSTORE";

export class ConnectorSetupError extends Error {
	readonly code: string;
	constructor(code: string, message: string) {
		super(message);
		this.name = "ConnectorSetupError";
		this.code = code;
	}
}

export async function openConnectorStore(
	env: Env,
	platform: string = process.platform,
): Promise<Store> {
	return openStore({ env: { ...env }, platform });
}

/** COLLAB_KEYSTORE=file never touches the OS keychain (as in the CLI). */
export function openConnectorKeystore(
	store: Store,
	env: Env,
	platform: string = process.platform,
): Keystore {
	const mode = env[KEYSTORE_ENV];
	if (
		mode !== undefined &&
		mode !== "" &&
		mode !== "file" &&
		mode !== "keychain"
	) {
		throw new ConnectorSetupError(
			"invalid_keystore_setting",
			`${KEYSTORE_ENV} must be "file" or "keychain"`,
		);
	}
	return createKeystore({
		dataDir: store.dataDir,
		platform,
		env: { ...env },
		fileOnly: mode === "file",
	});
}

export function openConnectorDispatcher(
	store: Store,
	options: Omit<DispatcherOptions, "store" | "defaultMode"> = {},
): Dispatcher {
	return createDispatcher({
		store,
		defaultMode: DEFAULT_DISPATCH_MODE,
		...options,
	});
}
