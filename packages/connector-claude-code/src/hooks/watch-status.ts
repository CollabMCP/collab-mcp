// What the watcher (`collab-claude watch`) leaves behind so its state can be
// diagnosed: the pid lock of a running watcher (`watch-<session id>.pid`)
// and a record of how the last one ended (`watch-<session id>.exit.json`),
// both in the hook state folder, plus one line in hook-errors.log for every
// exit other than a wake or the end of its budget. Records and log lines
// carry the reason, a session id prefix, how long it ran and (for a refused
// Claude Code version) that version: never content, names or paths.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	watchLogDetail as coreWatchLogDetail,
	writeAtomic,
} from "@collab-mcp/connector-core";

export {
	parseWatchLog,
	sessionPrefix,
	type WatchLogEntry,
} from "@collab-mcp/connector-core";

/** `COLLAB_WATCH_DEBUG=1`: also log watcher starts and normal ends. */
export const WATCH_DEBUG_ENV = "COLLAB_WATCH_DEBUG";

/** Why a watcher ended. */
export const WATCH_EXIT_REASONS = [
	/** New items: Claude Code wakes the session (normal). */
	"wake",
	/** The watcher's time ran out; the next Stop starts a new one (normal). */
	"budget",
	/** Another live watcher already serves this session (normal at each Stop). */
	"already_watching",
	/** No usable session id in the hook payload. */
	"no_session",
	/** No device store on this machine yet. */
	"no_store",
	/** The Claude Code process that ran the hook is gone. */
	"harness_gone",
	/** The Claude Code process could not be identified (orphaned watcher). */
	"harness_unknown",
	/** A newer watcher of the same session took over the lock. */
	"replaced",
	/** The Claude Code version is older than the first verified one. */
	"old_claude_code",
	/** COLLAB_WATCH=0. */
	"disabled",
	/** Claude Code (or the user) stopped the hook. */
	"aborted",
	/** An unexpected error (its code is logged). */
	"error",
] as const;
export type WatchExitReason = (typeof WATCH_EXIT_REASONS)[number];

/** Normal ends: not logged unless COLLAB_WATCH_DEBUG=1. */
export const NORMAL_WATCH_EXITS: ReadonlySet<WatchExitReason> = new Set([
	"wake",
	"budget",
	"already_watching",
]);

/**
 * Ends that are normal when the session itself ended (Claude Code exits, or
 * stops its hooks on exit). Logged, but only a problem while the session's
 * Claude Code still runs.
 */
export const SESSION_END_EXITS: ReadonlySet<WatchExitReason> = new Set([
	"harness_gone",
	"aborted",
]);

/** Standing reasons that repeat at every Stop: logged once until they change. */
export const REPEATING_EXITS: ReadonlySet<WatchExitReason> = new Set([
	"disabled",
	"old_claude_code",
	"no_store",
	"no_session",
]);

export interface WatchExitRecord {
	reason: WatchExitReason;
	/** When it ended (ms). */
	at: number;
	/** How long it ran (ms). */
	ranMs: number;
	/** Claude Code version from AI_AGENT ("2.1.326"), when known. */
	claudeCode?: string;
	/** Error code for `error`. */
	code?: string;
}

const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,100}$/;
const CODE_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;
const VERSION_PATTERN = /^[0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,6}$/;

/** True for a session id the watcher files may be named after. */
export function usableSessionId(id: string | undefined): id is string {
	return id !== undefined && SESSION_ID_PATTERN.test(id);
}

/** The detail of a watcher's hook log line (no content, ids shortened). */
export function watchLogDetail(
	sessionId: string | undefined,
	ranMs: number,
	claudeCode?: string,
): string {
	return coreWatchLogDetail(
		sessionId,
		ranMs,
		claudeCode ? { claude_code: claudeCode } : {},
	);
}

export function watchLockPath(stateDir: string, sessionId: string): string {
	return join(stateDir, `watch-${sessionId}.pid`);
}

export function watchExitPath(stateDir: string, sessionId: string): string {
	return join(stateDir, `watch-${sessionId}.exit.json`);
}

/** Writes the exit record (best effort, never throws). */
export function recordWatchExit(
	stateDir: string,
	sessionId: string,
	record: WatchExitRecord,
): void {
	if (!usableSessionId(sessionId)) return;
	try {
		writeAtomic(
			stateDir,
			watchExitPath(stateDir, sessionId),
			JSON.stringify(record),
		);
	} catch {
		// diagnostics only
	}
}

