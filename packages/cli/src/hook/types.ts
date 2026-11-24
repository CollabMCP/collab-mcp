// Harness-neutral hook model. `collab hook <event>` reads the harness payload
// from stdin, lets an adapter normalize it, runs the (harness-neutral) event
// handler and lets the same adapter format the result for its harness.
//
// The CLI ships only the neutral adapter. Harness-specific shapes (for Claude
// Code: `hookSpecificOutput.additionalContext`, `decision: "block"`) live in
// the connector package, which registers its adapter on a HookRegistry.

/** Events the CLI knows. Unknown events are ignored (exit 0, logged). */
export const HOOK_EVENTS = [
	"session-start",
	"user-prompt-submit",
	"stop",
] as const;
export type HookEventName = (typeof HOOK_EVENTS)[number];

export function isHookEvent(value: string): value is HookEventName {
	return (HOOK_EVENTS as readonly string[]).includes(value);
}

/** What a handler sees. Everything except `event` is supplied by the adapter. */
export interface HookInput {
	event: HookEventName;
	/** The parsed stdin JSON object (`{}` when stdin was empty or a TTY). Untrusted. */
	payload: Readonly<Record<string, unknown>>;
	/** Harness session mapped to an instance id, when the adapter knows it. */
	instanceId?: string;
	/**
	 * Opaque session key of the harness (single line, at most 256 bytes),
	 * when the payload carries one. Handlers resolve the instance with the
	 * dispatcher's `findInstanceByHarnessSession` when `instanceId` is unset.
	 */
	harnessSessionId?: string;
	/** Workspace folder of the session, when the adapter knows it. */
	workspace?: string;
	/** Whether a user can be asked in this session, when the adapter knows it. */
	interactive?: boolean;
	/**
	 * Only meaningful for `stop` (always false for other events): this stop
	 * follows a continuation that a stop hook already requested (Claude Code:
	 * `stop_hook_active`). A `stop` handler must then return no
	 * `continueReason`, unless new items arrived since that continuation.
	 */
	alreadyContinued: boolean;
}

/** Neutral fields an adapter derives from the raw payload. */
export type NormalizedHookFields = Partial<
	Omit<HookInput, "event" | "payload">
>;

/** Harness limits an adapter declares; handlers size their output with them. */
export interface HookLimits {
	/**
	 * Most characters (UTF-16 code units, as JS `length` counts) the harness
	 * accepts for `context` and `continueReason`. The CLI never cuts text:
	 * a longer value is dropped (and logged), so handlers must stay within
	 * it, framing untrusted text with `frameUntrusted(text, budget)`.
	 */
	maxContextChars?: number;
}

/**
 * Harness-neutral answer of a handler. An empty object means "nothing to
 * say": adapters then print nothing.
 */
export interface HookResult {
	/**
	 * Short summary for the agent (e.g. "2 new messages from bob"). Already
	 * framed by the client core (see `frameUntrusted`) and within
	 * `limits.maxContextChars`; adapters place it where their harness injects
	 * context and do not cut it.
	 */
	context?: string;
	/**
	 * Only for `stop`: something arrived during the turn and the agent should
	 * be told once before it stops. The text is the reason shown to the agent.
	 */
	continueReason?: string;
	/**
	 * One short line for the user (not the agent), where the harness can show
	 * hook output to the user directly; other adapters ignore it. Our own
	 * text only, never contact content.
	 */
	userNotice?: string;
}

export interface HookHandlerContext {
	readonly env: Readonly<Record<string, string | undefined>>;
	readonly platform: string;
	/** Aborted when the hook's time budget runs out. */
	readonly signal: AbortSignal;
	/** Limits of the selected adapter's harness (empty when it has none). */
	readonly limits: Readonly<HookLimits>;
}

export type HookHandler = (
	input: HookInput,
	context: HookHandlerContext,
) => Promise<HookResult> | HookResult;

/**
 * Translates between one harness and the neutral model. Selected with
 * `collab hook <event> --adapter <name>` or COLLAB_HOOK_ADAPTER.
 */
export interface HookAdapter {
	readonly name: string;
	/** Harness limits passed to handlers (e.g. Claude Code: 10,000 characters). */
	readonly limits?: Readonly<HookLimits>;
	/**
	 * Maps the raw payload to neutral fields (instance id, workspace,
	 * alreadyContinued, ...). Default: no fields are set. Must not throw for
	 * unexpected payloads; a throw is logged by name only.
	 */
	normalize?(
		event: HookEventName,
		payload: Readonly<Record<string, unknown>>,
	): NormalizedHookFields;
	/**
	 * Text to print on stdout for the harness, or undefined to print nothing.
	 * Must not throw for an empty result. Errors thrown by adapters and
	 * handlers are logged by name and code only, never by message.
	 */
	format(
		event: HookEventName,
		result: HookResult,
		input: HookInput,
	): string | undefined;
}
