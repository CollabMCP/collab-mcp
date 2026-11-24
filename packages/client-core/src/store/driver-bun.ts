// Bun driver. Loaded only through a dynamic import when running under Bun, so
// Node never resolves `bun:sqlite`. This is the single place in client-core
// source allowed to import a Bun module.

// biome-ignore lint/style/noRestrictedImports: Bun-only SQLite driver, loaded dynamically only when process.versions.bun is set; Node uses driver-node.ts.
import { Database } from "bun:sqlite";
import type {
	Driver,
	Row,
	SqlValue,
	Statement,
	StatementResult,
} from "./db.ts";

export function openBunDriver(path: string): Driver {
	const db = new Database(path, { create: true, readwrite: true });
	const cache = new Map<string, Statement>();
	return {
		name: "bun",
		exec: (sql) => {
			db.run(sql);
		},
		prepare: (sql) => {
			const cached = cache.get(sql);
			if (cached) return cached;
			const stmt = db.prepare(sql);
			const wrapped: Statement = {
				run: (...params: SqlValue[]): StatementResult => {
					const r = stmt.run(...params);
					return { changes: r.changes, lastInsertRowid: r.lastInsertRowid };
				},
				get: (...params: SqlValue[]) =>
					(stmt.get(...params) as Row | null) ?? undefined,
				all: (...params: SqlValue[]) => stmt.all(...params) as Row[],
			};
			cache.set(sql, wrapped);
			return wrapped;
		},
		close: () => {
			cache.clear();
			db.close(false);
		},
	};
}
