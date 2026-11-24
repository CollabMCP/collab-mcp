// Coalesces contact syncs. A caller that only needs some recent list joins
// the sync in flight; one that reacts to a change the server made after that
// sync may have read its list (a `contacts_changed` notice, a send refused
// with `forbidden`) needs a sync that starts later, so it gets exactly one
// follow-up after the running one, shared by everyone who asks meanwhile.

export interface ContactSyncScheduler<T> {
	/** Joins the sync in flight, or starts one. */
	sync(): Promise<T>;
	/** A sync whose request starts after this call (at most one queued). */
	fresh(): Promise<T>;
	/**
	 * After a `contacts_changed` notice: `fresh()` now, or once the throttle
	 * window since the last notice-triggered sync ends (at most one pending).
	 */
	notice(): void;
	close(): void;
}

export function createContactSyncScheduler<T>(options: {
	run: () => Promise<T>;
	now: () => number;
	/** Notice-triggered syncs start at most this often. */
	intervalMs: number;
	onError: (error: unknown) => void;
}): ContactSyncScheduler<T> {
	let running: Promise<T> | undefined;
	let followUp: Promise<T> | undefined;
	let lastNotice = Number.NEGATIVE_INFINITY;
	let timer: ReturnType<typeof setTimeout> | undefined;

	const sync = () => {
		running ??= options.run().finally(() => {
			running = undefined;
		});
		return running;
	};

	const fresh = () => {
		if (!running) return sync();
		followUp ??= running
			.catch(() => undefined)
			.then(() => {
				followUp = undefined;
				return sync();
			});
		return followUp;
	};

	return {
		sync,
		fresh,
		notice() {
			if (timer !== undefined) return;
			const run = () => {
				timer = undefined;
				lastNotice = options.now();
				fresh().catch(options.onError);
			};
			const wait = lastNotice + options.intervalMs - options.now();
			if (wait <= 0) {
				run();
				return;
			}
			timer = setTimeout(run, wait);
			(timer as { unref?: () => void }).unref?.();
		},
		close() {
			clearTimeout(timer);
			timer = undefined;
		},
	};
}
