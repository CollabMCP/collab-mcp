// The Claude Code harness profile for the shared connector code.

import {
	type HarnessProfile,
	type MappedError,
	mapError as mapCoreError,
	type StatusSession,
} from "@collab-mcp/connector-core";
import { statuslineLine } from "./hooks/launcher.ts";
import { DEFAULT_PROBE, trackProcess } from "./hooks/watch.ts";
import {
	usableSessionId,
	watcherStatus,
	watcherStatusText,
} from "./hooks/watch-status.ts";
import { HARNESS_NAME, readClaudeCodeEnv } from "./runtime/env.ts";

/** The idle watcher of the session, one line for `account status`. */
export function watcherLine(session: StatusSession | undefined): string {
	if (!session || !usableSessionId(session.sessionId)) {
		return "Idle watcher: unknown (no Claude Code session id)";
	}
	const st = watcherStatus(session.stateDir, session.sessionId, (pid) =>
		trackProcess(pid, DEFAULT_PROBE)(),
	);
	return `Idle watcher: ${watcherStatusText(st, session.now, session.registeredAt ?? 0)}`;
}

export const claudeCodeProfile: HarnessProfile = {
	id: HARNESS_NAME,
	texts: {
		name: "Claude Code",
		headlessReason: "headless run: claude -p / SDK, or COLLAB_INTERACTIVE=0",
		fastAcceptAdvice:
			"If an Elicitation hook answers collab dialogs, the user should remove it.",
	},
	readEnv: readClaudeCodeEnv,
	// Claude Code spawns one MCP server per session: its parent is the
	// session's `claude` process, which hooks find by pid ancestry.
	harnessPid: () => process.ppid,
	accountStatusLines: (env, platform, session) => [
		statuslineLine(env.pluginData, platform),
		watcherLine(session),
	],
};

/** The core's error mapping with Claude Code named in its texts. */
export function mapError(error: unknown): MappedError {
	return mapCoreError(error, claudeCodeProfile.texts.name);
}
