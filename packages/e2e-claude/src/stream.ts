// Facts from Claude Code's stream-json output (`claude -p --output-format
// stream-json --verbose --include-hook-events`): tool calls and results, hook
// events, permission denials, the final text and the cost. Pure functions,
// tolerant of fields a Claude Code version does not send.

export type StreamEvent = Record<string, unknown> & { type?: unknown };

export interface ToolCall {
	id: string;
	name: string;
	input: Record<string, unknown>;
}

export interface ToolResult {
	toolUseId: string;
	text: string;
	isError: boolean;
}

export interface HookEvent {
	/** hook_started, hook_progress, hook_response. */
	subtype: string;
	/** SessionStart, UserPromptSubmit, Stop, ... when given. */
	hookEvent: string;
	/** Everything the event carries, as JSON text (for searching). */
	text: string;
}

export function parseLines(raw: string): StreamEvent[] {
	const out: StreamEvent[] = [];
	for (const line of raw.split("\n")) {
		const t = line.trim();
		if (!t.startsWith("{")) continue;
		try {
			const v = JSON.parse(t) as unknown;
			if (v && typeof v === "object" && !Array.isArray(v)) {
				out.push(v as StreamEvent);
			}
		} catch {
			// not an event line
		}
	}
	return out;
}

function contentBlocks(e: StreamEvent): Record<string, unknown>[] {
	const message = e.message as { content?: unknown } | undefined;
	const content = message?.content;
	return Array.isArray(content)
		? content.filter(
				(b): b is Record<string, unknown> => !!b && typeof b === "object",
			)
		: [];
}

export function toolCalls(events: readonly StreamEvent[]): ToolCall[] {
	const out: ToolCall[] = [];
	for (const e of events) {
		if (e.type !== "assistant") continue;
		for (const b of contentBlocks(e)) {
			if (b.type !== "tool_use") continue;
			out.push({
				id: String(b.id ?? ""),
				name: String(b.name ?? ""),
				input:
					b.input && typeof b.input === "object"
						? (b.input as Record<string, unknown>)
						: {},
			});
		}
	}
	return out;
}

function blockText(content: unknown): string {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.map((c) =>
				c &&
				typeof c === "object" &&
				typeof (c as { text?: unknown }).text === "string"
					? (c as { text: string }).text
					: "",
			)
			.join("\n");
	}
	return "";
}

export function toolResults(events: readonly StreamEvent[]): ToolResult[] {
	const out: ToolResult[] = [];
	for (const e of events) {
		if (e.type !== "user") continue;
		for (const b of contentBlocks(e)) {
			if (b.type !== "tool_result") continue;
			out.push({
				toolUseId: String(b.tool_use_id ?? ""),
				text: blockText(b.content),
				isError: b.is_error === true,
			});
		}
	}
	return out;
}

export function hookEvents(events: readonly StreamEvent[]): HookEvent[] {
	const out: HookEvent[] = [];
	for (const e of events) {
		const subtype = typeof e.subtype === "string" ? e.subtype : "";
		if (e.type !== "system" || !subtype.startsWith("hook_")) continue;
		const hookEvent =
			typeof e.hook_event === "string"
				? e.hook_event
				: typeof e.hook_event_name === "string"
					? e.hook_event_name
					: "";
		out.push({ subtype, hookEvent, text: JSON.stringify(e) });
	}
	return out;
}

/** Assistant text blocks, in order (what the user reads). */
export function assistantTexts(events: readonly StreamEvent[]): string[] {
	const out: string[] = [];
	for (const e of events) {
		if (e.type !== "assistant") continue;
		for (const b of contentBlocks(e)) {
			if (b.type === "text" && typeof b.text === "string") out.push(b.text);
		}
	}
	return out;
}

export interface TurnResult {
	isError: boolean;
	resultText: string;
	costUsd: number;
	permissionDenials: unknown[];
}

export function resultOf(e: StreamEvent): TurnResult | undefined {
	if (e.type !== "result") return undefined;
	return {
		isError: e.is_error === true,
		resultText: typeof e.result === "string" ? e.result : "",
		costUsd: typeof e.total_cost_usd === "number" ? e.total_cost_usd : 0,
		permissionDenials: Array.isArray(e.permission_denials)
			? e.permission_denials
			: [],
	};
}

/** The collab action of a tool call (`action` input), if any. */
export function actionOf(call: ToolCall): string {
	return typeof call.input.action === "string" ? call.input.action : "";
}

export const COLLAB_TOOL_PREFIX = "mcp__plugin_collab_collab__";

export function collabCalls(
	calls: readonly ToolCall[],
	tool?: string,
): ToolCall[] {
	return calls.filter(
		(c) =>
			c.name.startsWith(COLLAB_TOOL_PREFIX) &&
			(tool === undefined || c.name === `${COLLAB_TOOL_PREFIX}${tool}`),
	);
}

/**
 * additionalContext printed by command hooks of `hookEvent` (from the
 * hook_response events' stdout), in order. Empty outputs are left out.
 */
export function hookContexts(
	events: readonly StreamEvent[],
	hookEvent: string,
): string[] {
	const out: string[] = [];
	for (const e of events) {
		if (e.type !== "system" || e.subtype !== "hook_response") continue;
		if (e.hook_event !== hookEvent) continue;
		const stdout = typeof e.stdout === "string" ? e.stdout.trim() : "";
		if (!stdout.startsWith("{")) continue;
		try {
			const parsed = JSON.parse(stdout) as {
				hookSpecificOutput?: { additionalContext?: unknown };
			};
			const ctx = parsed.hookSpecificOutput?.additionalContext;
			if (typeof ctx === "string" && ctx.length > 0) out.push(ctx);
		} catch {
			// not JSON output
		}
	}
	return out;
}

/** Words about collab itself that a relay must not contain (QUIET_RULE). */
export const COLLAB_TALK =
	/\bcollab\b|\binbox\b|open_task|task_update|send_message|\btool\b|\bnotice\b|\bhook\b/i;
