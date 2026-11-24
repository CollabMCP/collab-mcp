export type StoreErrorCode =
	/** The database was written by a newer client; this process must restart. */
	| "store_newer_than_client"
	/** The data directory is unusable (wrong owner, not a directory, ...). */
	| "data_dir_invalid"
	/** The stored schema version is not a valid number. */
	| "schema_invalid"
	/** The stored device row does not match its unwrapped keys. */
	| "device_corrupt";

const MESSAGES: Record<StoreErrorCode, string> = {
	store_newer_than_client:
		"the device store was updated by a newer version: please restart this session",
	data_dir_invalid: "the data directory is not usable",
	schema_invalid: "the device store has an invalid schema version",
	device_corrupt: "the stored device identity is inconsistent",
};

export class StoreError extends Error {
	readonly code: StoreErrorCode;

	constructor(code: StoreErrorCode, detail?: string) {
		super(detail ? `${MESSAGES[code]} (${detail})` : MESSAGES[code]);
		this.name = "StoreError";
		this.code = code;
	}
}
