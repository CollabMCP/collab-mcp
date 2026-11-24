// Per-instance hook state: which items the hooks of a session already told
// the agent about, so "what is new" is reported once (at session start, on
// a prompt or at a stop) and the stop hook continues a turn at most once per
// batch of items. Kept as a small owner-only JSON file in the harness's
// hook state folder of the data dir (hookStateDir).
//
// Each reported key keeps the time it was reported and is forgotten after
// REPORTED_RETENTION_MS (by age, not by count, so a large backlog of waiting
// items is never re-reported just because it is large). An item still
// waiting after that is reported once more, as a reminder.

import { randomBytes } from "node:crypto";
import {
	chmodSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { checkProfileId } from "../harness.ts";

/**
 * The hook state folder of a harness: `<data dir>/<harness id>/hook-state`.
 * Every function below takes this folder (not the data dir) as `dir`.
 */
export function hookStateDir(dataDir: string, harnessId: string): string {
	return join(dataDir, checkProfileId(harnessId), "hook-state");
}
/** Reported keys are forgotten after this long. */
export const REPORTED_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * Bounds the file size only (far above any real backlog); beyond it the
 * oldest keys are dropped first.
 */
export const MAX_REPORTED_ITEMS = 50_000;
/** State files untouched for this long are removed at session start. */
export const HOOK_STATE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

const INSTANCE_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_KEY_LENGTH = 300;

export interface HookState {
	/** `<senderDeviceId>/<itemId>` of reported items -> when (ms) they were reported. */
	reported: Record<string, number>;
}

export function itemKey(item: {
	senderDeviceId: string;
	itemId: string;
}): string {
	return `${item.senderDeviceId}/${item.itemId}`;
}

function statePath(dir: string, instanceId: string): string | undefined {
	if (!INSTANCE_ID_PATTERN.test(instanceId)) return undefined;
	return join(dir, `${instanceId}.json`);
}

/** Drops keys older than the retention, then the oldest beyond the cap. */
export function pruneReported(
	reported: Readonly<Record<string, number>>,
	now: number,
): Record<string, number> {
	const kept = Object.entries(reported).filter(
		([, at]) => now - at <= REPORTED_RETENTION_MS,
	);
	if (kept.length > MAX_REPORTED_ITEMS) {
		kept.sort((a, b) => b[1] - a[1]);
		kept.length = MAX_REPORTED_ITEMS;
	}
	return Object.fromEntries(kept);
}

/**
 * Reads the state; a missing or damaged file is an empty state. The older
 * format (a list of keys) counts as reported `now`.
 */
export function readHookState(
	dir: string,
	instanceId: string,
	now: number = Date.now(),
): HookState {
	const path = statePath(dir, instanceId);
	if (!path) return { reported: {} };
	try {
		const value = JSON.parse(readFileSync(path, "utf8")) as unknown;
		const raw = (value as { reported?: unknown } | null)?.reported;
		const reported: Record<string, number> = Object.create(null);
		const valid = (k: unknown): k is string =>
			typeof k === "string" && k.length > 0 && k.length < MAX_KEY_LENGTH;
		if (Array.isArray(raw)) {
			for (const k of raw) if (valid(k)) reported[k] = now;
		} else if (raw && typeof raw === "object") {
			for (const [k, at] of Object.entries(raw)) {
				if (valid(k) && typeof at === "number" && Number.isFinite(at)) {
					reported[k] = at;
				}
			}
		}
		return { reported: pruneReported(reported, now) };
	} catch {
		return { reported: {} };
	}
}

/**
 * Writes the state atomically (0600 file in a 0700 directory). The temp file
 * gets a random name and is created exclusively, so an existing file or
 * link at that name is never followed. Throws on I/O errors; callers treat
 * the state as best effort.
 */
export function writeHookState(
	dir: string,
	instanceId: string,
	state: HookState,
	now: number = Date.now(),
): void {
	const path = statePath(dir, instanceId);
	if (!path) return;
	writeAtomic(
		dir,
		path,
		JSON.stringify({ reported: pruneReported(state.reported, now) }),
	);
}

/**
 * Writes `body` to `path` atomically (0600 file in the 0700 state
 * directory). The temp file gets a random name and is created exclusively,
 * so an existing file or link at that name is never followed.
 */
export function writeAtomic(dir: string, path: string, body: string): void {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	if (process.platform !== "win32") chmodSync(dir, 0o700);
	const tmp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
	writeFileSync(tmp, body, { mode: 0o600, flag: "wx" });
	try {
		renameSync(tmp, path);
	} catch (error) {
		try {
			unlinkSync(tmp);
		} catch {
			// Already gone.
		}
		throw error;
	}
}

/** Adds keys to the reported set, reported at `now`. */
export function markReported(
	state: HookState,
	keys: readonly string[],
	now: number,
): HookState {
	const reported: Record<string, number> = { ...state.reported };
	for (const k of keys) if (!Object.hasOwn(reported, k)) reported[k] = now;
	return { reported };
}

/** Removes state files not written for `HOOK_STATE_RETENTION_MS`. Best effort. */
export function pruneHookStates(dir: string, now: number): void {
	try {
		for (const name of readdirSync(dir)) {
			const path = join(dir, name);
			try {
				if (now - statSync(path).mtimeMs > HOOK_STATE_RETENTION_MS) {
					unlinkSync(path);
				}
			} catch {
				// Another session removed it.
			}
		}
	} catch {
		// No state directory yet.
	}
}

/**
 * Lets keys be reported again after `delayMs` (not at once, so a failing
 * re-offer cannot loop): they stay in the reported set with a time that
 * pruneReported drops `delayMs` from `now`.
 */
export function deferReported(
	state: HookState,
	keys: readonly string[],
	now: number,
	delayMs: number,
): HookState {
	const reported: Record<string, number> = { ...state.reported };
	const at = now - REPORTED_RETENTION_MS + delayMs;
	for (const k of keys) reported[k] = at;
	return { reported };
}

/** Removes keys from the reported set (they are reported again). */
export function forgetReported(
	state: HookState,
	keys: readonly string[],
): HookState {
	const reported: Record<string, number> = { ...state.reported };
	for (const k of keys) delete reported[k];
	return { reported };
}

// Connection marker: the session's MCP server records whether it is
// connected to the server, so its hooks (separate processes) do not send
// the agent to tools that need the server while it is offline. A missing,
// damaged or old marker counts as connected: the marker can only hold
// items back while it is fresh.

/** A marker older than this is ignored (the session refreshes it). */
export const CONNECTION_MARKER_MAX_AGE_MS = 10 * 60 * 1000;

function markerPath(dir: string, instanceId: string): string | undefined {
	if (!INSTANCE_ID_PATTERN.test(instanceId)) return undefined;
	return join(dir, `${instanceId}.conn.json`);
}

/** Records the session's connection state. Throws on I/O errors. */
export function writeConnectionMarker(
	dir: string,
	instanceId: string,
	connected: boolean,
	now: number = Date.now(),
): void {
	const path = markerPath(dir, instanceId);
	if (!path) return;
	writeAtomic(dir, path, JSON.stringify({ connected, at: now }));
}

/** False only when a fresh marker says the session is offline. */
export function sessionConnected(
	dir: string,
	instanceId: string,
	now: number = Date.now(),
): boolean {
	const path = markerPath(dir, instanceId);
	if (!path) return true;
	try {
		const value = JSON.parse(readFileSync(path, "utf8")) as {
			connected?: unknown;
			at?: unknown;
		};
		if (typeof value.at !== "number" || !Number.isFinite(value.at)) return true;
		if (now - value.at > CONNECTION_MARKER_MAX_AGE_MS) return true;
		return value.connected !== false;
	} catch {
		return true;
	}
}

// State lock: the hooks, the watcher, live mode (channels) and open_task of
// one session can run at the same moment (a Stop starts the stop hook and a
// watcher together). Every read-modify-write of an instance's reported set
// runs under this lock, so an item is claimed by exactly one of them.

/** A lock older than this is a crash leftover and is taken over. */
export const STATE_LOCK_STALE_MS = 10_000;
/** How long a caller waits for the lock before it goes on without it. */
export const STATE_LOCK_WAIT_MS = 2_000;

const sleepCell = new Int32Array(new SharedArrayBuffer(4));
function sleepSync(ms: number): void {
	Atomics.wait(sleepCell, 0, 0, ms);
}

function lockFile(dir: string, stateId: string): string | undefined {
	if (!INSTANCE_ID_PATTERN.test(stateId)) return undefined;
	return join(dir, `${stateId}.lock`);
}

/**
 * Runs `fn` holding the state lock of `stateId`. Best effort: when the lock
 * cannot be had within STATE_LOCK_WAIT_MS (or the directory is unusable),
 * `fn` runs anyway; a hook must never hang.
 */
export function withStateLock<T>(
	dir: string,
	stateId: string,
	fn: () => T,
	now: () => number = Date.now,
): T {
	const path = lockFile(dir, stateId);
	if (!path) return fn();
	let held = false;
	try {
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		const until = now() + STATE_LOCK_WAIT_MS;
		while (!held) {
			try {
				writeFileSync(path, String(process.pid), { mode: 0o600, flag: "wx" });
				held = true;
			} catch (error) {
				if ((error as { code?: string }).code !== "EEXIST") break;
				try {
					if (Date.now() - statSync(path).mtimeMs > STATE_LOCK_STALE_MS) {
						unlinkSync(path);
						continue;
					}
				} catch {
					continue;
				}
				if (now() >= until) break;
				sleepSync(15);
			}
		}
	} catch {
		// unusable directory: go on unlocked
	}
	try {
		return fn();
	} finally {
		if (held) {
			try {
				unlinkSync(path);
			} catch {
				// already gone
			}
		}
	}
}

/**
 * Atomically picks the keys of `candidates` that are not reported yet,
 * marks them reported at `now` and returns them. What another process
 * claimed first is never returned twice.
 */
export function claimKeys(
	dir: string,
	instanceId: string,
	candidates: readonly string[],
	now: number,
): string[] {
	if (candidates.length === 0) return [];
	return withStateLock(dir, instanceId, () => {
		const state = readHookState(dir, instanceId, now);
		const fresh = candidates.filter((k) => !Object.hasOwn(state.reported, k));
		if (fresh.length > 0) {
			writeHookState(dir, instanceId, markReported(state, fresh, now), now);
		}
		return fresh;
	});
}

/** deferReported under the state lock. */
export function deferKeys(
	dir: string,
	instanceId: string,
	keys: readonly string[],
	now: number,
	delayMs: number,
): void {
	if (keys.length === 0) return;
	withStateLock(dir, instanceId, () => {
		writeHookState(
			dir,
			instanceId,
			deferReported(readHookState(dir, instanceId, now), keys, now, delayMs),
			now,
		);
	});
}

/** forgetReported under the state lock: the keys are new again at once. */
export function forgetKeys(
	dir: string,
	instanceId: string,
	keys: readonly string[],
	now: number,
): void {
	if (keys.length === 0) return;
	withStateLock(dir, instanceId, () => {
		writeHookState(
			dir,
			instanceId,
			forgetReported(readHookState(dir, instanceId, now), keys),
			now,
		);
	});
}
