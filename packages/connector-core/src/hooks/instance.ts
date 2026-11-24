// Finds the collab instance (MCP server) of the harness session a hook or
// status line process belongs to.
//
// The MCP server registers its instance under the session id it knows and,
// where the harness spawns one server per session, its harness pid (the
// harness process, its parent). A hook's session id can change while the MCP
// server keeps running (e.g. after clearing the conversation). Resolution
// order:
//   a. `session`: an instance registered with this session id;
//   b. `ancestor_pid`: walking this process's parents (Linux /proc, macOS
//      `ps`; skipped on Windows), the closest ancestor that is the harness
//      pid of a live instance (findInstanceByHarnessPid: the newest one);
//   c. `workspace`: the only live instance whose workspace folder contains
//      `cwd` (instances of another live harness process are left out; with
//      `workspace: "unbound"` only instances without a session id count).
// Only instances registered by the same harness (DeviceView.harnessId) are
// candidates for (b) and (c).
// On (b) or (c) a hook moves the new session id to that instance
// (`rebindHarnessSession`), so later hooks match by (a) again.

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import type { InstanceProfile } from "@collab-mcp/client-core";
import type { DeviceView } from "./store.ts";

export type InstanceMatch = "session" | "ancestor_pid" | "workspace";

export interface ResolvedInstance {
	instanceId: string;
	via: InstanceMatch;
}

/** Parents looked at at most (hook -> harness is one step in exec form). */
export const MAX_ANCESTOR_DEPTH = 8;
const PS_TIMEOUT_MS = 500;

/** Parent pid of `pid`, or undefined when unknown or unsupported. */
export function parentPidOf(
	pid: number,
	platform: string = process.platform,
): number | undefined {
	try {
		let ppid: number;
		if (platform === "linux") {
			// "<pid> (<comm>) <state> <ppid> ..."; comm may contain spaces or ")".
			const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
			const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
			ppid = Number(rest[1]);
		} else if (platform === "darwin") {
			const r = spawnSync("ps", ["-o", "ppid=", "-p", String(pid)], {
				encoding: "utf8",
				timeout: PS_TIMEOUT_MS,
				stdio: ["ignore", "pipe", "ignore"],
			});
			if (r.status !== 0) return undefined;
			ppid = Number((r.stdout ?? "").trim());
		} else {
			return undefined;
		}
		return Number.isSafeInteger(ppid) && ppid > 0 ? ppid : undefined;
	} catch {
		return undefined;
	}
}

/**
 * The short name of a process (Linux `/proc/<pid>/comm`, macOS the basename
 * of `ps -o comm=`), or undefined when unknown or unsupported.
 */
export function processNameOf(
	pid: number,
	platform: string = process.platform,
): string | undefined {
	if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
	try {
		let name: string;
		if (platform === "linux") {
			name = readFileSync(`/proc/${pid}/comm`, "utf8").trim();
		} else if (platform === "darwin") {
			const r = spawnSync("ps", ["-o", "comm=", "-p", String(pid)], {
				encoding: "utf8",
				timeout: PS_TIMEOUT_MS,
				stdio: ["ignore", "pipe", "ignore"],
			});
			if (r.status !== 0) return undefined;
			const full = (r.stdout ?? "").trim();
			name = full.slice(full.lastIndexOf("/") + 1);
		} else {
			return undefined;
		}
		return name.length > 0 && name.length <= 256 ? name : undefined;
	} catch {
		return undefined;
	}
}

/**
 * What identifies a running process across pid reuse: on Linux its start
 * time in clock ticks since boot (`/proc/<pid>/stat` field 22) and whether
 * it is a zombie. `alive: false` when the process does not exist; undefined
 * where the platform has no cheap lookup (callers then use `kill(pid, 0)`).
 */
export function processIdentityOf(
	pid: number,
	platform: string = process.platform,
): { alive: boolean; start?: string } | undefined {
	if (platform !== "linux") return undefined;
	if (!Number.isSafeInteger(pid) || pid <= 0) return { alive: false };
	let stat: string;
	try {
		stat = readFileSync(`/proc/${pid}/stat`, "utf8");
	} catch (error) {
		const code = (error as { code?: string }).code;
		return code === "ENOENT" || code === "ESRCH" ? { alive: false } : undefined;
	}
	// "<pid> (<comm>) <state> <ppid> ..."; comm may contain spaces or ")".
	const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
	// A zombie has exited; only its parent has not collected it yet.
	if (rest[0] === "Z" || rest[0] === "X") return { alive: false };
	const start = rest[19];
	return start && /^[0-9]{1,20}$/.test(start)
		? { alive: true, start }
		: { alive: true };
}

/**
 * This process's ancestors, closest first, starting with the parent. Empty
 * where the platform has no cheap lookup (Windows).
 */
