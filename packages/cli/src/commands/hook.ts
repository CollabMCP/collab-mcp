import type { CliContext, Command, FlagSpec, ParsedInput } from "../command.ts";
import { renderHelp } from "../help.ts";
import { appendHookLog, describeError } from "../hook/log.ts";
import { HOOK_ADAPTER_ENV, NEUTRAL_ADAPTER_NAME } from "../hook/registry.ts";
import {
	DEFAULT_HOOK_STDIN_LIMIT,
	DEFAULT_HOOK_STDIN_TIMEOUT_MS,
	readHookPayload,
} from "../hook/stdin.ts";
import {
	HOOK_EVENTS,
	type HookEventName,
	type HookInput,
	type HookResult,
} from "../hook/types.ts";

/**
 * Total time budget per event (reading stdin plus the handler). Prompt
 * submission and stop sit in the user's path, so they get little time; a
 * local summary takes tens of milliseconds.
 */
export const DEFAULT_HOOK_BUDGETS: Readonly<Record<HookEventName, number>> = {
	"session-start": 10_000,
	"user-prompt-submit": 3_000,
	stop: 3_000,
};

export interface HookCommandOptions {
	stdinLimit?: number;
	stdinTimeoutMs?: number;
	/** Total budget for every event (overrides DEFAULT_HOOK_BUDGETS). */
	budgetMs?: number;
}

/** A hook failure with a fixed message and a stable code. */
export class HookFailure extends Error {
	readonly code: string;

	constructor(code: string, message: string) {
		super(message);
		this.name = "HookFailure";
		this.code = code;
	}
}

const ADAPTER_FLAG: FlagSpec = {
	name: "adapter",
	type: "string",
	valueName: "name",
	description: `Harness adapter that maps the payload and formats the output (default: ${HOOK_ADAPTER_ENV}; without either, nothing is printed)`,
};

const EVENT_SUMMARIES: Record<HookEventName, string> = {
	"session-start": "Session started: summary of pending items",
	"user-prompt-submit": "User sent a prompt: what is new since the last prompt",
	stop: "Agent is stopping: tell it once about items that arrived during the turn",
};

function withBudget<T>(
	work: (signal: AbortSignal) => Promise<T>,
	ms: number,
): Promise<T> {
	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => {
			controller.abort();
			reject(new HookFailure("hook_timeout", "hook handler ran out of time"));
		}, ms);
	});
	return Promise.race([work(controller.signal), timeout]).finally(() =>
		clearTimeout(timer),
	);
}

function logHook(ctx: CliContext, event: string, code: string): void {
	appendHookLog({ event, code }, { env: ctx.env, platform: ctx.platform });
}

/** Drops text fields over the harness limit (never cuts framed text). */
function withinLimit(
	ctx: CliContext,
	event: HookEventName,
	result: HookResult,
	max: number | undefined,
): HookResult {
	if (max === undefined) return result;
	const out: HookResult = {};
	for (const key of ["context", "continueReason", "userNotice"] as const) {
		const value = result[key];
		if (value === undefined) continue;
		if (value.length > max) logHook(ctx, event, `${key}_over_limit`);
		else out[key] = value;
	}
	return out;
}

async function runHookEvent(
	ctx: CliContext,
	event: HookEventName,
	input: ParsedInput,
	options: HookCommandOptions,
): Promise<number> {
	const started = Date.now();
	const total = options.budgetMs ?? DEFAULT_HOOK_BUDGETS[event];
	const flag = input.flags.adapter;
	const selected =
		(typeof flag === "string" && flag) || ctx.env[HOOK_ADAPTER_ENV] || "";
	const adapterName = selected || NEUTRAL_ADAPTER_NAME;
	const adapter = ctx.hooks.adapter(adapterName);
	if (!adapter) {
		throw new HookFailure("unknown_adapter", "no hook adapter with that name");
	}
	const payload = await readHookPayload(ctx.io.stdin, {
		limit: options.stdinLimit ?? DEFAULT_HOOK_STDIN_LIMIT,
		timeoutMs: Math.min(
			options.stdinTimeoutMs ?? DEFAULT_HOOK_STDIN_TIMEOUT_MS,
			total,
		),
	});
	const fields = adapter.normalize?.(event, payload) ?? {};
	const hookInput: HookInput = {
		...fields,
		event,
		payload,
		alreadyContinued: event === "stop" && fields.alreadyContinued === true,
	};
	const limits = { ...(adapter.limits ?? {}) };
	const remaining = total - (Date.now() - started);
	if (remaining <= 0) {
		throw new HookFailure("hook_timeout", "hook handler ran out of time");
	}
	const handler = ctx.hooks.handler(event);
	const raw = await withBudget(
		async (signal) =>
			handler(hookInput, {
				env: ctx.env,
				platform: ctx.platform,
				signal,
				limits,
			}),
		remaining,
	);
	const result = withinLimit(ctx, event, raw ?? {}, limits.maxContextChars);
	const text = adapter.format(event, result, hookInput);
	if (!text) return 0;
	if (!selected) {
		// No adapter chosen (hooks.json without --adapter): the harness would
		// show the neutral JSON as raw text, so print nothing.
		logHook(ctx, event, "no_adapter_selected");
		return 0;
	}
	ctx.out.raw(text);
	return 0;
}

/**
 * `collab hook <event>`: entry point for harness hooks. Never fails towards
 * the harness: any error (usage errors included) prints nothing, exits 0 and
 * is appended to `<data dir>/hook-errors.log`.
 */
export function createHookCommand(options: HookCommandOptions = {}): Command {
	const events: Command[] = HOOK_EVENTS.map((event) => ({
		name: event,
		summary: EVENT_SUMMARIES[event],
		flags: [ADAPTER_FLAG],
		run: (ctx, input) => runHookEvent(ctx, event, input, options),
	}));
	const group: Command = {
		name: "hook",
		summary:
			"Entry point for harness hooks (reads the payload JSON from stdin)",
		description: [
			"Reads the hook payload (JSON object, at most 1 MiB) from stdin and prints",
			"the adapter's output on stdout. Never blocks the harness: on any error it",
			"prints nothing, exits 0 and logs to hook-errors.log in the data dir.",
		].join("\n"),
		flags: [ADAPTER_FLAG],
		subcommands: events,
		silentFailures: true,
		onSilentFailure(ctx, error, path) {
			const { code, detail } = describeError(error);
			appendHookLog(
				{ event: path.slice(1).join(" ") || "hook", code, detail },
				{ env: ctx.env, platform: ctx.platform },
			);
		},
		run(ctx, input) {
			const [event] = input.args;
			if (event === undefined) {
				ctx.io.stderr.write(renderHelp([group], []));
				return 0;
			}
			// A newer harness setup may call an event this binary does not know.
			throw new HookFailure("unknown_event", "unknown hook event");
		},
	};
	return group;
}
