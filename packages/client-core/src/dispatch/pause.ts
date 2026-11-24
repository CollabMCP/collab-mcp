// Pausing collab: the user's visible switch to keep it quiet.
//
// - Device pause (`dispatch_settings` key `paused_at`, persists across
//   restarts): no instance takes new items; they are received and stored
//   and wait unassigned until the device is resumed.
// - Session pause (`dispatch_instances.paused_at`, ends with the instance):
//   the instance takes no new items; the dispatcher routes them to other
//   live, unpaused instances, else they wait unassigned.
//
// The dispatcher only decides who takes items. Connectors additionally keep
// a paused session's hooks and watchers from reporting anything (including
// updates on tasks it sent) and show the pause to the user.

import type { Db } from "../store/db.ts";

/** Settings key of the device pause (JSON number: when it started, ms). */
export const DEVICE_PAUSE_KEY = "paused_at";
/** Rule name stored with items held by a pause. */
export const PAUSED_RULE = "paused";

/** Which pause applies to an instance; each is when it started, or null. */
export interface PauseState {
	device: number | null;
	session: number | null;
}

function validTime(v: unknown): v is number {
	return typeof v === "number" && Number.isSafeInteger(v) && v > 0;
}

/** When the device was paused, or null (also for a damaged value). */
export function readDevicePause(db: Db): number | null {
	const row = db
		.prepare("SELECT value FROM dispatch_settings WHERE key = ?")
		.get(DEVICE_PAUSE_KEY);
	if (!row) return null;
	try {
		const v: unknown = JSON.parse(String(row.value));
		// A damaged value still means someone paused: fail closed (paused),
		// with an unknown start (1 ms after the epoch).
		return validTime(v) ? v : 1;
	} catch {
		return 1;
	}
}

/** Stores (a time) or clears (null) the device pause. Call in a transaction. */
export function writeDevicePause(db: Db, at: number | null): void {
	if (at === null) {
		db.prepare("DELETE FROM dispatch_settings WHERE key = ?").run(
			DEVICE_PAUSE_KEY,
		);
		return;
	}
	if (!validTime(at)) throw new Error("invalid pause time");
	db.prepare(
		"INSERT INTO dispatch_settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
	).run(DEVICE_PAUSE_KEY, JSON.stringify(at));
}

/** True when either pause applies. */
export function isPaused(state: PauseState): boolean {
	return state.device !== null || state.session !== null;
}
