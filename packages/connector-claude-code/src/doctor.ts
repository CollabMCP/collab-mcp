// `collab-claude doctor`: checks why idle Claude Code sessions might not be
// woken on this machine. Read-only (it only reads files, the device store
// and the process table, and runs `claude --version`), and its output holds
// no message content, contact or instance names, keys or tokens: a user can
// paste it to support. Home directory paths are shown as "~" (other paths
// as they are). Like any collab process, opening the device store may
// upgrade its schema.
//
// It checks: this binary, the installed collab plugin (version, whether its
// hooks.json starts the watcher at SessionStart and Stop as asyncRewake
// hooks, whether its binary is there), the Claude Code version against the
// watcher's minimum, whether hooks are turned off in the user settings,
// COLLAB_WATCH in this environment, the live Claude Code sessions of the
// device (is each one's Claude Code process running, was it updated on disk
// since it started, does it have a watcher, how did the last one end) and
// the recent abnormal watcher ends from hook-errors.log.

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { CLI_VERSION, type Command, HOOK_LOG_FILE } from "@collab-mcp/cli";
import { resolveDataDir } from "@collab-mcp/client-core";
import { type DeviceView, openDeviceView } from "@collab-mcp/connector-core";
import {
	compareVersions,
	DEFAULT_PROBE,
	MIN_CLAUDE_CODE_VERSION,
	trackProcess,
	WATCH_ENV,
} from "./hooks/watch.ts";
import {
	exitReasonText,
	NORMAL_WATCH_EXITS,
	parseWatchLog,
	SESSION_END_EXITS,
	sessionPrefix,
	usableSessionId,
	type WatchExitRecord,
	type WatchLogEntry,
	watcherStatus,
} from "./hooks/watch-status.ts";
import { HARNESS_NAME } from "./runtime/env.ts";

/** The plugin's name in Claude Code (`collab@<marketplace>`). */
export const PLUGIN_NAME = "collab";
/** Watcher log lines shown at most. */
const MAX_LOG_LINES = 20;
/** How far back the log is read. */
const LOG_WINDOW_MS = 24 * 60 * 60 * 1000;
const CLAUDE_VERSION_TIMEOUT_MS = 5_000;
const MAX_JSON_BYTES = 4 * 1024 * 1024;

export interface HooksCheck {
	/** hooks.json could be read and parsed. */
	readable: boolean;
	sessionStartWatcher: boolean;
	stopWatcher: boolean;
	promptHook: boolean;
}

export interface PluginInstall {
	/** `collab@<marketplace>`. */
	id: string;
	version: string | null;
	scope: string | null;
	/** Install folder, home shown as "~". */
	path: string;
	hooks: HooksCheck;
	binary: boolean;
}

export interface SessionCheck {
	/** First 8 characters of the Claude Code session id ("-" when none). */
	session: string;
	/** First 8 characters of the instance id. */
	instance: string;
	registeredMinutesAgo: number;
	/** Undefined when the instance has no harness pid or it cannot be checked. */
	claudeRunning: boolean | undefined;
	/** Linux: the Claude Code binary was replaced on disk since the session started. */
	claudeUpdatedSinceStart: boolean | undefined;
	watcher: "active" | "not running";
	lastExit?: WatchExitRecord;
}

export interface DoctorReport {
	/** When the checks ran (ms). */
	checkedAt: number;
	binary: { name: string; version: string; platform: string; arch: string };
	plugins: PluginInstall[];
	/** Where the plugin list was read ("~/.claude/plugins/installed_plugins.json"). */
	pluginList: string;
	claudeCode: { installed: string | null; minimum: string };
	/** `disableAllHooks` in the user settings (null: unknown). */
	hooksDisabled: boolean | null;
	/** COLLAB_WATCH=0 in this environment. */
	watchDisabledHere: boolean;
	store: boolean;
	sessions: SessionCheck[];
	/** Abnormal watcher ends in hook-errors.log within the last 24 h, newest last. */
	recentExits: WatchLogEntry[];
	problems: string[];
}

