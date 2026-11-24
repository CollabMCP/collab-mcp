import type { ClaimNotification } from "../notify/device.ts";
import type { Store } from "./store.ts";

export const MAX_CLAIM_ID_LENGTH = 256;
/** Rows older than this are pruned; a re-seen id after that may notify again. */
export const DEFAULT_CLAIM_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;

export interface NotificationClaimOptions {
	retentionMs?: number;
	now?: () => number;
}

/**
 * Per-device "notification already shown" claim for createDeviceNotifier:
 * INSERT OR IGNORE on the shared store, so exactly one process of the device
 * gets true for an id. Old rows are pruned at most once an hour per process.
 */
export function createNotificationClaim(
	store: Store,
	options: NotificationClaimOptions = {},
): ClaimNotification {
	const retention = options.retentionMs ?? DEFAULT_CLAIM_RETENTION_MS;
	const now = options.now ?? Date.now;
	let lastPrune = Number.NEGATIVE_INFINITY;
	return async (id: string) => {
		if (
			typeof id !== "string" ||
			id.length === 0 ||
			id.length > MAX_CLAIM_ID_LENGTH
		) {
			throw new Error("invalid notification id");
		}
		// Long-running process: stop once a newer client changed the layout.
		store.assertCurrent();
		const t = now();
		if (t - lastPrune >= PRUNE_INTERVAL_MS) {
			lastPrune = t;
			pruneNotificationClaims(store, t - retention);
		}
		const result = store.db
			.prepare(
				"INSERT OR IGNORE INTO notifications_sent (id, created_at) VALUES (?, ?)",
			)
			.run(id, t);
		return result.changes === 1;
	};
}

/** Deletes claims created before `before` (ms). Returns the number removed. */
export function pruneNotificationClaims(store: Store, before: number): number {
	return store.db
		.prepare("DELETE FROM notifications_sent WHERE created_at < ?")
		.run(before).changes;
}
