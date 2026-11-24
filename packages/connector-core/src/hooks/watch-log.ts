// Watcher lines in hook-errors.log, shared by the idle watchers of every
// harness: `<iso time> watch <reason> session=<id prefix> ran=<s>s [...]`.
// Only the reason, the first 8 characters of the session id, how long the
// watcher ran and short facts (a version, an error code): never content,
// names or paths.

import { appendHookLog } from "@collab-mcp/cli";

/** The first 8 characters of a session id: enough to tell sessions apart. */
export function sessionPrefix(id: string): string {
	return id.slice(0, 8);
}

/** The detail of a watcher's log line. */
export function watchLogDetail(
	sessionId: string | undefined,
	ranMs: number,
	extra: Readonly<Record<string, string>> = {},
): string {
	const parts = [
		`session=${sessionId ? sessionPrefix(sessionId) : "-"}`,
		`ran=${Math.max(0, Math.round(ranMs / 1000))}s`,
	];
	for (const [k, v] of Object.entries(extra)) parts.push(`${k}=${v}`);
	return parts.join(" ");
}

/** Appends one watcher line to hook-errors.log (best effort, never throws). */
export function logWatcher(
	reason: string,
	detail: string,
	options: {
		env: Readonly<Record<string, string | undefined>>;
		platform: string;
	},
): void {
	appendHookLog(
		{ event: "watch", code: reason, detail },
		{ env: options.env, platform: options.platform },
	);
}

export interface WatchLogEntry {
	/** ISO time of the line. */
	at: string;
	reason: string;
	detail: string;
}

/** The watcher lines of hook-errors.log text, oldest first; others skipped. */
export function parseWatchLog(text: string): WatchLogEntry[] {
	const out: WatchLogEntry[] = [];
	for (const line of text.split("\n")) {
		const m =
			/^(\d{4}-\d{2}-\d{2}T[0-9:.]+Z) watch ([A-Za-z0-9_.-]{1,64})(?: (.*))?$/.exec(
				line,
			);
		if (!m?.[1] || !m[2]) continue;
		out.push({ at: m[1], reason: m[2], detail: (m[3] ?? "").slice(0, 100) });
	}
	return out;
}
