import { checkNotifyInput, itemCount, SUMMARY_TAG } from "./compose.ts";
import { sanitizeText } from "./sanitize.ts";
import type { Notifier, NotifyInput, NotifyResult } from "./types.ts";

/**
 * Atomically record that a notification id was shown on this device. Resolves
 * true for the first caller across all processes of the device, false for every
 * later one (backed by the shared device database).
 */
export type ClaimNotification = (id: string) => Promise<boolean>;

export interface NotifyRateLimit {
	/** Notifications that may be shown back to back. */
	burst: number;
	/** One more notification is allowed every this many milliseconds. */
	refillMs: number;
}

export const DEFAULT_NOTIFY_RATE_LIMIT: NotifyRateLimit = {
	burst: 3,
	refillMs: 10_000,
};

export interface DeviceNotifierOptions {
	notifier: Notifier;
	claim: ClaimNotification;
	rateLimit?: NotifyRateLimit;
	/** Clock in milliseconds; injectable for tests. */
	now?: () => number;
	/** Waits the given milliseconds; injectable for tests. */
	sleep?: (ms: number) => Promise<void>;
	/** Receives the result of each "N new items" summary (for logging). */
	onSummary?: (result: NotifyResult) => void;
}

function defaultSleep(ms: number): Promise<void> {
	return new Promise((resolve) => {
		const timer = setTimeout(resolve, ms);
		// A pending summary must not keep the process alive on shutdown.
		(timer as { unref?: () => void }).unref?.();
	});
}

interface Pending {
	input: NotifyInput;
	resolve: (result: NotifyResult) => void;
}

/**
 * Wrap a notifier so each id is shown at most once per device, however many
 * session processes see the item, and so a burst of items cannot spawn a burst
 * of OS processes. Create one per process.
 *
 * - Claim errors fail closed (nothing is shown). A claimed id is not retried if
 *   the OS tool then fails.
 * - Every id is claimed before it is queued, so other sessions on the device do
 *   not show it again even when it ends up folded into a summary.
 * - At most one OS notification runs at a time, rate limited by a token bucket.
 *   Items over the limit resolve as "coalesced" and are shown together as one
 *   "N new items" notification when the next token is available.
 */
export function createDeviceNotifier(options: DeviceNotifierOptions): Notifier {
	const { notifier, claim } = options;
	const backend = notifier.backend;
	const limit = options.rateLimit ?? DEFAULT_NOTIFY_RATE_LIMIT;
	const burst = Math.max(1, Math.floor(limit.burst));
	const refillMs = Math.max(1, limit.refillMs);
	const now = options.now ?? Date.now;
	const sleep = options.sleep ?? defaultSleep;

	let tokens = burst;
	let lastRefill = now();
	let pending: Pending[] = [];
	let folded = 0;
	let running = false;
	let summaryDue = false;

	const refill = () => {
		const t = now();
		const elapsed = Math.max(0, t - lastRefill);
		tokens = Math.min(burst, tokens + elapsed / refillMs);
		lastRefill = t;
	};

	const show = async (input: NotifyInput): Promise<NotifyResult> => {
		try {
			return await notifier.notify(input);
		} catch (error) {
			return {
				status: "failed",
				backend,
				detail: sanitizeText(String(error), 200),
			};
		}
	};

	const fold = (items: Pending[]) => {
		for (const item of items) {
			folded += itemCount(item.input);
			item.resolve({ status: "coalesced", backend });
		}
	};

	const showSummary = async () => {
		const count = folded;
		folded = 0;
		const result = await show({
			id: SUMMARY_TAG,
			senderName: "",
			kind: "items",
			count,
		});
		try {
			options.onSummary?.(result);
		} catch {
			// Logging hooks must not stop the queue.
		}
	};

	const pump = async () => {
		if (running) return;
		running = true;
		try {
			while (pending.length > 0 || folded > 0) {
				refill();
				if (tokens < 1) {
					// Over the limit: everything waiting goes into the next summary,
					// which then goes first once a token is available.
					fold(pending);
					pending = [];
					summaryDue = true;
					await sleep(Math.ceil((1 - tokens) * refillMs));
					continue;
				}
				tokens -= 1;
				if (summaryDue && folded > 0) {
					// New arrivals join the summary instead of delaying it.
					fold(pending);
					pending = [];
					summaryDue = false;
					await showSummary();
					continue;
				}
				const item = pending.shift();
				if (item) item.resolve(await show(item.input));
				else await showSummary();
			}
		} finally {
			running = false;
			summaryDue = false;
		}
	};

	return {
		backend,
		available: async () => {
			try {
				return await notifier.available();
			} catch {
				return false;
			}
		},
		notify: async (input: NotifyInput): Promise<NotifyResult> => {
			const invalid = checkNotifyInput(input);
			if (invalid !== undefined) {
				return { status: "invalid", backend, detail: invalid };
			}
			try {
				// Do not consume the id when this process cannot show anything.
				if (!(await notifier.available())) {
					return { status: "unavailable", backend };
				}
				if (!(await claim(input.id))) return { status: "duplicate", backend };
			} catch (error) {
				return {
					status: "failed",
					backend,
					detail: sanitizeText(`claim failed: ${String(error)}`, 200),
				};
			}
			return new Promise<NotifyResult>((resolve) => {
				const item: Pending = { input, resolve };
				// While one notification runs, keep at most `burst` waiting; the
				// rest can only end up in a summary anyway.
				if (pending.length >= burst) fold([item]);
				else pending.push(item);
				void pump();
			});
		},
	};
}