export interface DoctorOptions {
	env: Readonly<Record<string, string | undefined>>;
	platform: string;
	now?: () => number;
	/** Home directory (tests). */
	home?: string;
	/** `claude --version` (tests). */
	claudeVersion?: () => string | undefined;
	openView?: () => Promise<DeviceView | undefined>;
	/** Process checks (tests). */
	alive?: (pid: number) => boolean;
	/** Linux: true when the process's executable was replaced on disk. */
	exeReplaced?: (pid: number) => boolean | undefined;
}

function readJson(path: string): unknown {
	try {
		const text = readFileSync(path, "utf8");
		if (text.length > MAX_JSON_BYTES) return undefined;
		return JSON.parse(text) as unknown;
	} catch {
		return undefined;
	}
}

function record(v: unknown): Record<string, unknown> | undefined {
	return v !== null && typeof v === "object" && !Array.isArray(v)
		? (v as Record<string, unknown>)
		: undefined;
}

/** Printable ASCII only, bounded (values read from files go into the report). */
export function printable(text: string, max = 200): string {
	return text.replace(/[^\x20-\x7e]+/g, "?").slice(0, max);
}

/**
 * The home directory shown as "~" (Windows: case-insensitive, either
 * separator); any other path is shown as is, made printable.
 */
export function shortPath(path: string, home: string): string {
	const norm = (p: string) => p.replaceAll("\\", "/");
	const p = norm(path);
	const h = norm(home).replace(/\/+$/, "");
	const win = /^[A-Za-z]:\//.test(h);
	const same = (a: string, b: string) =>
		win ? a.toLowerCase() === b.toLowerCase() : a === b;
	if (h && (same(p, h) || same(p.slice(0, h.length + 1), `${h}/`))) {
		return printable(`~${p.slice(h.length)}`);
	}
	return printable(path);
}

/** Does a hooks.json command entry run `<binary> <args...>`? */
function isCommand(
	entry: unknown,
	first: string,
	extra: (h: Record<string, unknown>) => boolean = () => true,
): boolean {
	const h = record(entry);
	if (h?.type !== "command") return false;
	const args = Array.isArray(h.args) ? h.args : undefined;
	const command = typeof h.command === "string" ? h.command : "";
	const runs =
		args !== undefined
			? args[0] === first
			: new RegExp(`(^|\\s)${first}(\\s|$)`).test(command);
	return runs && extra(h);
}

function eventHas(
	hooks: Record<string, unknown>,
	event: string,
	match: (h: unknown) => boolean,
): boolean {
	const groups = Array.isArray(hooks[event]) ? (hooks[event] as unknown[]) : [];
	return groups.some((g) => {
		const list = record(g)?.hooks;
		return Array.isArray(list) && list.some(match);
	});
}

/** What a plugin's hooks.json wires up. */
export function checkHooksJson(path: string): HooksCheck {
	const hooks = record(record(readJson(path))?.hooks);
	if (!hooks) {
		return {
			readable: false,
			sessionStartWatcher: false,
			stopWatcher: false,
			promptHook: false,
		};
	}
	const watcher = (h: unknown) =>
		isCommand(h, "watch", (x) => x.asyncRewake === true);
	return {
		readable: true,
		sessionStartWatcher: eventHas(hooks, "SessionStart", watcher),
		stopWatcher: eventHas(hooks, "Stop", watcher),
		promptHook: eventHas(hooks, "UserPromptSubmit", (h) =>
			isCommand(h, "hook"),
		),
	};
}

function claudeConfigDir(
	env: Readonly<Record<string, string | undefined>>,
	home: string,
): string {
	const dir = env.CLAUDE_CONFIG_DIR;
	return dir?.startsWith("/") ? dir : join(home, ".claude");
}

/** The collab plugin installs Claude Code lists (installed_plugins.json). */
export function findPluginInstalls(
	configDir: string,
	home: string,
	platform: string,
): PluginInstall[] {
	const list = record(
		readJson(join(configDir, "plugins", "installed_plugins.json")),
	);
	const plugins = record(list?.plugins) ?? {};
	const out: PluginInstall[] = [];
	for (const [id, entries] of Object.entries(plugins)) {
		if (!id.startsWith(`${PLUGIN_NAME}@`) || id.length > 200) continue;
		for (const entry of Array.isArray(entries) ? entries.slice(0, 10) : []) {
			const e = record(entry);
			const path = typeof e?.installPath === "string" ? e.installPath : "";
			if (!path.startsWith("/") && !/^[A-Za-z]:[\\/]/.test(path)) continue;
			const exe = platform === "win32" ? "collab-claude.exe" : "collab-claude";
			out.push({
				id: printable(id),
				version:
					typeof e?.version === "string" ? printable(e.version, 64) : null,
				scope: typeof e?.scope === "string" ? printable(e.scope, 32) : null,
				path: shortPath(path, home),
				hooks: checkHooksJson(join(path, "hooks", "hooks.json")),
				binary: existsSync(join(path, "runtime", exe)),
			});
		}
	}
	return out;
}

