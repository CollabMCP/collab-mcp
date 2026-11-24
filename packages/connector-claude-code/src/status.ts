// `collab-claude status`: the CLI's status plus, when it runs inside a
// Claude Code session (a `!` command or the Bash tool, which get
// CLAUDE_CODE_SESSION_ID), that session's idle watcher: active, or how the
// last one ended. `collab-claude doctor` checks every session.

import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Command, Output } from "@collab-mcp/cli";
import { DB_FILE_NAME, resolveDataDir } from "@collab-mcp/client-core";
import { hookStateDir } from "@collab-mcp/connector-core";
import { DEFAULT_PROBE, trackProcess } from "./hooks/watch.ts";
import {
	sessionPrefix,
	usableSessionId,
	type WatcherStatus,
	watcherStatus,
	watcherStatusText,
} from "./hooks/watch-status.ts";
import { ENV, HARNESS_NAME } from "./runtime/env.ts";

export interface SessionWatcher {
	/** First 8 characters of the session id. */
	session: string;
	watcher: WatcherStatus;
	text: string;
}

/** The watcher of the Claude Code session this process runs in, if any. */
export function currentSessionWatcher(
	env: Readonly<Record<string, string | undefined>>,
	platform: string,
	now: number = Date.now(),
): SessionWatcher | undefined {
	const sid = env[ENV.sessionId];
	if (!usableSessionId(sid)) return undefined;
	let stateDir: string;
	try {
		const dataDir = resolveDataDir({ env: { ...env }, platform });
		if (!existsSync(join(dataDir, DB_FILE_NAME))) return undefined;
		stateDir = hookStateDir(dataDir, HARNESS_NAME);
	} catch {
		return undefined;
	}
	const watcher = watcherStatus(stateDir, sid, (pid) =>
		trackProcess(pid, DEFAULT_PROBE)(),
	);
	return {
		session: sessionPrefix(sid),
		watcher,
		text: watcherStatusText(watcher, now),
	};
}

function lines(text: string | readonly string[]): string[] {
	return typeof text === "string" ? [text] : [...text];
}

/** Wraps the CLI's `status` command with the session's watcher. */
export function withSessionWatcher(base: Command): Command {
	return {
		...base,
		description: `${base.description ?? base.summary}\nInside a Claude Code session it also shows that session's idle watcher.`,
		run(ctx, input) {
			const extra = currentSessionWatcher(ctx.env, ctx.platform);
			if (!extra || !base.run) return base.run?.(ctx, input);
			const out: Output = {
				...ctx.out,
				result(data, text) {
					const merged =
						data !== null && typeof data === "object" && !Array.isArray(data)
							? { ...data, claudeCodeSession: extra }
							: data;
					ctx.out.result(merged, () => [
						...lines(text()),
						`Idle watcher (Claude Code session ${extra.session}): ${extra.text}`,
					]);
				},
			};
			return base.run({ ...ctx, out }, input);
		},
	};
}
