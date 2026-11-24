// `collab-claude watch`: keeps an idle Claude Code session reachable.
//
// Runs as an `asyncRewake` command hook (hooks/hooks.json, started at
// SessionStart and again at every Stop). It waits in the background for
// items assigned to this session that nobody has told the agent about yet
// (hooks/pending.ts). When some arrive it marks them reported, writes one
// instruction (counts, our own words, item ids; no contact-chosen text) to
// stderr and exits with code 2: Claude Code then wakes the session even when
// it is idle and the agent passes the items on (summary.ts nextStepsText).
//
// - One watcher per Claude Code session (a pid lock per session id): the
//   watcher a Stop starts while another still waits simply exits.
// - It ends without waking (exit 0) when the Claude Code process of the
//   session exits, when its budget runs out, or on any error. The Claude
//   Code process is found once at start by walking up the process tree
//   (CLAUDE_PID, the session instance's harness pid, or the closest
//   ancestor named `claude`), so a wrapper process between Claude Code and
//   the hook does not end the watcher; only when none is found does it fall
//   back to watching its parent pid.
// - Every end other than a wake, the budget or "another watcher serves this
//   session" is logged to hook-errors.log (reason, session id prefix, how
//   long it ran; never content or names), and every end is recorded in
//   `watch-<session id>.exit.json` for `/collab:status` and `doctor`
//   (watch-status.ts). COLLAB_WATCH_DEBUG=1 also logs starts and normal ends.
//   It never prints anything else.
// - A woken turn ends with a Stop, which starts the next watcher: it wakes
//   only for items that are new by then, so a wake cannot repeat itself.

import { randomBytes } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
	appendHookLog,
	type Command,
	describeError,
	type InputStream,
	readHookPayload,
} from "@collab-mcp/cli";
import {
	DB_FILE_NAME,
	readReportStyle,
	resolveDataDir,
} from "@collab-mcp/client-core";
import {
	ancestorPids,
	claimNewItems,
	countItems,
	countsText,
	type DeviceView,
	findHookInstance,
	hookStateDir,
	nextStepsText,
	openDeviceView,
	processIdentityOf,
	processNameOf,
	renderSummary,
} from "@collab-mcp/connector-core";
import { HARNESS_NAME } from "../runtime/env.ts";
import { claudeCodeAdapter } from "./adapter.ts";
import {
	NORMAL_WATCH_EXITS,
	REPEATING_EXITS,
	readWatchExit,
	recordWatchExit,
	usableSessionId,
	WATCH_DEBUG_ENV,
	type WatchExitReason,
	watchLockPath,
	watchLogDetail,
} from "./watch-status.ts";

/** How often the watcher looks for new items. */
export const WATCH_POLL_MS = 2_000;
/**
 * How long one watcher waits. hooks.json gives it a timeout of a day; it
 * ends a little earlier on its own so the timeout never kills it.
 */
export const WATCH_BUDGET_MS = 24 * 60 * 60 * 1000 - 5 * 60 * 1000;
/**
 * An orphaned watcher (its parent already gone at start) that cannot find
 * the Claude Code process within this long ends (`harness_unknown`).
 */
export const HARNESS_SEARCH_MS = 2 * 60 * 1000;
/** An instance heartbeat older than this does not name the harness process. */
export const INSTANCE_FRESH_MS = 90_000;
/** Exit code that makes Claude Code wake the session (asyncRewake). */
export const WAKE_EXIT_CODE = 2;
/** Claude Code's limit for hook output. */
const MAX_WAKE_CHARS = 10_000;

/** `COLLAB_WATCH=0` in Claude Code's environment turns the watcher off. */
export const WATCH_ENV = "COLLAB_WATCH";
/** The name of the Claude Code process (`/proc/<pid>/comm`, `ps -o comm=`). */
export const CLAUDE_PROCESS_NAME = "claude";
/** Claude Code's own pid, set for the commands it runs (not documented). */
export const CLAUDE_PID_ENV = "CLAUDE_PID";
/**
 * The oldest Claude Code version the watcher is known to work with
 * (asyncRewake verified). A version without asyncRewake would run the
 * watcher as a blocking hook and stall the session, so an older version
 * makes the watcher exit at once.
 */
export const MIN_CLAUDE_CODE_VERSION: readonly [number, number, number] = [
	2, 1, 326,
];

