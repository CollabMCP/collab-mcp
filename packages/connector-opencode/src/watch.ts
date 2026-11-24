// `collab-opencode watch`: the idle watcher of one OpenCode server, started
// by the collab plugin as a long-lived child. The plugin writes the state of
// the root session it last saw as JSON lines on stdin:
//   {"session_id": "ses_...", "busy": true|false, "cwd": "/project"}
// While that session is idle, the watcher claims new items of this OpenCode
// server's collab instance (found like the hooks find it: session id, then
// pid ancestry with the folder, then workspace) and prints one line per
// batch, after which it counts the session as busy until the next state:
//   {"session_id": "ses_...", "text": "collab: new for this session: ...", "keys": [...]}
// The plugin wakes the session with it (a synthetic message); when that
// fails it writes {"release": [...keys]} back and the items are new again. The text is
// our own: counts, instructions and item ids, no contact-chosen text.
// It ends when stdin closes or after its budget; errors are logged by code.

import { createInterface } from "node:readline";
import { type Command, describeError, type InputStream } from "@collab-mcp/cli";
import { readReportStyle } from "@collab-mcp/client-core";
import {
	claimNewItems,
	cleanEnvValue,
	countItems,
	countsText,
	type DeviceView,
	forgetKeys,
	itemKey,
	logWatcher,
	nextStepsText,
	openDeviceView,
	renderSummary,
	resolveHookInstance,
	watchLogDetail,
} from "@collab-mcp/connector-core";
import { OPENCODE_MAX_CONTEXT_CHARS } from "./adapter.ts";
import { HARNESS_ID, RESOLVE } from "./profile.ts";

export const WATCH_POLL_MS = 2_000;
/** A watcher ends after this long; the plugin starts a new one. */
export const WATCH_BUDGET_MS = 24 * 60 * 60 * 1000;

export interface WatchState {
	sessionId: string | undefined;
	busy: boolean;
	/** When the session became busy (a turn that never ends counts as idle later). */
	busySince: number;
	cwd: string | undefined;
}

/** A turn without an idle for this long no longer blocks wakes (interrupted turns). */
export const BUSY_MAX_MS = 30 * 60_000;

/** One line from the plugin: the session state, or keys to release. */
export type WatchLine =
	| { type: "state"; sessionId: string; busy: boolean; cwd: string | undefined }
	| { type: "release"; keys: string[] };

/** Parses one line from the plugin (untrusted shape). */
export function parseWatchLine(line: string): WatchLine | undefined {
	try {
		const v = JSON.parse(line) as Record<string, unknown>;
		if (Array.isArray(v.release)) {
			const keys = v.release.filter(
				(k): k is string => typeof k === "string" && k.length < 300,
			);
			return { type: "release", keys: keys.slice(0, 1000) };
		}
		const sid = cleanEnvValue(
			typeof v.session_id === "string" ? v.session_id : undefined,
			256,
		);
		if (!sid) return undefined;
		const cwd = cleanEnvValue(typeof v.cwd === "string" ? v.cwd : undefined);
		return { type: "state", sessionId: sid, busy: v.busy === true, cwd };
	} catch {
		return undefined;
	}
}

/** One pass: the wake text and claimed keys for the idle session, if any. */
export function wake(
	view: DeviceView,
	state: WatchState,
	now: number,
): { text: string; keys: string[]; instanceId: string } | undefined {
	if (!state.sessionId) return undefined;
	if (state.busy && now - state.busySince < BUSY_MAX_MS) return undefined;
	const found = resolveHookInstance(
		view,
		{ harnessSessionId: state.sessionId, workspace: state.cwd },
		RESOLVE,
	);
	if (!found) return undefined;
	const items = claimNewItems(view, found.instanceId, { now, wake: true });
	if (items.length === 0) return undefined;
	const text = renderSummary({
		head: `collab: new for this session: ${countsText(countItems(items))}.`,
		tail: nextStepsText(items, { style: readReportStyle(view.store.db) }),
		items: [],
		contacts: undefined,
		budget: OPENCODE_MAX_CONTEXT_CHARS,
	});
	const keys = items.map(itemKey);
	if (!text) {
		forgetKeys(view.stateDir, found.instanceId, keys, now);
		return undefined;
	}
	return { text, keys, instanceId: found.instanceId };
}