/** The last exit record of the session's watcher, validated; undefined if none. */
export function readWatchExit(
	stateDir: string,
	sessionId: string,
): WatchExitRecord | undefined {
	if (!usableSessionId(sessionId)) return undefined;
	try {
		const v = JSON.parse(
			readFileSync(watchExitPath(stateDir, sessionId), "utf8"),
		) as Record<string, unknown>;
		const reason = v.reason;
		if (
			typeof reason !== "string" ||
			!(WATCH_EXIT_REASONS as readonly string[]).includes(reason)
		) {
			return undefined;
		}
		const at = v.at;
		const ranMs = v.ranMs;
		if (typeof at !== "number" || !Number.isFinite(at)) return undefined;
		if (typeof ranMs !== "number" || !Number.isFinite(ranMs) || ranMs < 0) {
			return undefined;
		}
		const out: WatchExitRecord = {
			reason: reason as WatchExitReason,
			at,
			ranMs,
		};
		if (typeof v.claudeCode === "string" && VERSION_PATTERN.test(v.claudeCode))
			out.claudeCode = v.claudeCode;
		if (typeof v.code === "string" && CODE_PATTERN.test(v.code))
			out.code = v.code;
		return out;
	} catch {
		return undefined;
	}
}

/** The pid in the session's watcher lock, if any. */
export function readWatchLock(
	stateDir: string,
	sessionId: string,
): number | undefined {
	if (!usableSessionId(sessionId)) return undefined;
	try {
		const text = readFileSync(watchLockPath(stateDir, sessionId), "utf8");
		if (!/^[0-9]{1,10}$/.test(text.trim())) return undefined;
		const pid = Number(text.trim());
		return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
	} catch {
		return undefined;
	}
}

export interface WatcherStatus {
	/** A live process holds the session's watcher lock. */
	running: boolean;
	pid?: number;
	/** How the last watcher ended, when one ended and none runs now. */
	lastExit?: WatchExitRecord;
}

/** Whether the session has a live watcher, else how the last one ended. */
export function watcherStatus(
	stateDir: string,
	sessionId: string,
	alive: (pid: number) => boolean,
): WatcherStatus {
	const pid = readWatchLock(stateDir, sessionId);
	if (pid !== undefined && alive(pid)) return { running: true, pid };
	const lastExit = readWatchExit(stateDir, sessionId);
	return lastExit ? { running: false, lastExit } : { running: false };
}

function ago(ms: number): string {
	const s = Math.max(0, Math.round(ms / 1000));
	if (s < 120) return `${s} s`;
	const m = Math.round(s / 60);
	if (m < 120) return `${m} min`;
	const h = Math.round(m / 60);
	return h < 48 ? `${h} h` : `${Math.round(h / 24)} d`;
}

/** What a reason means, in a few words for the user. */
export function exitReasonText(record: WatchExitRecord): string {
	switch (record.reason) {
		case "wake":
			return "woke the session for new items";
		case "budget":
			return "its daily time ran out";
		case "already_watching":
			return "another watcher served the session";
		case "no_session":
			return "the hook gave no session id";
		case "no_store":
			return "no collab device store yet";
		case "harness_gone":
			return "Claude Code was gone";
		case "harness_unknown":
			return "the Claude Code process could not be found";
		case "replaced":
			return "a newer watcher took over";
		case "old_claude_code":
			return `Claude Code ${record.claudeCode ?? "of this session"} is older than the first supported version; restart the session after updating Claude Code`;
		case "disabled":
			return "turned off with COLLAB_WATCH=0";
		case "aborted":
			return "stopped by Claude Code";
		case "error":
			return `error ${record.code ?? "unknown"}`;
	}
}

/** One line for status output, e.g. "active (pid 123)". */
export function watcherStatusText(
	status: WatcherStatus,
	now: number,
	/** Records older than this (an earlier process of the session) are ignored. */
	since = 0,
): string {
	if (status.running) return `active (pid ${status.pid})`;
	const last =
		status.lastExit && status.lastExit.at >= since
			? status.lastExit
			: undefined;
	if (!last)
		return "not running (none ended since this session started; one starts at the next turn end)";
	const when = `${ago(now - last.at)} ago, after ${ago(last.ranMs)}`;
	if (NORMAL_WATCH_EXITS.has(last.reason)) {
		return `not running; the last one ended normally (${last.reason}, ${when}); the next turn end starts one`;
	}
	return `not running; the last one ended abnormally: ${last.reason} (${exitReasonText(last)}; ${when})`;
}