/**
 * The Claude Code version from `AI_AGENT` (`claude-code_2-1-326_harness`,
 * undocumented), or undefined when it is missing or not recognised.
 */
export function claudeCodeVersion(
	env: Readonly<Record<string, string | undefined>>,
): [number, number, number] | undefined {
	const m = /^claude-code_(\d{1,4})-(\d{1,4})-(\d{1,6})(?:_|$)/.exec(
		env.AI_AGENT ?? "",
	);
	return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : undefined;
}

/** "2.1.326", or undefined (see claudeCodeVersion). */
export function claudeCodeVersionText(
	env: Readonly<Record<string, string | undefined>>,
): string | undefined {
	return claudeCodeVersion(env)?.join(".");
}

/** Compares two versions: negative when `a` is older than `b`. */
export function compareVersions(
	a: readonly number[],
	b: readonly number[],
): number {
	for (let i = 0; i < 3; i++) {
		const d = (a[i] ?? 0) - (b[i] ?? 0);
		if (d !== 0) return d;
	}
	return 0;
}

/**
 * Why the watcher must not run here, or undefined when it may: turned off,
 * or a Claude Code known to be too old. An unknown version may run (the
 * plugin's hooks need a recent Claude Code anyway).
 */
export function watchBlockedReason(
	env: Readonly<Record<string, string | undefined>>,
): "disabled" | "old_claude_code" | undefined {
	if (env[WATCH_ENV] === "0") return "disabled";
	const v = claudeCodeVersion(env);
	if (!v) return undefined;
	return compareVersions(v, MIN_CLAUDE_CODE_VERSION) < 0
		? "old_claude_code"
		: undefined;
}

/** How the watcher looks at processes (tests replace it). */
export interface ProcessProbe {
	/** Ancestors of this process, closest first. */
	ancestors(): readonly number[];
	nameOf(pid: number): string | undefined;
	/** See connector-core processIdentityOf (undefined: platform has none). */
	identityOf(pid: number): { alive: boolean; start?: string } | undefined;
	/** `kill(pid, 0)` fallback. */
	alive(pid: number): boolean;
	/** The parent pid now. */
	ppid(): number;
}

function defaultProcessAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as { code?: string }).code === "EPERM";
	}
}

export const DEFAULT_PROBE: ProcessProbe = {
	ancestors: () => ancestorPids(),
	nameOf: (pid) => processNameOf(pid),
	identityOf: (pid) => processIdentityOf(pid),
	alive: defaultProcessAlive,
	ppid: () => process.ppid,
};

function positivePid(value: string | undefined): number | undefined {
	if (!value || !/^[0-9]{1,10}$/.test(value)) return undefined;
	const pid = Number(value);
	return Number.isSafeInteger(pid) && pid > 1 ? pid : undefined;
}

/**
 * The Claude Code process this watcher belongs to, or undefined:
 * 1. the closest ancestor named `claude` (nested sessions: the inner one);
 * 2. `CLAUDE_PID` (inherited by nested sessions, so only a fallback) when
 *    it is an ancestor or a process named `claude`;
 * 3. the harness pid of the session's instance (registered by its MCP
 *    server, whose parent is the session's `claude` process); the caller
 *    passes it only for a live instance whose process is alive.
 */
export function findClaudeProcess(input: {
	ancestors: readonly number[];
	envPid?: string | undefined;
	instancePid?: number | null | undefined;
	nameOf: (pid: number) => string | undefined;
}): number | undefined {
	for (const pid of input.ancestors) {
		if (input.nameOf(pid) === CLAUDE_PROCESS_NAME) return pid;
	}
	const envPid = positivePid(input.envPid);
	if (
		envPid !== undefined &&
		(input.ancestors.includes(envPid) ||
			input.nameOf(envPid) === CLAUDE_PROCESS_NAME)
	) {
		return envPid;
	}
	const instancePid = input.instancePid;
	if (
		typeof instancePid === "number" &&
		Number.isSafeInteger(instancePid) &&
		instancePid > 1
	) {
		return instancePid;
	}
	return undefined;
}

/**
 * A liveness check for a process found once: false when it exited (a
 * zombie counts as exited) or its pid now belongs to another process.
 */