export interface RunWatchOptions {
	env: Readonly<Record<string, string | undefined>>;
	platform: string;
	stdin: InputStream;
	write: (line: string) => void;
	signal?: AbortSignal;
	now?: () => number;
	pollMs?: number;
	budgetMs?: number;
	openView?: () => Promise<DeviceView | undefined>;
}

export async function runWatch(
	options: RunWatchOptions,
): Promise<WatchEndReason> {
	const now = options.now ?? Date.now;
	const state: WatchState = {
		sessionId: undefined,
		busy: true,
		busySince: now(),
		cwd: undefined,
	};
	let ended = false;
	let view: DeviceView | undefined;
	/** Instance of the last wake, for releases the plugin sends back. */
	let lastInstance: string | undefined;
	const rl = createInterface({ input: options.stdin });
	rl.on("line", (line) => {
		const next = parseWatchLine(line);
		if (next?.type === "state") {
			if (next.busy && !state.busy) state.busySince = now();
			state.sessionId = next.sessionId;
			state.busy = next.busy;
			state.cwd = next.cwd;
		} else if (next?.type === "release" && view && lastInstance) {
			// The plugin could not deliver the wake: report these again.
			try {
				forgetKeys(view.stateDir, lastInstance, next.keys, now());
			} catch {
				// at worst they wait for the 7-day reminder
			}
		}
	});
	rl.on("close", () => {
		ended = true;
	});
	const open =
		options.openView ??
		(() =>
			openDeviceView({
				harnessId: HARNESS_ID,
				env: options.env,
				platform: options.platform,
				now,
			}));
	const started = now();
	const deadline = started + (options.budgetMs ?? WATCH_BUDGET_MS);
	let reason: WatchEndReason = "error";
	let code: string | undefined;
	try {
		while (!ended && !options.signal?.aborted && now() < deadline) {
			// The store may not exist yet on a first run: try again later.
			if (!view) view = await open();
			if (view) {
				const w = wake(view, state, now());
				if (w && state.sessionId) {
					lastInstance = w.instanceId;
					state.busy = true;
					state.busySince = now();
					options.write(
						`${JSON.stringify({ session_id: state.sessionId, text: w.text, keys: w.keys })}\n`,
					);
				}
			}
			await new Promise((r) => setTimeout(r, options.pollMs ?? WATCH_POLL_MS));
		}
		reason = ended
			? "harness_gone"
			: options.signal?.aborted
				? "aborted"
				: "budget";
		return reason;
	} catch (error) {
		code = describeError(error).code;
		throw error;
	} finally {
		rl.close();
		view?.close();
		// Every end but the budget is logged (no content: reason, session id
		// prefix, run time); COLLAB_WATCH_DEBUG=1 logs the budget too.
		if (reason !== "budget" || options.env[WATCH_DEBUG_ENV] === "1") {
			logWatcher(
				reason === "error" && code ? `error_${code}` : reason,
				watchLogDetail(state.sessionId, now() - started),
				{ env: options.env, platform: options.platform },
			);
		}
	}
}

/** `COLLAB_WATCH_DEBUG=1`: also log the normal end (budget). */
export const WATCH_DEBUG_ENV = "COLLAB_WATCH_DEBUG";

/** Why the watcher ended: stdin closed (the plugin or OpenCode ended), ... */
export type WatchEndReason = "harness_gone" | "aborted" | "budget" | "error";

export const watchCommand: Command = {
	name: "watch",
	summary: "Report new collab items for an idle OpenCode session (plugin)",
	description: [
		"Started by the collab OpenCode plugin. Reads the session state as JSON",
		"lines on stdin and prints one JSON line per batch of new items while the",
		"session is idle. Ends when stdin closes.",
	].join("\n"),
	async run(ctx) {
		try {
			await runWatch({
				env: ctx.env,
				platform: ctx.platform,
				stdin: ctx.io.stdin,
				write: (line) => ctx.io.stdout.write(line),
				signal: ctx.signal,
			});
		} catch {
			// Logged by runWatch (code only).
		}
		return 0;
	},
};