/** "2.1.327" from `claude --version`, or undefined. */
export function installedClaudeVersion(): string | undefined {
	try {
		const r = spawnSync("claude", ["--version"], {
			encoding: "utf8",
			timeout: CLAUDE_VERSION_TIMEOUT_MS,
			stdio: ["ignore", "pipe", "ignore"],
			windowsHide: true,
		});
		if (r.status !== 0) return undefined;
		return /^\s*(\d{1,4}\.\d{1,4}\.\d{1,6})\b/.exec(r.stdout ?? "")?.[1];
	} catch {
		return undefined;
	}
}

function linuxExeReplaced(pid: number): boolean | undefined {
	try {
		return readlinkSync(`/proc/${pid}/exe`).endsWith(" (deleted)");
	} catch {
		return undefined;
	}
}

function hooksDisabledIn(configDir: string): boolean | null {
	const settings = record(readJson(join(configDir, "settings.json")));
	if (!settings) return null;
	return settings.disableAllHooks === true;
}

function recentWatchExits(dataDir: string, now: number): WatchLogEntry[] {
	const entries: WatchLogEntry[] = [];
	for (const name of [`${HOOK_LOG_FILE}.1`, HOOK_LOG_FILE]) {
		try {
			entries.push(...parseWatchLog(readFileSync(join(dataDir, name), "utf8")));
		} catch {
			// no log
		}
	}
	return entries
		.filter((e) => {
			const at = Date.parse(e.at);
			return (
				Number.isFinite(at) &&
				now - at <= LOG_WINDOW_MS &&
				e.reason !== "start" &&
				!(NORMAL_WATCH_EXITS as ReadonlySet<string>).has(e.reason) &&
				!(SESSION_END_EXITS as ReadonlySet<string>).has(e.reason)
			);
		})
		.slice(-MAX_LOG_LINES);
}

function sessionChecks(
	view: DeviceView,
	now: number,
	alive: (pid: number) => boolean,
	exeReplaced: (pid: number) => boolean | undefined,
): SessionCheck[] {
	const out: SessionCheck[] = [];
	for (const inst of view.dispatcher.listInstances()) {
		if (inst.harness !== HARNESS_NAME) continue;
		const sid = inst.harnessSessionId ?? undefined;
		const pid = inst.harnessPid;
		const status = usableSessionId(sid)
			? watcherStatus(view.stateDir, sid, alive)
			: { running: false };
		out.push({
			session: sid ? sessionPrefix(sid) : "-",
			instance: inst.instanceId.slice(0, 8),
			registeredMinutesAgo: Math.max(
				0,
				Math.round((now - inst.registeredAt) / 60_000),
			),
			claudeRunning: pid === null ? undefined : alive(pid),
			claudeUpdatedSinceStart: pid === null ? undefined : exeReplaced(pid),
			watcher: status.running ? "active" : "not running",
			...("lastExit" in status &&
			status.lastExit &&
			// An earlier process of the session ended before this one started.
			status.lastExit.at >= inst.registeredAt
				? { lastExit: status.lastExit }
				: {}),
		});
	}
	return out;
}

const MIN_TEXT = MIN_CLAUDE_CODE_VERSION.join(".");