export function ancestorPids(
	options: { platform?: string; start?: number; maxDepth?: number } = {},
): number[] {
	const platform = options.platform ?? process.platform;
	if (platform !== "linux" && platform !== "darwin") return [];
	const out: number[] = [];
	let pid: number | undefined = options.start ?? process.ppid;
	const depth = options.maxDepth ?? MAX_ANCESTOR_DEPTH;
	while (pid !== undefined && pid > 1 && out.length < depth) {
		if (out.includes(pid)) break;
		out.push(pid);
		pid = parentPidOf(pid, platform);
	}
	return out;
}

function sep(path: string): string {
	return path.includes("\\") && !path.includes("/") ? "\\" : "/";
}

/** True when `dir` is `folder` or inside it. */
export function folderContains(folder: string, dir: string): boolean {
	if (dir === folder) return true;
	const s = sep(folder);
	const base = folder.endsWith(s) ? folder : `${folder}${s}`;
	return dir.startsWith(base);
}

export interface ResolveInput {
	harnessSessionId?: string | undefined;
	workspace?: string | undefined;
}

export interface ResolveOptions {
	/** Ancestor pids, closest first (default `ancestorPids()`). */
	ancestors?: () => readonly number[];
	/**
	 * Match by session id only. For a brand-new session (SessionStart with
	 * source "startup") the MCP server registers under that very id, so a
	 * fallback could only find another session's instance.
	 */
	sessionOnly?: boolean;
	/**
	 * Pid ancestry (b): on by default. Off for harnesses whose hooks do not
	 * descend from the process that started the MCP server.
	 */
	ancestry?: boolean;
	/**
	 * Workspace fallback (c): "any" (default) live instance, only "unbound"
	 * ones (no session id yet: never moves another session's binding), or
	 * "none".
	 */
	workspace?: "any" | "unbound" | "none";
	/**
	 * Pid ancestry also needs the workspace to match (one harness process
	 * runs a server per project folder, all with the same harness pid).
	 */
	ancestryNeedsWorkspace?: boolean;
}

/**
 * Resolves the instance without writing anything (see the file comment).
 * Undefined without a session id or when nothing matches unambiguously.
 */
export function findHookInstance(
	view: DeviceView,
	input: ResolveInput,
	options: ResolveOptions = {},
): ResolvedInstance | undefined {
	const sid = input.harnessSessionId;
	if (!sid) return undefined;
	const bySession = view.dispatcher.findInstanceByHarnessSession(sid);
	if (bySession) return { instanceId: bySession.instanceId, via: "session" };
	if (options.sessionOnly) return undefined;

	const live: InstanceProfile[] = view.dispatcher
		.listInstances()
		.filter((i) => i.harness === view.harnessId);
	let ancestors: readonly number[] = [];
	if (options.ancestry !== false) {
		try {
			ancestors = (options.ancestors ?? (() => ancestorPids()))();
		} catch {
			ancestors = [];
		}
	}
	const liveIds = new Set(live.map((i) => i.instanceId));
	const cwdNow = input.workspace;
	if (options.ancestryNeedsWorkspace) {
		for (const pid of ancestors) {
			const mine = live.filter(
				(i) =>
					i.harnessPid === pid &&
					cwdNow !== undefined &&
					i.workspace.folders.some((f) => folderContains(f, cwdNow)),
			);
			if (mine.length === 1 && mine[0]) {
				return { instanceId: mine[0].instanceId, via: "ancestor_pid" };
			}
			if (mine.length > 1) return undefined;
		}
	}
	for (const pid of options.ancestryNeedsWorkspace ? [] : ancestors) {
		// The newest registration of that harness process (an MCP server
		// restarted by the same harness process registers a new instance).
		const owner = view.dispatcher.findInstanceByHarnessPid(pid);
		if (owner && liveIds.has(owner.instanceId)) {
			return { instanceId: owner.instanceId, via: "ancestor_pid" };
		}
	}

	const cwd = input.workspace;
	const mode = options.workspace ?? "any";
	if (!cwd || mode === "none") return undefined;
	const candidates = live.filter(
		(i) =>
			(mode === "any" || !i.harnessSessionId) &&
			// Another live harness process's instance is never ours.
			!(
				ancestors.length > 0 &&
				i.harnessPid !== null &&
				!ancestors.includes(i.harnessPid)
			) &&
			i.workspace.folders.some((f) => folderContains(f, cwd)),
	);
	if (candidates.length === 1 && candidates[0]) {
		return { instanceId: candidates[0].instanceId, via: "workspace" };
	}
	return undefined;
}

/**
 * `findHookInstance`, then moves the hook's session id to an instance found
 * by pid or workspace. A failed rebind still returns the instance.
 */
export function resolveHookInstance(
	view: DeviceView,
	input: ResolveInput,
	options: ResolveOptions & {
		onRebindError?: (error: unknown) => void;
	} = {},
): ResolvedInstance | undefined {
	const found = findHookInstance(view, input, options);
	if (!found || found.via === "session" || !input.harnessSessionId) {
		return found;
	}
	try {
		view.dispatcher.rebindHarnessSession(
			found.instanceId,
			input.harnessSessionId,
		);
	} catch (error) {
		options.onRebindError?.(error);
	}
	return found;
}
