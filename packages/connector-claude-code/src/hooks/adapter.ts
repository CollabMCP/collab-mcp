// The `claude-code` hook adapter: maps Claude Code hook payloads to the
// neutral hook model of @collab-mcp/cli and formats handler results as
// Claude Code hook output.
//
// Claude Code facts (hooks reference): every payload carries `session_id`
// and `cwd`; Stop carries `stop_hook_active` (true while Claude already
// continues because a stop hook continued the turn). All three events
// inject `hookSpecificOutput.additionalContext`. On Stop it continues the
// turn as non-error feedback ("Stop hook feedback" in the transcript, no hook
// error notice), with the same loop protections as `decision: "block"`
// (`stop_hook_active`, the 8-continuation cap). Injected strings are capped
// at 10,000 characters (longer output is moved to a file and only previewed).

import type {
	HookAdapter,
	HookEventName,
	NormalizedHookFields,
} from "@collab-mcp/cli";

export const CLAUDE_CODE_ADAPTER_NAME = "claude-code";
/** Claude Code caps additionalContext at 10,000 characters. */
export const CLAUDE_CODE_MAX_CONTEXT_CHARS = 10_000;

/** Claude Code `hookEventName` for each neutral event. */
export const CLAUDE_CODE_EVENT_NAMES: Readonly<Record<HookEventName, string>> =
	{
		"session-start": "SessionStart",
		"user-prompt-submit": "UserPromptSubmit",
		stop: "Stop",
	};

const MAX_SESSION_ID_BYTES = 256;
const MAX_PATH_LENGTH = 4096;

/** A single-line, bounded session id, or undefined. */
export function harnessSessionIdOf(value: unknown): string | undefined {
	if (typeof value !== "string" || value === "") return undefined;
	for (let i = 0; i < value.length; i++) {
		const c = value.charCodeAt(i);
		if (c < 0x20 || c === 0x7f) return undefined;
	}
	if (Buffer.byteLength(value, "utf8") > MAX_SESSION_ID_BYTES) return undefined;
	return value;
}

/** A POSIX or Windows absolute path (bounded, no NUL), or undefined. */
export function absolutePath(value: unknown): string | undefined {
	if (typeof value !== "string" || value === "") return undefined;
	if (value.length > MAX_PATH_LENGTH || value.includes("\u0000")) {
		return undefined;
	}
	// POSIX or Windows absolute path.
	if (value.startsWith("/") || /^[A-Za-z]:[\\/]/.test(value)) return value;
	return undefined;
}

export interface ClaudeCodeAdapterOptions {
	/**
	 * Resolves a Claude Code session id to the collab instance registered for
	 * it (the dispatcher's `findInstanceByHarnessSession`). Optional: hook
	 * processes open the store only inside the handler, which then resolves
	 * `harnessSessionId` itself. Must not throw; a throw leaves the instance
	 * unresolved.
	 */
	findInstance?: (harnessSessionId: string) => string | undefined;
}

export function createClaudeCodeAdapter(
	options: ClaudeCodeAdapterOptions = {},
): HookAdapter {
	return {
		name: CLAUDE_CODE_ADAPTER_NAME,
		limits: { maxContextChars: CLAUDE_CODE_MAX_CONTEXT_CHARS },
		normalize(event, payload) {
			const fields: NormalizedHookFields = {};
			const sessionId = harnessSessionIdOf(payload.session_id);
			if (sessionId !== undefined) {
				fields.harnessSessionId = sessionId;
				let instanceId: string | undefined;
				try {
					instanceId = options.findInstance?.(sessionId);
				} catch {
					instanceId = undefined;
				}
				if (instanceId) fields.instanceId = instanceId;
			}
			const cwd = absolutePath(payload.cwd);
			if (cwd !== undefined) fields.workspace = cwd;
			fields.alreadyContinued =
				event === "stop" && payload.stop_hook_active === true;
			return fields;
		},
		format(event, result) {
			const text = event === "stop" ? result.continueReason : result.context;
			// systemMessage: shown to the user by Claude Code, not to the model.
			const notice = result.userNotice;
			if (!text && !notice) return undefined;
			return `${JSON.stringify({
				...(notice ? { systemMessage: notice } : {}),
				...(text
					? {
							hookSpecificOutput: {
								hookEventName: CLAUDE_CODE_EVENT_NAMES[event],
								additionalContext: text,
							},
						}
					: {}),
			})}\n`;
		},
	};
}

/** The adapter without an in-process instance lookup (hook processes). */
export const claudeCodeAdapter: HookAdapter = createClaudeCodeAdapter();