function problemsOf(r: Omit<DoctorReport, "problems">): string[] {
	const p: string[] = [];
	if (r.plugins.length === 0) {
		p.push(
			`No collab plugin is listed in ${r.pluginList}: install it (/plugin install collab@<marketplace>).`,
		);
	}
	for (const i of r.plugins) {
		if (!i.hooks.readable) {
			p.push(
				`${i.id}: hooks/hooks.json is missing or unreadable: reinstall the plugin.`,
			);
			continue;
		}
		if (!i.hooks.sessionStartWatcher || !i.hooks.stopWatcher) {
			p.push(
				`${i.id}: hooks/hooks.json does not start the watcher at ${!i.hooks.sessionStartWatcher ? "SessionStart" : ""}${!i.hooks.sessionStartWatcher && !i.hooks.stopWatcher ? " and " : ""}${!i.hooks.stopWatcher ? "Stop" : ""} (an outdated plugin): update the plugin and restart Claude Code.`,
			);
		}
		if (!i.binary) {
			p.push(
				`${i.id}: runtime/collab-claude is missing: reinstall the plugin.`,
			);
		}
	}
	const installed = r.claudeCode.installed;
	if (
		installed &&
		compareVersions(installed.split(".").map(Number), MIN_CLAUDE_CODE_VERSION) <
			0
	) {
		p.push(
			`Claude Code ${installed} is older than ${MIN_TEXT}: the watcher does not run; update Claude Code.`,
		);
	}
	if (r.hooksDisabled === true) {
		p.push(
			"disableAllHooks is set in the Claude Code user settings: no collab hook (and no watcher) runs.",
		);
	}
	if (r.watchDisabledHere) {
		p.push(
			`${WATCH_ENV}=0 is set in this environment: if Claude Code is started with it, the watcher is off.`,
		);
	}
	if (!r.store) p.push("No collab device store on this machine yet.");
	for (const s of r.sessions) {
		const who = `session ${s.session}`;
		if (s.claudeRunning === false) {
			p.push(
				`${who}: its Claude Code process is gone but the instance is still registered (it times out by itself).`,
			);
			continue;
		}
		if (s.claudeUpdatedSinceStart) {
			p.push(
				`${who}: Claude Code was updated on disk after this session started; the session still runs the old version until it is restarted.`,
			);
		}
		if (s.watcher === "active") continue;
		if (!s.lastExit) {
			p.push(
				`${who}: no watcher is running and none has ended yet: one starts at the next turn end; if this stays, check that the collab hooks run (/hooks in Claude Code).`,
			);
		} else if (!NORMAL_WATCH_EXITS.has(s.lastExit.reason)) {
			p.push(
				`${who}: the last watcher ended abnormally: ${s.lastExit.reason} (${exitReasonText(s.lastExit)}).`,
			);
		}
	}
	return p;
}

export async function collectDoctorReport(
	options: DoctorOptions,
): Promise<DoctorReport> {
	const now = (options.now ?? Date.now)();
	const home = options.home ?? homedir();
	const configDir = claudeConfigDir(options.env, home);
	const alive =
		options.alive ?? ((pid: number) => trackProcess(pid, DEFAULT_PROBE)());
	const exeReplaced =
		options.exeReplaced ??
		((pid: number) =>
			options.platform === "linux" ? linuxExeReplaced(pid) : undefined);
	let store = false;
	let sessions: SessionCheck[] = [];
	let recentExits: WatchLogEntry[] = [];
	let dataDir: string | undefined;
	try {
		dataDir = resolveDataDir({
			env: { ...options.env },
			platform: options.platform,
		});
	} catch {
		dataDir = undefined;
	}
	const view = await (
		options.openView ??
		(() =>
			openDeviceView({
				harnessId: HARNESS_NAME,
				env: options.env,
				platform: options.platform,
			}))
	)().catch(() => undefined);
	if (view) {
		store = true;
		try {
			sessions = sessionChecks(view, now, alive, exeReplaced);
		} finally {
			view.close();
		}
	}
	if (dataDir) recentExits = recentWatchExits(dataDir, now);
	const base: Omit<DoctorReport, "problems"> = {
		checkedAt: now,
		binary: {
			name: "collab-claude",
			version: CLI_VERSION,
			platform: options.platform,
			arch: process.arch,
		},
		plugins: findPluginInstalls(configDir, home, options.platform),
		pluginList: shortPath(
			join(configDir, "plugins", "installed_plugins.json"),
			home,
		),
		claudeCode: {
			installed: (options.claudeVersion ?? installedClaudeVersion)() ?? null,
			minimum: MIN_TEXT,
		},
		hooksDisabled: hooksDisabledIn(configDir),
		watchDisabledHere: options.env[WATCH_ENV] === "0",
		store,
		sessions,
		recentExits,
	};
	return { ...base, problems: problemsOf(base) };
}

