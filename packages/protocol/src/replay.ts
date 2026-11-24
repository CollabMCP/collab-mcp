/**
 * Replay detection for opened envelopes. See spec/envelopes.md section 9.
 *
 * Item IDs are chosen by the sender, so a guard is keyed by (sender device ID,
 * item ID): a malicious contact reusing another sender's item ID must not be
 * able to suppress that sender's item.
 *
 * This is a fast first line only. Durable deduplication is done by the client
 * store (unique (sender device ID, item ID) in the local database), which
 * survives restarts and covers stored items that arrive days later.
 *
 * Two steps: `openEnvelope` only calls `seen` (check). The caller calls
 * `remember` after it has committed the item to its store, so an item whose
 * storage or processing failed is not rejected as a replay when the server
 * redelivers it. `seen` returning true means "remembered in this process", not
 * "stored": a `replay` error must never be treated as "already stored, ack it"
 * unless the store confirms that it holds (sender, item).
 */
export interface ReplayGuard {
	/** True if this (sender, item) pair was remembered. Never records. */
	seen(senderDeviceId: string, itemId: string): boolean;
	/** Records the pair. Call only after the item is committed to the store. */
	remember(senderDeviceId: string, itemId: string): void;
}

export const DEFAULT_REPLAY_GUARD_CAPACITY = 100_000;

/** Device IDs never contain a space, so the key is unambiguous. */
function replayKey(senderDeviceId: string, itemId: string): string {
	return `${senderDeviceId} ${itemId}`;
}

/**
 * In-memory ReplayGuard with a bounded number of entries. When full, the
 * oldest remembered entry is forgotten (insertion order), so a replay older than
 * the last `capacity` items is not detected here; the client store catches it.
 */
export class MemoryReplayGuard implements ReplayGuard {
	readonly #capacity: number;
	readonly #entries = new Set<string>();

	constructor(capacity: number = DEFAULT_REPLAY_GUARD_CAPACITY) {
		if (!Number.isSafeInteger(capacity) || capacity < 1) {
			throw new RangeError("capacity must be a positive integer");
		}
		this.#capacity = capacity;
	}

	seen(senderDeviceId: string, itemId: string): boolean {
		return this.#entries.has(replayKey(senderDeviceId, itemId));
	}

	remember(senderDeviceId: string, itemId: string): void {
		const key = replayKey(senderDeviceId, itemId);
		if (this.#entries.has(key)) return;
		this.#entries.add(key);
		if (this.#entries.size > this.#capacity) {
			const oldest = this.#entries.values().next();
			if (!oldest.done) this.#entries.delete(oldest.value);
		}
	}

	get size(): number {
		return this.#entries.size;
	}
}
