// What a Codex tool call tells the collab server in its `_meta` (Codex
// 0.170, codex-rs/core/src/mcp_tool_call.rs and codex-mcp/src/
// sandbox_metadata.rs; checked against the source, not a documented
// contract):
// - `threadId`, `sessionId`: the thread of the call and the root session
//   (subagent threads share the root's session id; hooks see the session id).
// - `codex/sandbox-state` (only for servers that declare the experimental
//   capability of that name): the active permission profile of the thread.
// - `codex/sandbox-launcher.codexExecutable`: the Codex CLI on this host.
// - `x-codex-turn-metadata.auto_review_enabled`: approvals go to a reviewer
//   model instead of the user.
// Hook calls (mcp_tool hooks) carry only `threadId`.
//
// Everything here is untrusted input: unexpected shapes mean "unknown", and
// unknown protection means dialogs stay off (fail closed).

import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
	type CallMeta,
	type CallSession,
	cleanEnvValue,
} from "@collab-mcp/connector-core";

export const SANDBOX_STATE_CAPABILITY = "codex/sandbox-state";
export const SANDBOX_LAUNCHER_META = "codex/sandbox-launcher";
export const TURN_METADATA = "x-codex-turn-metadata";

function str(value: unknown, max = 256): string | undefined {
	return typeof value === "string" ? cleanEnvValue(value, max) : undefined;
}

