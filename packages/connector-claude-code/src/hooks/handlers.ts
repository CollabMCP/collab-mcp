// Hook handlers for Claude Code sessions: the shared handlers
// (@collab-mcp/connector-core) for the `claude-code` harness, plus keeping
// the status line launcher on the current plugin version at session start.

import type { HookHandlerContext } from "@collab-mcp/cli";
import {
	type HookHandlerOptions as CoreHookHandlerOptions,
	createHookHandlers,
	type HookHandlers,
} from "@collab-mcp/connector-core";
import { HARNESS_NAME } from "../runtime/env.ts";
import { refreshStatuslineLauncher } from "./launcher.ts";
import {
	claudeCodeVersionText,
	MIN_CLAUDE_CODE_VERSION,
	watchBlockedReason,
} from "./watch.ts";

export type HookHandlerOptions = Omit<
	CoreHookHandlerOptions,
	"harnessId" | "onSessionStart"
>;

export type ClaudeCodeHookHandlers = HookHandlers;

/** How a Claude Code user resumes collab (pause notice). */
export const CLAUDE_RESUME_HINT =
	"type /collab:resume (or /collab:resume global for the whole device)";

/**
 * Once per session: the watcher refuses this Claude Code version (it exits
 * with `old_claude_code`), so idle sessions are not woken. The user is told
 * at the next prompt instead of it failing silently.
 */
export function oldClaudeCodeNotice(
	ctx: Pick<HookHandlerContext, "env">,
): { key: string; text: string } | undefined {
	if (watchBlockedReason(ctx.env) !== "old_claude_code") return undefined;
	const running = claudeCodeVersionText(ctx.env);
	const needed = MIN_CLAUDE_CODE_VERSION.join(".");
	return {
		key: "old_claude_code",
		text: `collab: this session runs Claude Code ${running ?? "of an older version"} and collab wake-ups of idle sessions need ${needed} or newer; new items show at your next prompt until you restart Claude Code (after updating it).`,
	};
}

export function createClaudeCodeHookHandlers(
	options: HookHandlerOptions = {},
): ClaudeCodeHookHandlers {
	return createHookHandlers({
		...options,
		harnessId: HARNESS_NAME,
		onSessionStartLogCode: "launcher_failed",
		resumeHint: options.resumeHint ?? CLAUDE_RESUME_HINT,
		promptNotice: options.promptNotice ?? oldClaudeCodeNotice,
		// Keep the status line's stable launcher on this plugin version.
		onSessionStart: (ctx) => {
			refreshStatuslineLauncher(ctx.env, ctx.platform);
		},
	});
}