export function trackProcess(
	pid: number,
	probe: Pick<ProcessProbe, "identityOf" | "alive">,
): () => boolean {
	const first = probe.identityOf(pid);
	if (first && !first.alive) return () => false;
	return () => {
		const now = probe.identityOf(pid);
		if (now) {
			return (
				now.alive && (first?.start === undefined || now.start === first.start)
			);
		}
		return probe.alive(pid);
	};
}

export interface WatchOptions {
	env: Readonly<Record<string, string | undefined>>;
	platform: string;
	payload: Readonly<Record<string, unknown>>;
	now?: () => number;
	pollMs?: number;
	budgetMs?: number;
	/** Resolves after `ms` (tests make time pass faster). */
	sleep?: (ms: number) => Promise<void>;
	/**
	 * False once the Claude Code process of the session is gone. Default:
	 * found through the process tree (see findClaudeProcess).
	 */
	parentAlive?: () => boolean;
	/** Process lookups (tests). */
	probe?: Partial<ProcessProbe>;
	/**
	 * Ancestors taken when the process started (the main entry takes them
	 * before reading stdin, while a short-lived wrapper still exists).
	 */
	startAncestors?: readonly number[];
	/** The parent pid when the process started. */
	startPpid?: number;
	/** Whether a process id is alive (lock owner check). */
	processAlive?: (pid: number) => boolean;
	pid?: number;
	openView?: () => Promise<DeviceView | undefined>;
	/**
	 * The hook state folder when the store exists, without opening it (for
	 * the exit record of a watcher that never opened the store).
	 */
	stateDir?: () => string | undefined;
	signal?: AbortSignal;
}

/** The text that wakes the session, or undefined when nothing is new. */
export type WatchOutcome =
	| { kind: "wake"; text: string }
	| { kind: "quiet"; reason: WatchExitReason };

/**
 * Takes the session's watcher lock: false when another live watcher holds
 * it. A lock of a dead process is taken over. Best effort across a race of
 * two watchers starting at the same moment (the later write wins and the
 * other exits at its next lock check).
 */
function takeLock(
	path: string,
	pid: number,
	alive: (pid: number) => boolean,
): boolean {
	try {
		const owner = Number.parseInt(readFileSync(path, "utf8"), 10);
		if (Number.isSafeInteger(owner) && owner !== pid && alive(owner)) {
			return false;
		}
	} catch {
		// no lock yet
	}
	const dir = join(path, "..");
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	if (process.platform !== "win32") chmodSync(dir, 0o700);
	const tmp = `${path}.${pid}.${randomBytes(6).toString("hex")}.tmp`;
	writeFileSync(tmp, String(pid), { mode: 0o600, flag: "wx" });
	renameSync(tmp, path);
	return true;
}

function holdsLock(path: string, pid: number): boolean {
	try {
		return Number.parseInt(readFileSync(path, "utf8"), 10) === pid;
	} catch {
		return false;
	}
}

function releaseLock(path: string, pid: number): void {
	try {
		if (holdsLock(path, pid)) unlinkSync(path);
	} catch {
		// already gone
	}
}

/** The hook state folder when a device store exists (never creates one). */
function existingStateDir(
	env: Readonly<Record<string, string | undefined>>,
	platform: string,
): string | undefined {
	try {
		const dir = resolveDataDir({ env: { ...env }, platform });
		return existsSync(join(dir, DB_FILE_NAME))
			? hookStateDir(dir, HARNESS_NAME)
			: undefined;
	} catch {
		return undefined;
	}
}

/**
 * Waits for new items of this session; the outcome says whether to wake it.
 * Never throws for expected conditions (no store, no session id, another
 * watcher); unexpected errors are logged by code and propagate. Every
 * end is recorded (see the file comment).
 */
