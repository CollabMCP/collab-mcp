// Whether this device sends receipts (`delivered`, `read`) for the messages it
// receives (spec/signals.md section 3): a device setting in `meta` (on by
// default) and a per-contact override in `contacts.send_receipts` (NULL
// follows the device setting). Receiving receipts needs no setting.

import type { Db } from "../store/db.ts";

/** Meta key of the device setting: "1" or "0"; absent means on. */
export const SEND_RECEIPTS_META_KEY = "send_receipts";

export const DEFAULT_SEND_RECEIPTS = true;

/** The device setting. An unreadable store reads as off (receipts reveal read times). */
export function readSendReceipts(db: Pick<Db, "prepare">): boolean {
	try {
		const row = db
			.prepare("SELECT value FROM meta WHERE key = ?")
			.get(SEND_RECEIPTS_META_KEY);
		if (row === undefined) return DEFAULT_SEND_RECEIPTS;
		return row.value === "1";
	} catch {
		return false;
	}
}

export function writeSendReceipts(db: Db, enabled: boolean): void {
	if (typeof enabled !== "boolean") throw new TypeError("enabled: boolean");
	db.transaction((tx) => {
		tx.prepare(
			"INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
		).run(SEND_RECEIPTS_META_KEY, enabled ? "1" : "0");
	});
}

/** The override for one contact: true, false, or null (follows the device setting). */
export function readContactSendReceipts(
	db: Pick<Db, "prepare">,
	deviceId: string,
): boolean | null {
	const row = db
		.prepare("SELECT send_receipts FROM contacts WHERE device_id = ?")
		.get(deviceId);
	if (row === undefined || row.send_receipts === null) return null;
	return Number(row.send_receipts) === 1;
}

/** Sets or clears (null) the override for a contact. Returns false for an unknown contact. */
export function writeContactSendReceipts(
	db: Db,
	deviceId: string,
	enabled: boolean | null,
): boolean {
	if (enabled !== null && typeof enabled !== "boolean") {
		throw new TypeError("enabled: boolean or null");
	}
	return db.transaction(
		(tx) =>
			tx
				.prepare("UPDATE contacts SET send_receipts = ? WHERE device_id = ?")
				.run(enabled === null ? null : enabled ? 1 : 0, deviceId).changes > 0,
	);
}

/** Whether receipts go to `deviceId`: its override, else the device setting. Off on errors. */
export function sendsReceiptsTo(
	db: Pick<Db, "prepare">,
	deviceId: string,
): boolean {
	try {
		return readContactSendReceipts(db, deviceId) ?? readSendReceipts(db);
	} catch {
		return false;
	}
}
