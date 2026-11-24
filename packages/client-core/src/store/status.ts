import type { KeyStorageKind } from "../keystore/types.ts";
import type { DriverName } from "./db.ts";
import { readDevice } from "./device.ts";
import { readSchemaVersion } from "./migrations.ts";
import type { Store } from "./store.ts";

export interface StoreStatus {
	dataDir: string;
	dbPath: string;
	driver: DriverName;
	/** Version found in the database. */
	schemaVersion: number;
	/** Latest version this code knows. */
	codeSchemaVersion: number;
	/** Where the device's wrapping key is kept; null before the device exists. */
	keyStorage: KeyStorageKind | null;
	/** Why the key is in a file instead of the OS keychain (null otherwise). */
	keyStorageWarning: string | null;
	deviceId: string | null;
	/**
	 * Everything a user should be told: insecure data-dir permissions that
	 * were accepted with COLLAB_ALLOW_INSECURE_DIR=1 and the key storage
	 * fallback. Empty when all is well.
	 */
	warnings: string[];
}

/** Snapshot for status displays. Reads only public data. */
export function storeStatus(store: Store): StoreStatus {
	const device = readDevice(store);
	return {
		dataDir: store.dataDir,
		dbPath: store.dbPath,
		driver: store.db.driver,
		schemaVersion: readSchemaVersion(store.db),
		codeSchemaVersion: store.schemaVersion,
		keyStorage: device?.keyStorage ?? null,
		keyStorageWarning: device?.keyStorageWarning ?? null,
		deviceId: device?.deviceId ?? null,
		warnings: [
			...store.warnings,
			...(device?.keyStorageWarning
				? [
						`wrapping key is in a file, not the OS keychain: ${device.keyStorageWarning}`,
					]
				: []),
		],
	};
}