export async function watch(options: WatchOptions): Promise<WatchOutcome> {
	const now = options.now ?? Date.now;
	const started = now();
	let fields: { harnessSessionId?: string | undefined } | undefined;
	try {
		fields = claudeCodeAdapter.normalize?.("session-start", options.payload);
	} catch {
		fields = undefined;
	}
	const sessionId = usableSessionId(fields?.harnessSessionId)
		? fields?.harnessSessionId
		: undefined;
	const claudeCode = claudeCodeVersionText(options.env);
	let stateDir: string | undefined;
	let failure: unknown;
	let outcome: WatchOutcome | undefined;
	try {
		outcome = await watchSession(options, sessionId, (dir) => {
			stateDir = dir;
		});
		return outcome;
	} catch (error) {
		failure = error;
		throw error;
	} finally {
		const reason: WatchExitReason =
			outcome === undefined
				? "error"
				: outcome.kind === "wake"
					? "wake"
					: outcome.reason;
		const ranMs = Math.max(0, now() - started);
		const code =
			failure === undefined ? undefined : describeError(failure).code;
		// A watcher refused for the same standing reason at every Stop logs
		// it once (until the reason changes), so the log keeps real errors.
		let repeated = false;
		// "already_watching" is not recorded: the running watcher's own
		// record must not be overwritten by one that never ran.
		if (sessionId && reason !== "already_watching") {
			const dir =
				stateDir ??
				(
					options.stateDir ??
					(() => existingStateDir(options.env, options.platform))
				)();
			if (dir) {
				const previous = readWatchExit(dir, sessionId);
				repeated = REPEATING_EXITS.has(reason) && previous?.reason === reason;
				recordWatchExit(dir, sessionId, {
					reason,
					at: now(),
					ranMs,
					...(claudeCode ? { claudeCode } : {}),
					...(code ? { code } : {}),
				});
			}
		}
		const debug = options.env[WATCH_DEBUG_ENV] === "1";
		if (debug || (!NORMAL_WATCH_EXITS.has(reason) && !repeated)) {
			const detail = watchLogDetail(sessionId, ranMs, claudeCode);
			appendHookLog(
				{
					event: "watch",
					code: reason === "error" && code ? `error_${code}` : reason,
					detail,
				},
				{ env: options.env, platform: options.platform },
			);
		}
	}
}

