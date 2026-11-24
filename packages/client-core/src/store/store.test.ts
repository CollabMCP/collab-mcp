import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	chmodSync,
	mkdtempSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "./db.ts";
import { StoreError } from "./errors.ts";
import {
	MIGRATIONS,
	type Migration,
	migrate,
	readSchemaVersion,
} from "./migrations.ts";
import { DB_FILE_NAME, openStore } from "./store.ts";

let root: string;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "collab-store-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("openStore", () => {
	test("uses the bun driver under bun and sets the pragmas", async () => {
		const store = await openStore({ dataDir: join(root, "d") });
		try {
			expect(store.db.driver).toBe("bun");
			const get = (sql: string) =>
				Object.values(store.db.prepare(sql).get() ?? {})[0];
			expect(get("PRAGMA journal_mode")).toBe("wal");
			expect(get("PRAGMA foreign_keys")).toBe(1);
			expect(get("PRAGMA synchronous")).toBe(1); // NORMAL
			expect(get("PRAGMA busy_timeout")).toBe(15000);
			expect(store.schemaVersion).toBe(MIGRATIONS.length);
			expect(readSchemaVersion(store.db)).toBe(MIGRATIONS.length);
		} finally {
			store.close();
		}
	});

	test("creates the initial tables", async () => {
		const store = await openStore({ dataDir: join(root, "d") });
		const names = store.db
			.prepare(
				"SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
			)
			.all()
			.map((r) => r.name);
		store.close();
		// Later migrations add more tables; these must be there.
		expect(names).toEqual(
			expect.arrayContaining([
				"account",
				"device",
				"meta",
				"notifications_sent",
				"policy_rules",
			]),
		);
	});

	test.skipIf(process.platform === "win32")(
		"data dir is 0700 and database files are 0600",
		async () => {
			const dir = join(root, "d");
			const store = await openStore({ dataDir: dir });
			store.db
				.prepare("INSERT INTO notifications_sent VALUES (?, ?)")
				.run("x", 1);
			expect(statSync(dir).mode & 0o777).toBe(0o700);
			for (const f of [DB_FILE_NAME, `${DB_FILE_NAME}-wal`]) {
				expect(statSync(join(dir, f)).mode & 0o777).toBe(0o600);
			}
			store.close();
		},
	);

	test.skipIf(process.platform === "win32")(
		"an existing loose device.db, -wal and -shm are tightened to 0600",
		async () => {
			const dir = join(root, "d");
			(await openStore({ dataDir: dir })).close();
			for (const f of ["", "-wal", "-shm"]) {
				writeFileSync(join(dir, `${DB_FILE_NAME}${f}`), "", { flag: "a" });
				chmodSync(join(dir, `${DB_FILE_NAME}${f}`), 0o644);
			}
			const store = await openStore({ dataDir: dir });
			store.db
				.prepare("INSERT INTO notifications_sent VALUES (?, ?)")
				.run("x", 1);
			for (const f of ["", "-wal", "-shm"]) {
				expect(statSync(join(dir, `${DB_FILE_NAME}${f}`)).mode & 0o777).toBe(
					0o600,
				);
			}
			expect(store.warnings).toEqual([]);
			store.close();
		},
	);

	test.skipIf(process.platform === "win32")(
		"refuses a symlinked device.db or -wal",
		async () => {
			const dir = join(root, "d");
			(await openStore({ dataDir: dir })).close();
			const elsewhere = join(root, "elsewhere.db");
			writeFileSync(elsewhere, "");
			rmSync(join(dir, DB_FILE_NAME));
			symlinkSync(elsewhere, join(dir, DB_FILE_NAME));
			const err = await openStore({ dataDir: dir }).catch((e) => e);
			expect(err).toBeInstanceOf(StoreError);
			expect(err.code).toBe("data_dir_invalid");
			expect(err.message).toContain("symlink");

			for (const f of ["", "-wal", "-shm"]) {
				rmSync(join(dir, `${DB_FILE_NAME}${f}`), { force: true });
			}
			symlinkSync(elsewhere, join(dir, `${DB_FILE_NAME}-wal`));
			const wal = await openStore({ dataDir: dir }).catch((e) => e);
			expect(wal.code).toBe("data_dir_invalid");
		},
	);

	test("transactions re-check the schema version", async () => {
		const dir = join(root, "d");
		const store = await openStore({ dataDir: dir });
		store.db
			.prepare("UPDATE meta SET value = ? WHERE key = 'schema_version'")
			.run(String(MIGRATIONS.length + 1));
		const err = (() => {
			try {
				store.db.transaction(() => 1);
			} catch (e) {
				return e as StoreError;
			}
		})();
		expect(err?.code).toBe("store_newer_than_client");
		expect(store.db.inTransaction).toBe(false);
		store.close();
	});

	test("reopening is a no-op migration", async () => {
		const dir = join(root, "d");
		(await openStore({ dataDir: dir })).close();
		const store = await openStore({ dataDir: dir });
		expect(readSchemaVersion(store.db)).toBe(MIGRATIONS.length);
		store.close();
	});

	test("refuses a store written by a newer client", async () => {
		const dir = join(root, "d");
		const first = await openStore({ dataDir: dir });
		first.db
			.prepare("UPDATE meta SET value = ? WHERE key = 'schema_version'")
			.run(String(MIGRATIONS.length + 1));
		first.close();
		const error = await openStore({ dataDir: dir }).catch((e) => e);
		expect(error).toBeInstanceOf(StoreError);
		expect(error.code).toBe("store_newer_than_client");
		expect(error.message).toContain("please restart this session");
	});

	test("assertCurrent notices a newer migration after open", async () => {
		const dir = join(root, "d");
		const old = await openStore({ dataDir: dir });
		old.assertCurrent();
		const newer: Migration[] = [
			...MIGRATIONS,
			{
				version: MIGRATIONS.length + 1,
				name: "future",
				up: (db) => db.exec("CREATE TABLE future_table (x INTEGER)"),
			},
		];
		const fresh = await openStore({ dataDir: dir, migrations: newer });
		expect(fresh.schemaVersion).toBe(MIGRATIONS.length + 1);
		fresh.close();
		expect(() => old.assertCurrent()).toThrow(StoreError);
		old.close();
		// A later old process refuses to open.
		const err = await openStore({ dataDir: dir }).catch((e) => e);
		expect(err.code).toBe("store_newer_than_client");
	});

	test("the sent status migration: delivered becomes pushed, legacy writes still work", async () => {
		const db = await openDb(join(root, "p.db"));
		try {
			migrate(
				db,
				MIGRATIONS.filter((m) => m.version < 12),
			);
			const add = (id: string, status: string) =>
				db
					.prepare(
						`INSERT INTO sent_items (item_id, recipient_device_id, kind, delivery_class, payload, created_ms, status, updated_at, receipt_state)
						 VALUES (?, 'R', 'message', 'durable', '{}', 1, ?, 1, 'read')`,
					)
					.run(id, status);
			add("a", "delivered");
			add("b", "queued");
			migrate(db);
			const rows = db
				.prepare(
					"SELECT item_id, status, receipt_state FROM sent_items ORDER BY item_id",
				)
				.all();
			expect(rows).toEqual([
				{ item_id: "a", status: "pushed", receipt_state: "read" },
				{ item_id: "b", status: "queued", receipt_state: "read" },
			]);
			// An older process still running may write the former name.
			add("c", "delivered");
			expect(() => add("d", "seen")).toThrow();
			const indexes = db
				.prepare(
					"SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'sent_items' AND name NOT LIKE 'sqlite_%' ORDER BY name",
				)
				.all()
				.map((r) => r.name);
			expect(indexes).toEqual(["sent_items_task", "sent_items_thread"]);
		} finally {
			db.close();
		}
	});

	test("the receipts migration: earlier messages never get receipts", async () => {
		const db = await openDb(join(root, "r.db"));
		try {
			migrate(
				db,
				MIGRATIONS.filter((m) => m.version < 10),
			);
			db.transaction((tx) => {
				for (const [item, kind] of [
					["m", "message"],
					["t", "task_request"],
				] as const) {
					tx.prepare(
						`INSERT INTO inbox_items (sender_device_id, item_id, kind, delivery_class, payload, created_ms, received_at, policy_effect, needs_dialog)
						 VALUES ('S', ?, ?, 'durable', '{}', 1, 1, 'allow', 0)`,
					).run(item, kind);
				}
			});
			migrate(db);
			const rows = db
				.prepare(
					"SELECT item_id, receipt_sent, receipt_claimed_at FROM inbox_items ORDER BY item_id",
				)
				.all();
			expect(rows).toEqual([
				{ item_id: "m", receipt_sent: "read", receipt_claimed_at: null },
				{ item_id: "t", receipt_sent: null, receipt_claimed_at: null },
			]);
			expect(() =>
				db.prepare("UPDATE inbox_items SET receipt_sent = 'seen'").run(),
			).toThrow();
		} finally {
			db.close();
		}
	});

	test("the inbox deletion migration keeps rowids and never reuses them", async () => {
		const db = await openDb(join(root, "m.db"));
		try {
			migrate(
				db,
				MIGRATIONS.filter((m) => m.version < 9),
			);
			const add = (tx: typeof db, rowid: number, item: string) =>
				tx
					.prepare(
						`INSERT INTO inbox_items (rowid, sender_device_id, item_id, kind, delivery_class, payload, created_ms, received_at, policy_effect, needs_dialog)
						 VALUES (?, 'S', ?, 'message', 'durable', '{}', 1, 1, 'allow', 0)`,
					)
					.run(rowid, item);
			db.transaction((tx) => {
				add(tx, 3, "a");
				add(tx, 7, "b");
			});
			migrate(db);
			const rows = db
				.prepare("SELECT rowid AS r, item_id FROM inbox_items ORDER BY rowid")
				.all();
			expect(rows.map((r) => [Number(r.r), r.item_id])).toEqual([
				[3, "a"],
				[7, "b"],
			]);
			db.transaction((tx) =>
				tx.prepare("DELETE FROM inbox_items WHERE item_id = 'b'").run(),
			);
			db.transaction((tx) =>
				tx
					.prepare(
						`INSERT INTO inbox_items (sender_device_id, item_id, kind, delivery_class, payload, created_ms, received_at, policy_effect, needs_dialog)
						 VALUES ('S', 'c', 'message', 'durable', '{}', 1, 1, 'allow', 0)`,
					)
					.run(),
			);
			const c = db
				.prepare("SELECT rowid AS r FROM inbox_items WHERE item_id = 'c'")
				.get();
			expect(Number(c?.r)).toBe(8);
		} finally {
			db.close();
		}
	});

	test("rejects a malformed schema version", async () => {
		const dir = join(root, "d");
		const store = await openStore({ dataDir: dir });
		store.db
			.prepare("UPDATE meta SET value = ? WHERE key = 'schema_version'")
			.run("1; DROP");
		store.close();
		const err = await openStore({ dataDir: dir }).catch((e) => e);
		expect(err.code).toBe("schema_invalid");
	});
});

