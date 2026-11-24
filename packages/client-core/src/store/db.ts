// Minimal SQLite access shared by both runtimes. No native addons: Bun uses its
// built-in `bun:sqlite`, Node uses the built-in `node:sqlite` (DatabaseSync).

/** Values that may be bound to a statement parameter. */
export type SqlValue = string | number | bigint | Uint8Array | null;

/** A result row; column values as returned by SQLite. */
export type Row = Record<string, unknown>;

export interface StatementResult {
	changes: number;
	lastInsertRowid: number | bigint;
}

/** A prepared statement. Only positional parameters (`?`) are supported. */
export interface Statement {
	run(...params: SqlValue[]): StatementResult;
	/** First row, or undefined when there is none. */
	get(...params: SqlValue[]): Row | undefined;
	all(...params: SqlValue[]): Row[];
}

export type DriverName = "bun" | "node";

/** The low-level connection a driver provides. */
export interface Driver {
	readonly name: DriverName;
	exec(sql: string): void;
	prepare(sql: string): Statement;
	close(): void;
}

export interface Db {
	readonly driver: DriverName;
	readonly path: string;
	/** True while a transaction started through this interface is open. */
	readonly inTransaction: boolean;
	exec(sql: string): void;
	prepare(sql: string): Statement;
	/**
	 * Runs `fn` inside `BEGIN IMMEDIATE ... COMMIT` (write lock taken up front, so
	 * concurrent writers wait on busy_timeout instead of failing on upgrade).
	 * Rolls back when `fn` or the COMMIT throws. Not reentrant. `fn` must be
	 * synchronous: there is deliberately no async variant, because any other
	 * code of the process using the same connection during an await would
	 * silently become part of (and roll back with) the transaction. Do slow
	 * work (keychain, network) before or after the transaction.
	 */
	transaction<T>(fn: (db: Db) => T): T;
	close(): void;
}

export function isBunRuntime(): boolean {
	return typeof process.versions.bun === "string";
}

/** Opens (creating if needed) a database file with the driver for this runtime. */
export async function openDb(
	path: string,
	options: { driver?: DriverName } = {},
): Promise<Db> {
	const name = options.driver ?? (isBunRuntime() ? "bun" : "node");
	let driver: Driver;
	if (name === "bun") {
		const mod = await import("./driver-bun.ts");
		driver = mod.openBunDriver(path);
	} else {
		const mod = await import("./driver-node.ts");
		driver = mod.openNodeDriver(path);
	}
	return wrapDriver(driver, path);
}

function wrapDriver(driver: Driver, path: string): Db {
	let inTransaction = false;
	let closed = false;

	const begin = () => {
		if (inTransaction) throw new Error("nested transactions are not supported");
		driver.exec("BEGIN IMMEDIATE");
		inTransaction = true;
	};
	const rollback = () => {
		inTransaction = false;
		try {
			driver.exec("ROLLBACK");
		} catch {
			// SQLite may already have rolled back (e.g. after SQLITE_FULL).
		}
	};
	const commit = () => {
		try {
			driver.exec("COMMIT");
		} catch (error) {
			// A failed COMMIT (deferred constraint, SQLITE_FULL, IOERR, BUSY) can
			// leave the transaction open and the write lock held: end it.
			rollback();
			throw error;
		}
		inTransaction = false;
	};

	const db: Db = {
		driver: driver.name,
		path,
		get inTransaction() {
			return inTransaction;
		},
		exec: (sql) => driver.exec(sql),
		prepare: (sql) => driver.prepare(sql),
		transaction<T>(fn: (db: Db) => T): T {
			begin();
			let result: T;
			try {
				result = fn(db);
				if (
					result !== null &&
					typeof result === "object" &&
					typeof (result as { then?: unknown }).then === "function"
				) {
					throw new Error("transaction callbacks must be synchronous");
				}
			} catch (error) {
				rollback();
				throw error;
			}
			commit();
			return result;
		},
		close() {
			if (closed) return;
			closed = true;
			if (inTransaction) rollback();
			driver.close();
		},
	};
	return db;
}