async function watchSession(
	options: WatchOptions,
	sessionId: string | undefined,
	onStateDir: (dir: string) => void,
): Promise<WatchOutcome> {
	const now = options.now ?? Date.now;
	const pollMs = options.pollMs ?? WATCH_POLL_MS;
	const budgetMs = options.budgetMs ?? WATCH_BUDGET_MS;
	const sleep =
		options.sleep ??
		((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
	const pid = options.pid ?? process.pid;
	const probe: ProcessProbe = { ...DEFAULT_PROBE, ...options.probe };
	const processAlive = options.processAlive ?? defaultProcessAlive;
	const blocked = watchBlockedReason(options.env);
	if (blocked) return { kind: "quiet", reason: blocked };
	if (!sessionId) return { kind: "quiet", reason: "no_session" };

	// Who to watch: found once, before anything slow, while a wrapper
	// process between Claude Code and this hook still exists.
	const startPpid = options.startPpid ?? probe.ppid();
	let ancestors: readonly number[] = options.startAncestors ?? [];
	if (!options.startAncestors) {
		try {
			ancestors = probe.ancestors();
		} catch {
			ancestors = [];
		}
	}
	let harnessAlive: (() => boolean) | undefined = options.parentAlive;
	const adopt = (instancePid?: number | null) => {
		if (harnessAlive) return;
		const found = findClaudeProcess({
			ancestors,
			envPid: options.env[CLAUDE_PID_ENV],
			instancePid,
			nameOf: (p) => {
				try {
					return probe.nameOf(p);
				} catch {
					return undefined;
				}
			},
		});
		if (found !== undefined) harnessAlive = trackProcess(found, probe);
	};
	adopt();
	const startedAt = now();
	const debug = options.env[WATCH_DEBUG_ENV] === "1";
	if (debug) {
		appendHookLog(
			{
				event: "watch",
				code: "start",
				detail: `${watchLogDetail(sessionId, 0)} harness=${harnessAlive ? "found" : startPpid > 1 ? "parent" : "unknown"}`,
			},
			{ env: options.env, platform: options.platform },
		);
	}
	/**
	 * Until the Claude Code process is known: the parent must not change,
	 * and it must be found within HARNESS_SEARCH_MS (the session's server
	 * registers its pid by then; an orphan reparented to a subreaper keeps
	 * a stable parent and would otherwise never end).
	 */
	const fallbackAlive = () =>
		now() - startedAt < HARNESS_SEARCH_MS &&
		(startPpid <= 1 || probe.ppid() === startPpid);

	const view = await (
		options.openView ??
		(() =>
			openDeviceView({
				harnessId: HARNESS_NAME,
				env: options.env,
				platform: options.platform,
				now,
			}))
	)();
	if (!view) return { kind: "quiet", reason: "no_store" };
	onStateDir(view.stateDir);
	const lock = watchLockPath(view.stateDir, sessionId);
	try {
		if (!takeLock(lock, pid, processAlive)) {
			return { kind: "quiet", reason: "already_watching" };
		}
		// A brand-new session's MCP server registers under exactly this id.
		const sessionOnly =
			options.payload.hook_event_name === "SessionStart" &&
			options.payload.source === "startup";
		const deadline = now() + budgetMs;
		const workspace = claudeCodeAdapter.normalize?.(
			"session-start",
			options.payload,
		)?.workspace;
		for (;;) {
			if (options.signal?.aborted) return { kind: "quiet", reason: "aborted" };
			if (!harnessAlive) {
				// The session's instance names its Claude Code process.
				// Only a live registration whose process runs: after a resume the
				// old process's instance may still be listed with a dead pid.
				const own = view.dispatcher.findInstanceByHarnessSession(sessionId);
				const pidOf = own?.harnessPid ?? null;
				if (
					own &&
					pidOf !== null &&
					own.goneAt === null &&
					now() - own.lastHeartbeatAt <= INSTANCE_FRESH_MS &&
					(ancestors.includes(pidOf) || trackProcess(pidOf, probe)())
				) {
					adopt(pidOf);
				}
			}
			if (harnessAlive ? !harnessAlive() : !fallbackAlive()) {
				return {
					kind: "quiet",
					reason:
						harnessAlive || (startPpid > 1 && probe.ppid() !== startPpid)
							? "harness_gone"
							: "harness_unknown",
				};
			}
			if (!holdsLock(lock, pid)) return { kind: "quiet", reason: "replaced" };
			if (now() >= deadline) return { kind: "quiet", reason: "budget" };
			const found = findHookInstance(
				view,
				{ harnessSessionId: sessionId, workspace },
				{ sessionOnly },
			);
			if (found) {
				// Claimed atomically: the stop hook, another watcher (after /clear)
				// or live mode may have told the agent about them already.
				const items = claimNewItems(view, found.instanceId, {
					now: now(),
					wake: true,
				});
				if (items.length > 0) {
					// Counts, our instructions and ids only: no contact-chosen
					// names in text that wakes the agent.
					const text = renderSummary({
						head: `collab: new for this session: ${countsText(countItems(items))}.`,
						tail: nextStepsText(items, {
							style: readReportStyle(view.store.db),
						}),
						items: [],
						contacts: undefined,
						budget: MAX_WAKE_CHARS,
					});
					if (text) return { kind: "wake", text };
				}
			}
			await sleep(pollMs);
		}
	} finally {
		releaseLock(lock, pid);
		view.close();
	}
}

async function readPayload(
	stdin: InputStream,
): Promise<Readonly<Record<string, unknown>>> {
	try {
		return await readHookPayload(stdin);
	} catch {
		return {};
	}
}

export const watchCommand: Command = {
	name: "watch",
	summary: "Wake an idle Claude Code session when collab items arrive (hook)",
	description: [
		"Run by the plugin as an asyncRewake hook with the hook payload on stdin.",
		"Exits 2 with an instruction on stderr when new items arrive for the",
		"session, 0 otherwise. Prints nothing else. Ends other than a wake or its",
		"daily budget are logged to hook-errors.log in the data dir (reason,",
		"session id prefix, run time); COLLAB_WATCH_DEBUG=1 also logs starts.",
	].join("\n"),
	async run(ctx) {
		// Before reading stdin: a wrapper process between Claude Code and
		// this hook may not live long.
		const startPpid = process.ppid;
		let startAncestors: readonly number[] = [];
		try {
			startAncestors = ancestorPids({ platform: ctx.platform });
		} catch {
			startAncestors = [];
		}
		const payload = await readPayload(ctx.io.stdin);
		try {
			const outcome = await watch({
				env: ctx.env,
				platform: ctx.platform,
				payload,
				signal: ctx.signal,
				startPpid,
				startAncestors,
			});
			if (outcome.kind === "wake") {
				ctx.io.stderr.write(`${outcome.text}\n`);
				return WAKE_EXIT_CODE;
			}
			return 0;
		} catch {
			// Logged and recorded by watch().
			return 0;
		}
	},
};
