// Node driver on the built-in `node:sqlite` module (no native addon).

import type { StatementSync } from "node:sqlite";
import type {
	Driver,
	Row,
	SqlValue,
	Statement,
	StatementResult,
} from "./db.ts";

// Loaded at call time rather than with a static import, so bundlers targeting
// Bun (single binary builds) do not hoist a module that Bun does not provide.
function loadNodeSqlite(): typeof import("node:sqlite") {
	return process.getBuiltinModule("node:sqlite");
}

export function openNodeDriver(path: string): Driver {
	const { DatabaseSync } = loadNodeSqlite();
	const db = new DatabaseSync(path, { open: true });
	const cache = new Map<string, Statement>();
	return {
		name: "node",
		exec: (sql) => db.exec(sql),
		prepare: (sql) => {
			const cached = cache.get(sql);
			if (cached) return cached;
			const stmt: StatementSync = db.prepare(sql);
			const wrapped: Statement = {
				run: (...params: SqlValue[]): StatementResult => {
					const r = stmt.run(...params);
					return {
						changes: Number(r.changes),
						lastInsertRowid: r.lastInsertRowid,
					};
				},
				get: (...params: SqlValue[]) =>
					(stmt.get(...params) as Row | undefined) ?? undefined,
				all: (...params: SqlValue[]) => stmt.all(...params) as Row[],
			};
			cache.set(sql, wrapped);
			return wrapped;
		},
		close: () => {
			cache.clear();
			db.close();
		},
	};
}