describe("migrate", () => {
	test("rejects out-of-order migration lists", async () => {
		const db = await openDb(join(root, "x.db"));
		const bad: Migration[] = [
			{ version: 2, name: "skip", up: () => undefined },
		];
		expect(() => migrate(db, bad)).toThrow(/expected 1/);
		db.close();
	});

	test("a failing migration rolls back entirely", async () => {
		const db = await openDb(join(root, "x.db"));
		const list: Migration[] = [
			...MIGRATIONS,
			{
				version: MIGRATIONS.length + 1,
				name: "broken",
				up: (tx) => {
					tx.exec("CREATE TABLE half (x INTEGER)");
					throw new Error("boom");
				},
			},
		];
		expect(() => migrate(db, list)).toThrow("boom");
		expect(readSchemaVersion(db)).toBe(0);
		const half = db
			.prepare("SELECT name FROM sqlite_master WHERE name IN ('half', 'meta')")
			.all();
		expect(half).toEqual([]);
		db.close();
	});
});

describe("Db transactions", () => {
	test("rollback on throw, commit on success", async () => {
		const db = await openDb(join(root, "t.db"));
		db.exec("CREATE TABLE t (x INTEGER)");
		expect(() =>
			db.transaction((tx) => {
				tx.prepare("INSERT INTO t VALUES (1)").run();
				throw new Error("no");
			}),
		).toThrow("no");
		db.transaction((tx) => tx.prepare("INSERT INTO t VALUES (2)").run());
		expect(db.prepare("SELECT x FROM t").all()).toEqual([{ x: 2 }]);
		expect(db.inTransaction).toBe(false);
		db.close();
	});

	test("nested transactions are refused", async () => {
		const db = await openDb(join(root, "t.db"));
		expect(() => db.transaction(() => db.transaction(() => 1))).toThrow(
			/nested/,
		);
		expect(db.inTransaction).toBe(false);
		db.close();
	});

	test("a failing COMMIT rolls back and frees the connection", async () => {
		const db = await openDb(join(root, "t.db"));
		db.exec("PRAGMA foreign_keys = ON");
		db.exec("CREATE TABLE p (id INTEGER PRIMARY KEY)");
		db.exec(
			"CREATE TABLE c (pid INTEGER REFERENCES p (id) DEFERRABLE INITIALLY DEFERRED)",
		);
		// The deferred foreign key is only checked by COMMIT, which then fails
		// and leaves the SQLite transaction open.
		expect(() =>
			db.transaction((tx) => tx.prepare("INSERT INTO c VALUES (42)").run()),
		).toThrow(/FOREIGN KEY/i);
		expect(db.inTransaction).toBe(false);
		db.transaction((tx) => tx.prepare("INSERT INTO p VALUES (1)").run());
		expect(db.prepare("SELECT count(*) AS n FROM c").get()).toEqual({ n: 0 });
		expect(db.prepare("SELECT count(*) AS n FROM p").get()).toEqual({ n: 1 });
		db.close();
	});

	test("async transaction callbacks are refused", async () => {
		const db = await openDb(join(root, "t.db"));
		expect(() => db.transaction(async () => 1)).toThrow(/synchronous/);
		expect(db.inTransaction).toBe(false);
		db.close();
	});

	test("get returns undefined for no row and blobs round-trip", async () => {
		const db = await openDb(join(root, "t.db"));
		db.exec("CREATE TABLE b (v BLOB)");
		expect(db.prepare("SELECT v FROM b").get()).toBeUndefined();
		db.prepare("INSERT INTO b VALUES (?)").run(Uint8Array.of(1, 2, 3));
		const v = db.prepare("SELECT v FROM b").get()?.v;
		expect(v).toBeInstanceOf(Uint8Array);
		expect(Array.from(v as Uint8Array)).toEqual([1, 2, 3]);
		db.close();
	});
});