function obj(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

/**
 * A model's tool call (Codex adds the session and call ids); hook calls
 * carry only `threadId` and say nothing about the sandbox.
 */
export function isModelCall(meta: CallMeta): boolean {
	return str(meta?.sessionId) !== undefined && str(meta?.callId) !== undefined;
}

/** The call's session: the root session id; primary when it is the root thread. */
export function callSessionOf(meta: CallMeta): CallSession | undefined {
	const sessionId = str(meta?.sessionId);
	if (!sessionId) return undefined;
	const threadId = str(meta?.threadId);
	return {
		sessionId,
		primary: threadId === undefined || threadId === sessionId,
	};
}

/** The Codex CLI the call came from, when Codex says where it is. */
export function codexExecutableOf(meta: CallMeta): string | undefined {
	const exe = str(obj(meta?.[SANDBOX_LAUNCHER_META])?.codexExecutable, 4096);
	return exe && isAbsolute(exe) ? exe : undefined;
}

/** An absolute local path from a profile entry (plain path or file URI). */
function entryPath(value: unknown): string | undefined {
	const raw = str(value, 4096);
	if (!raw) return undefined;
	let path = raw;
	if (raw.startsWith("file:")) {
		try {
			path = fileURLToPath(raw);
		} catch {
			return undefined;
		}
	}
	return isAbsolute(path) ? resolve(path) : undefined;
}

/** `dir` is `ancestor` or inside it (case-insensitive where the OS is). */
function within(ancestor: string, dir: string, platform: string): boolean {
	const fold = platform === "darwin" || platform === "win32";
	const a = fold ? ancestor.toLowerCase() : ancestor;
	const d = fold ? dir.toLowerCase() : dir;
	if (d === a) return true;
	const base = a.endsWith(sep) ? a : `${a}${sep}`;
	return d.startsWith(base);
}

interface Entry {
	path: string;
	access: "read" | "write" | "deny";
}

/** Folders of the special paths that can grant access; undefined: unknown. */
function specialPath(
	value: Record<string, unknown> | undefined,
	cwd: string | undefined,
): string | null | undefined {
	switch (value?.kind) {
		case "root":
			return sep;
		// Platform folders (system libraries): never the data dir.
		case "minimal":
			return null;
		case "slash_tmp":
			return "/tmp";
		case "tmpdir": {
			// Codex's TMPDIR, which it also passes to this server; unset: the
			// system default (checked like any other writable folder).
			const tmp = process.env.TMPDIR;
			return tmp && isAbsolute(tmp) ? resolve(tmp) : resolve(tmpdir());
		}
		case "project_roots":
		case "current_working_directory": {
			if (!cwd) return undefined;
			const sub = value.subpath;
			if (sub === undefined) return cwd;
			const s = str(sub, 4096);
			return s && !isAbsolute(s) ? resolve(cwd, s) : undefined;
		}
		default:
			return undefined;
	}
}

/**
 * The entries as paths. Undefined when any entry that grants access cannot
 * be placed (an unknown special path, a read or write glob): it could reach
 * into the data dir, so nothing can be confirmed. Deny globs are left out:
 * Codex matches them once when a command starts, so files created later
 * (dialog review files, new database files) would not be covered.
 */
function entriesOf(
	fileSystem: Record<string, unknown>,
	cwd: string | undefined,
): Entry[] | undefined {
	const list = fileSystem.entries;
	if (!Array.isArray(list)) return undefined;
	const out: Entry[] = [];
	for (const raw of list) {
		const e = obj(raw);
		const access = e?.access;
		if (access !== "read" && access !== "write" && access !== "deny") {
			return undefined;
		}
		const p = obj(e?.path);
		let path: string | null | undefined;
		if (p?.type === "path") path = entryPath(p.path);
		else if (p?.type === "special") path = specialPath(obj(p.value), cwd);
		else if (p?.type === "glob_pattern" && access === "deny") continue;
		else path = undefined;
		if (path === null) continue;
		if (path === undefined) {
			if (access === "deny") continue;
			return undefined;
		}
		out.push({ path, access });
	}
	return out;
}

const FIX =
	'run "collab-codex install" in your own terminal (it adds a Codex permission profile that denies the agent the collab data folder), then restart Codex';

/**
 * Undefined when the thread's sandbox denies the agent reading the collab
 * data dir and no reviewer model answers approvals, otherwise why dialogs
 * must stay off. A plain path deny entry must cover the data dir (the most
 * specific covering entry wins, deny over read or write on a tie) and no
 * read or write entry may reach into it.
 */
export function dataDirProtection(
	meta: CallMeta,
	dataDir: string,
	platform: string = process.platform,
): string | undefined {
	if (platform === "win32") {
		return `collab has not verified the Codex sandbox on Windows, so dialogs stay off there; use Codex on macOS, Linux or WSL2 for task approvals`;
	}
	const turn = obj(meta?.[TURN_METADATA]);
	if (turn?.auto_review_enabled !== false) {
		return turn?.auto_review_enabled === true
			? 'Codex routes approvals to a reviewer model (approvals_reviewer = "auto_review"), which could answer collab dialogs; set approvals_reviewer = "user"'
			: "Codex did not say who reviews approvals for this call; update Codex";
	}
	const state = obj(meta?.[SANDBOX_STATE_CAPABILITY]);
	if (!state) {
		return `Codex did not report its sandbox for this call, so collab cannot confirm the agent cannot read the collab data folder; update Codex and ${FIX}`;
	}
	const profile = obj(state.permissionProfile);
	if (profile?.type === "disabled") {
		return `the Codex sandbox is off (full access), so the agent can read the collab data folder; use a sandboxed mode and ${FIX}`;
	}
	if (profile?.type !== "managed") {
		return `Codex reports a sandbox collab cannot check, so it cannot confirm the agent cannot read the collab data folder; ${FIX}`;
	}
	const fileSystem = obj(profile.file_system);
	if (fileSystem?.type !== "restricted") {
		return `the Codex permission profile lets the agent read every file, including the collab data folder; ${FIX}`;
	}
	const entries = entriesOf(fileSystem, entryPath(state.sandboxCwd));
	if (!entries) {
		return `the Codex permission profile has rules collab cannot check against the collab data folder; ${FIX}`;
	}
	const targets = new Set([resolve(dataDir)]);
	try {
		targets.add(realpathSync(dataDir));
	} catch {
		// not there yet: the configured path is what counts
	}
	for (const target of targets) {
		const inside = entries.filter(
			(e) =>
				e.access !== "deny" &&
				within(target, e.path, platform) &&
				e.path.length > target.length,
		);
		const covering = entries
			.filter((e) => within(e.path, target, platform))
			.sort((a, b) => b.path.length - a.path.length);
		const top = covering[0];
		const deniedHere =
			top !== undefined &&
			covering
				.filter((e) => e.path.length === top.path.length)
				.some((e) => e.access === "deny");
		if (!deniedHere || inside.length > 0) {
			return `the Codex permission profile does not deny the agent reading the collab data folder; ${FIX}`;
		}
	}
	return undefined;
}