function yes(v: boolean): string {
	return v ? "yes" : "NO";
}

function sessionLine(s: SessionCheck, now: number): string {
	const parts = [
		`registered ${s.registeredMinutesAgo} min ago`,
		s.claudeRunning === undefined
			? "Claude Code process unknown"
			: s.claudeRunning
				? `Claude Code running${s.claudeUpdatedSinceStart ? " (updated on disk since it started)" : ""}`
				: "Claude Code process gone",
		`watcher ${s.watcher}`,
	];
	if (s.watcher !== "active" && s.lastExit) {
		const ago = Math.max(0, Math.round((now - s.lastExit.at) / 60_000));
		parts.push(
			`last ended: ${s.lastExit.reason}${s.lastExit.claudeCode ? ` (Claude Code ${s.lastExit.claudeCode})` : ""} ${ago} min ago after ${Math.round(s.lastExit.ranMs / 1000)} s`,
		);
	}
	return `  - session ${s.session} (instance ${s.instance}): ${parts.join("; ")}`;
}

export function doctorText(r: DoctorReport): string[] {
	const lines = [
		"collab-claude doctor (read-only; no message content, names or secrets)",
		`Binary:       ${r.binary.name} ${r.binary.version} (${r.binary.platform}-${r.binary.arch})`,
	];
	if (r.plugins.length === 0) {
		lines.push(`Plugin:       not found in ${r.pluginList}`);
	}
	for (const i of r.plugins) {
		lines.push(
			`Plugin:       ${i.id} ${i.version ?? "?"}${i.scope ? ` (${i.scope})` : ""} at ${i.path}`,
			`  hooks.json: ${i.hooks.readable ? `watcher at SessionStart ${yes(i.hooks.sessionStartWatcher)}, at Stop ${yes(i.hooks.stopWatcher)}, prompt hook ${yes(i.hooks.promptHook)}` : "NOT READABLE"}; binary ${i.binary ? "present" : "MISSING"}`,
		);
	}
	lines.push(
		`Claude Code:  ${r.claudeCode.installed ?? "unknown (claude --version failed)"} installed; the watcher needs ${r.claudeCode.minimum} or newer`,
		`Hooks:        ${r.hooksDisabled === true ? "DISABLED (disableAllHooks)" : r.hooksDisabled === false ? "enabled in the user settings" : "user settings not readable"}`,
		`COLLAB_WATCH: ${r.watchDisabledHere ? "0 here (watcher off where Claude Code inherits it)" : "not 0 here"}`,
		`Device store: ${r.store ? "present" : "none"}`,
		`Sessions:     ${r.sessions.length} registered Claude Code session${r.sessions.length === 1 ? "" : "s"}`,
		...r.sessions.map((s) => sessionLine(s, r.checkedAt)),
		`Watcher log (24 h): ${r.recentExits.length === 0 ? "no abnormal ends" : `${r.recentExits.length} abnormal end${r.recentExits.length === 1 ? "" : "s"}`}`,
		...r.recentExits.map((e) => `  ${e.at} ${e.reason} ${e.detail}`),
	);
	if (r.problems.length === 0) lines.push("Problems:     none found");
	else lines.push("Problems:", ...r.problems.map((p) => `  - ${p}`));
	return lines;
}

export const doctorCommand: Command = {
	name: "doctor",
	summary: "Check why idle Claude Code sessions might not be woken (read-only)",
	description: [
		"Checks the installed collab plugin and its hooks, the Claude Code version,",
		"the live Claude Code sessions of this device and whether each has a",
		"watcher, and recent abnormal watcher ends. Changes nothing (like every collab",
		"process it may upgrade the device store schema on open). The output has",
		"no message content, names or secrets and can be pasted to support.",
	].join("\n"),
	async run(ctx) {
		const report = await collectDoctorReport({
			env: ctx.env,
			platform: ctx.platform,
		});
		ctx.out.result(report, () => doctorText(report));
		return 0;
	},
};
