import { join } from "node:path";
import {
	allowInsecureDir,
	type DataDirOptions,
	ensureDataDir,
	insecureHandler,
	resolveDataDir,
} from "./data-dir.ts";
import { type Db, type DriverName, openDb } from "./db.ts";
import { StoreError } from "./errors.ts";
import {
	latestVersion,
	MIGRATIONS,
	type Migration,
	migrate,
	readSchemaVersion,
} from "./migrations.ts";
import { ensureOwnerOnlyFile } from "./secure-file.ts";

export const DB_FILE_NAME = "device.db";

/**
 * Copies the WAL into the database and truncates it, so content just erased
 * (with secure_delete on) does not stay in old WAL frames. Best effort: a
 * busy database (another process reading) keeps the WAL until later.
 */
export function checkpointErased(db: Pick<Db, "exec" | "inTransaction">): void {
	if (db.inTransaction) return;
	try {
		db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
	} catch {
		// best effort
	}
}
export const DEFAULT_BUSY_TIMEOUT_MS = 15_000;

export interface OpenStoreOptions extends DataDirOptions {
	driver?: DriverName;
	busyTimeoutMs?: number;
	/** Override the migration list (tests only). */
	migrations?: readonly Migration[];
}

export interface Store {
	/** Real path of the data dir (symlinks resolved, checked at open). */
	readonly dataDir: string;
	readonly dbPath: string;
	/**
	 * The shared connection. `db.transaction` re-checks the schema version
	 * under the write lock (see `assertCurrent`) before running its callback.
	 */
	readonly db: Db;
	/** Schema version this code knows (and migrated the store to). */
	readonly schemaVersion: number;
	/**
	 * Permission problems accepted because COLLAB_ALLOW_INSECURE_DIR=1 is set.
	 * Empty normally; status displays show them.
	 */
	readonly warnings: readonly string[];
	/**
	 * Re-reads the stored schema version (two indexed reads) and throws
	 * `store_newer_than_client` when a newer process has migrated the store
	 * since this one opened it. Long-running processes call it at the start of
	 * every batch of store operations that does not go through
	 * `db.transaction` (which checks by itself).
	 */
	assertCurrent(): void;
	close(): void;
}

function isBusy(error: unknown): boolean {
	const text = String((error as { code?: unknown })?.code ?? "").toUpperCase();
	const message = String((error as { message?: unknown })?.message ?? "");
	return text.includes("BUSY") || /database is locked/i.test(message);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function withBusyRetry<T>(fn: () => T, deadlineMs: number): Promise<T> {
	const end = Date.now() + deadlineMs;
	for (let attempt = 0; ; attempt++) {
		try {
			return fn();
		} catch (error) {
			if (!isBusy(error) || Date.now() >= end) throw error;
			await sleep(Math.min(5 + attempt * 10, 100) + Math.random() * 10);
		}
	}
}

function assertSchemaCurrent(db: Db, known: number): void {
	const found = readSchemaVersion(db);
	if (found > known) {
		throw new StoreError(
			"store_newer_than_client",
			`store schema ${found}, this client knows ${known}`,
		);
	}
}

/** The shared connection, with the schema check inside every transaction. */
function checkedDb(db: Db, known: number): Db {
	const checked: Db = {
		driver: db.driver,
		path: db.path,
		get inTransaction() {
			return db.inTransaction;
		},
		exec: (sql) => db.exec(sql),
		prepare: (sql) => db.prepare(sql),
		transaction<T>(fn: (db: Db) => T): T {
			return db.transaction(() => {
				assertSchemaCurrent(db, known);
				return fn(checked);
			});
		},
		close: () => db.close(),
	};
	return checked;
}

/**
 * Opens the device store shared by all processes of this device: checks and
 * creates the data dir (see `ensureDataDir`), makes sure `device.db`, `-wal`
 * and `-shm` are regular files (no symlinks), owned by us and 0600 (an
 * existing looser file is tightened and verified), enables WAL,
 * busy_timeout, foreign keys and synchronous=NORMAL, then runs pending
 * migrations. Throws StoreError `store_newer_than_client` when a newer client
 * wrote it, `data_dir_invalid` for unsafe locations or files.
 */
export async function openStore(
	options: OpenStoreOptions = {},
): Promise<Store> {
	const platform = options.platform ?? process.platform;
	const env = options.env ?? process.env;
	const { path: dataDir, warnings } = ensureDataDir(resolveDataDir(options), {
		platform,
		env,
		...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
	});
	const insecure = insecureHandler(allowInsecureDir(env), warnings);
	const dbPath = join(dataDir, DB_FILE_NAME);
	const files = () => {
		for (const suffix of ["", "-wal", "-shm"]) {
			ensureOwnerOnlyFile(`${dbPath}${suffix}`, {
				// Pre-create the main file owner-only so SQLite (which copies its
				// mode to -wal and -shm) never creates it with the umask default.
				create: suffix === "",
				platform,
				insecure,
			});
		}
	};
	files();

	const busyTimeoutMs = options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS;
	const migrations = options.migrations ?? MIGRATIONS;
	const db = await openDb(
		dbPath,
		options.driver ? { driver: options.driver } : {},
	);
	try {
		db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.floor(busyTimeoutMs))}`);
		// Switching to WAL needs a brief exclusive lock and does not always go
		// through the busy handler, so retry it explicitly.
		await withBusyRetry(() => {
			const row = db.prepare("PRAGMA journal_mode = WAL").get();
			const mode = String(row?.journal_mode ?? "").toLowerCase();
			if (mode !== "wal") throw new Error(`could not enable WAL (got ${mode})`);
		}, busyTimeoutMs);
		// The files now exist (WAL); check them again after SQLite opened them.
		files();
		db.exec("PRAGMA foreign_keys = ON");
		// Deleted or overwritten content (hidden messages, pruned items) is
		// zeroed in the file instead of staying in free pages.
		db.exec("PRAGMA secure_delete = ON");
		db.exec("PRAGMA synchronous = NORMAL");
		const schemaVersion = await withBusyRetry(
			() => migrate(db, migrations),
			busyTimeoutMs,
		);
		const known = latestVersion(migrations);
		return {
			dataDir,
			dbPath,
			db: checkedDb(db, known),
			schemaVersion,
			warnings,
			assertCurrent: () => assertSchemaCurrent(db, known),
			close: () => db.close(),
		};
	} catch (error) {
		db.close();
		throw error;
	}
}
