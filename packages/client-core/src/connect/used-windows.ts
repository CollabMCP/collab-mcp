// Window ids this device has used for a CPace run (spec/connect.md section 3,
// client requirement 1). A device never starts a second run for a window id it
// used before; ids are remembered at least for the window TTL plus both run
// timeouts, across all processes of the device (store-backed variant).

import type { Db } from "../store/db.ts";

export interface UsedWindowIds {
	/**
	 * Records `windowId` as used until `until` (Unix ms). Returns false when it
	 * was recorded before and not yet forgotten. Throws on storage errors (the
	 * caller fails closed).
	 */
	claim(windowId: string, until: number): boolean;
}

/** Per-process memory only (tests, or a connector without a store). */
export function memoryUsedWindowIds(
	now: () => number = Date.now,
): UsedWindowIds {
	const ids = new Map<string, number>();
	return {
		claim(windowId, until) {
			const t = now();
			for (const [id, u] of ids) if (u <= t) ids.delete(id);
			if (ids.has(windowId)) return false;
			ids.set(windowId, until);
			return true;
		},
	};
}

const PREFIX = "connect_used_window:";

/**
 * Store-backed: one row per id in the existing `meta` table
 * (`connect_used_window:<windowId>` -> expiry in Unix ms). Expired rows are
 * pruned on every claim, so the table holds only the ids of the last
 * TTL plus run timeouts (each id needs a successful `cw_open` / `cw_join`,
 * which the server rate-limits).
 */
export function storeUsedWindowIds(
	db: Db,
	now: () => number = Date.now,
): UsedWindowIds {
	return {
		claim(windowId, until) {
			return db.transaction((tx) => {
				tx.prepare(
					"DELETE FROM meta WHERE key GLOB 'connect_used_window:*' AND CAST(value AS INTEGER) <= ?",
				).run(now());
				const r = tx
					.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)")
					.run(`${PREFIX}${windowId}`, String(Math.trunc(until)));
				return r.changes === 1;
			});
		},
	};
}
