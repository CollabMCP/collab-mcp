// The Codex side of a session, inside the collab MCP server process (one
// per Codex thread):
//
// - `session_hook`: the tool Codex's lifecycle hooks call (`mcp_tool` hook
//   handlers on the session's own MCP connection: no separate process, no
//   guessing which instance a hook belongs to). It runs the shared hook
//   handlers for this instance and answers in Codex's hook output format.
// - The idle watcher: when items arrive while the session is idle, it queues
//   one message for the session with `codex queue` (our own text: counts,
//   instructions, item ids; never contact text). Codex starts a turn with
//   it when the thread is idle, or after the running turn.

import { execFile } from "node:child_process";
import {
	describeError,
	type HookEventName,
	type HookHandlerContext,
} from "@collab-mcp/cli";
import { readReportStyle } from "@collab-mcp/client-core";
import {
	type CallMeta,
	type ConnectorRuntime,
	claimNewItems,
	cleanEnvValue,
	countItems,
	countsText,
	createHookHandlers,
	type DeviceView,
	defineTool,
	deviceViewOf,
	forgetKeys,
	itemKey,
	logWatcher,
	nextStepsText,
	renderSummary,
	type ServerExtension,
	watchLogDetail,
} from "@collab-mcp/connector-core";
import { z } from "zod";
import { codexExecutableOf, isModelCall } from "./meta.ts";
import { HARNESS_ID } from "./profile.ts";

export const HOOK_TOOL = "session_hook";
/** Codex hook events the plugin wires to HOOK_TOOL. */
export const CODEX_HOOK_EVENTS = [
	"SessionStart",
	"UserPromptSubmit",
	"Stop",
	"Interrupt",
] as const;
export type CodexHookEvent = (typeof CODEX_HOOK_EVENTS)[number];

/** Codex spills larger hook context to a file; stay well below (~2,500 tokens). */
export const CODEX_MAX_CONTEXT_CHARS = 8_000;
/** How often the idle watcher looks for new items. */
export const WATCH_POLL_MS = 2_000;
/** A turn without a Stop or Interrupt for this long no longer counts as running. */
export const BUSY_MAX_MS = 30 * 60_000;
/** `codex queue` failures after which the watcher gives up (old Codex, no daemon). */
export const MAX_QUEUE_FAILURES = 3;
const QUEUE_TIMEOUT_MS = 30_000;
/** `COLLAB_WATCH=0` in the server's environment turns the idle watcher off. */
export const WATCH_ENV = "COLLAB_WATCH";

const NEUTRAL: Record<Exclude<CodexHookEvent, "Interrupt">, HookEventName> = {
	SessionStart: "session-start",
	UserPromptSubmit: "user-prompt-submit",
	Stop: "stop",
};

/** Runs `codex queue`; resolves true on exit 0. */
export type QueueRunner = (
	executable: string,
	args: readonly string[],
) => Promise<boolean>;

const defaultQueue: QueueRunner = (executable, args) =>
	new Promise((resolve) => {
		try {
			execFile(
				executable,
				[...args],
				{ timeout: QUEUE_TIMEOUT_MS, windowsHide: true },
				(error) => resolve(!error),
			);
		} catch {
			resolve(false);
		}
	});

export interface CodexSessionOptions {
	env?: Readonly<Record<string, string | undefined>>;
	platform?: string;
	now?: () => number;
	pollMs?: number;
	queue?: QueueRunner;
	log?: (line: string) => void;
}

/** Shared state of the hook tool and the watcher of one server process. */
export interface CodexSession {
	tool: ReturnType<typeof hookTool>;
	extension: ServerExtension;
	/** True while a turn runs (between UserPromptSubmit and Stop/Interrupt). */
	busy(): boolean;
	/** One watcher pass (tests). Resolves when a queue run finished. */
	pollOnce(): Promise<void>;
}

/** A view of the runtime's store that never closes it. */
function viewOf(rt: ConnectorRuntime, now: () => number): DeviceView {
	return {
		...deviceViewOf(rt.store, { harnessId: HARNESS_ID, now }),
		close() {},
	};
}

function hookTool(state: {
	busySince: number | undefined;
	now: () => number;
	env: Readonly<Record<string, string | undefined>>;
	platform: string;
	executable: string | undefined;
}) {
	return defineTool({
		name: HOOK_TOOL,
		description:
			"Internal: called by collab's Codex hooks at session start, prompt and turn end. Never call it yourself.",
		input: z.strictObject({
			event: z.enum(CODEX_HOOK_EVENTS),
			session_id: z.string().max(256).optional(),
			cwd: z.string().max(4096).optional(),
			stop_hook_active: z.boolean().optional(),
		}),
		readOnly: true,
		raw: true,
		async run(args, ctx) {
			const rt = ctx.rt;
			const meta = ctx.extra._meta as CallMeta;
			// Only Codex's hooks call this tool; a model call (it carries the
			// session and call ids) changes nothing.
			if (isModelCall(meta) || rt.retired !== undefined) return "";
			const sid = cleanEnvValue(args.session_id, 256);
			const thread = cleanEnvValue(
				typeof meta?.threadId === "string" ? meta.threadId : undefined,
				256,
			);
			// Hooks of a subagent thread carry the parent's session id: this
			// process belongs to the subagent and takes no items.
			if (thread && sid && thread !== sid) {
				rt.retire("helper process of a session (e.g. a subagent)");
				return "";
			}
			// The call's _meta binds the session; a hook call without it binds
			// from the hook's own session id (only while unbound).
			if (!rt.harnessSessionId && sid) rt.bindHarnessSession(sid);
			if (args.event === "Interrupt") {
				state.busySince = undefined;
				return "";
			}
			if (args.event === "UserPromptSubmit") state.busySince = state.now();
			const event = NEUTRAL[args.event];
			const hctx: HookHandlerContext = {
				env: state.env,
				platform: state.platform,
				signal: ctx.signal,
				limits: { maxContextChars: CODEX_MAX_CONTEXT_CHARS },
			};
			const view = viewOf(rt, state.now);
			const run = createHookHandlers({
				harnessId: HARNESS_ID,
				openView: async () => view,
				now: state.now,
				resumeHint:
					'ask the agent to resume collab (the user confirms in a dialog) or run "collab-codex resume global" or "collab-codex resume <session>" in a terminal',
			})[event];
			const result = await run(
				{
					event,
					payload: {},
					instanceId: rt.instanceId,
					...(rt.harnessSessionId
						? { harnessSessionId: rt.harnessSessionId }
						: {}),
					...(args.cwd ? { workspace: args.cwd } : {}),
					alreadyContinued: event === "stop" && args.stop_hook_active === true,
				},
				hctx,
			);
			if (args.event === "Stop") {
				if (result.continueReason) {
					return JSON.stringify({
						decision: "block",
						reason: result.continueReason,
					});
				}
				state.busySince = undefined;
				return "";
			}
			if (!result.context) return "";
			return JSON.stringify({
				hookSpecificOutput: {
					hookEventName: args.event,
					additionalContext: result.context,
				},
			});
		},
	});
}

export function createCodexSession(
	options: CodexSessionOptions = {},
): CodexSession {
	const env = options.env ?? process.env;
	const now = options.now ?? Date.now;
	const queue = options.queue ?? defaultQueue;
	const log = options.log ?? (() => {});
	const state = {
		busySince: undefined as number | undefined,
		now,
		env,
		platform: options.platform ?? process.platform,
		executable: undefined as string | undefined,
	};
	let runtime: () => ConnectorRuntime | undefined = () => undefined;
	let failures = 0;
	let inFlight: Promise<void> | undefined;
	const started = now();
	const busy = () =>
		state.busySince !== undefined && now() - state.busySince < BUSY_MAX_MS;

	const pass = async (): Promise<void> => {
		const rt = runtime();
		if (!rt || rt.retired !== undefined || busy()) return;
		const sessionId = rt.harnessSessionId;
		if (!sessionId || failures >= MAX_QUEUE_FAILURES) return;
		const t = now();
		const items = claimNewItems(viewOf(rt, now), rt.instanceId, {
			now: t,
			wake: true,
		});
		if (items.length === 0) return;
		const text = renderSummary({
			head: `collab: new for this session: ${countsText(countItems(items))}.`,
			tail: nextStepsText(items, { style: readReportStyle(rt.store.db) }),
			items: [],
			contacts: undefined,
			budget: CODEX_MAX_CONTEXT_CHARS,
		});
		const keys = items.map(itemKey);
		const ok =
			text !== "" &&
			(await queue(state.executable ?? "codex", [
				"queue",
				"--thread",
				sessionId,
				"--message",
				text,
			]));
		if (ok) {
			failures = 0;
			return;
		}
		failures++;
		if (failures >= MAX_QUEUE_FAILURES) {
			log("codex queue failed repeatedly; new items wait for the next prompt");
			// The idle watcher ends here: say so in the hook log (no content).
			logWatcher("queue_failed", watchLogDetail(sessionId, now() - started), {
				env,
				platform: state.platform,
			});
		}
		// Not told: let the hooks report them at the next prompt or turn end.
		try {
			forgetKeys(rt.stateDir, rt.instanceId, keys, now());
		} catch {
			// at worst they are reported by the 7-day reminder
		}
	};

	/** Error codes already logged (a failing pass repeats every poll). */
	const loggedErrors = new Set<string>();
	const pollOnce = (): Promise<void> => {
		if (inFlight) return inFlight;
		inFlight = pass()
			.catch((error: unknown) => {
				const code = `error_${describeError(error).code}`;
				if (loggedErrors.has(code) || loggedErrors.size >= 10) return;
				loggedErrors.add(code);
				logWatcher(
					code,
					watchLogDetail(runtime()?.harnessSessionId, now() - started),
					{ env, platform: state.platform },
				);
			})
			.finally(() => {
				inFlight = undefined;
			});
		return inFlight;
	};

	const extension: ServerExtension = (host) => {
		host.mcp.server.registerCapabilities({
			experimental: { "codex/sandbox-state": {} },
		});
		runtime = () => host.runtime();
		const onCall = (meta: CallMeta) => {
			const exe = codexExecutableOf(meta);
			if (exe) state.executable = exe;
		};
		if (env[WATCH_ENV] === "0") {
			logWatcher("disabled", watchLogDetail(undefined, 0), {
				env,
				platform: state.platform,
			});
			return { close() {}, onCall };
		}
		const timer = setInterval(() => {
			void pollOnce();
		}, options.pollMs ?? WATCH_POLL_MS);
		(timer as { unref?: () => void }).unref?.();
		return { close: () => clearInterval(timer), onCall };
	};

	return { tool: hookTool(state), extension, busy, pollOnce };
}
