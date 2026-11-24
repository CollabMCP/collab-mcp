import {
	closeSync,
	constants,
	fchmodSync,
	fstatSync,
	lstatSync,
	openSync,
	renameSync,
	unlinkSync,
	writeSync,
} from "node:fs";
import { join } from "node:path";
import {
	allowInsecureDir,
	ensureDataDir,
	resolveDataDir,
} from "@collab-mcp/client-core";

export const HOOK_LOG_FILE = "hook-errors.log";
/** The log is rotated (one previous file kept) beyond this size. */
export const HOOK_LOG_MAX_BYTES = 256 * 1024;
/** A rotation lock older than this is considered abandoned. */
const STALE_LOCK_MS = 10_000;
const MAX_FIELD_LENGTH = 100;
const CODE_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;

export interface HookLogOptions {
	env?: Readonly<Record<string, string | undefined>>;
	platform?: string;
	/** Explicit directory (tests). Default: the device data dir. */
	dir?: string;
	now?: () => Date;
}

export interface HookLogEntry {
	event: string;
	code: string;
	detail?: string;
}

function clean(text: string): string {
	// One line, printable ASCII only, bounded.
	return text
		.replace(/[^\x20-\x7e]+/g, " ")
		.trim()
		.slice(0, MAX_FIELD_LENGTH);
}

function safeCode(value: unknown): string | undefined {
	return typeof value === "string" && CODE_PATTERN.test(value)
		? value
		: undefined;
}

/**
 * Describes an error for the log by its name and code only. Messages are
 * never logged: errors from adapters, handlers, JSON parsers, Zod or SQLite
 * may quote payload or prompt text. Command line errors add their stable
 * `reason` (e.g. `unknown_flag`).
 */
export function describeError(error: unknown): {
	code: string;
	detail: string;
} {
	if (error instanceof Error) {
		const e = error as { code?: unknown; reason?: unknown };
		const name = safeCode(error.name) ?? "Error";
		const code = safeCode(e.code) ?? name;
		return { code, detail: safeCode(e.reason) ?? name };
	}
	return { code: "error", detail: typeof error };
}

function isOwnerOnly(mode: number): boolean {
	return (mode & 0o077) === 0;
}

/**
 * Rotates the log when it is over the size cap. Only the holder of the
 * O_EXCL lock file renames; everyone else just appends (to the old or the
 * new file, both fine). The rename is atomic, so concurrent rotations never
 * lose the current file.
 */
function rotateIfNeeded(path: string, noFollow: number): void {
	let st: ReturnType<typeof lstatSync>;
	try {
		st = lstatSync(path);
	} catch {
		return;
	}
	if (!st.isFile() || st.size <= HOOK_LOG_MAX_BYTES) return;
	const lockPath = `${path}.lock`;
	const lockFlags =
		constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow;
	let lock: number;
	try {
		lock = openSync(lockPath, lockFlags, 0o600);
	} catch (error) {
		if ((error as { code?: unknown }).code !== "EEXIST") return;
		try {
			const lockSt = lstatSync(lockPath);
			if (!lockSt.isFile()) return;
			if (Date.now() - lockSt.mtimeMs < STALE_LOCK_MS) return;
			unlinkSync(lockPath);
			lock = openSync(lockPath, lockFlags, 0o600);
		} catch {
			// Someone else rotates right now.
			return;
		}
	}
	try {
		// Re-check under the lock: another process may have rotated already.
		const now = lstatSync(path);
		if (now.isFile() && now.size > HOOK_LOG_MAX_BYTES) {
			renameSync(path, `${path}.1`);
		}
	} catch {
		// Tolerated: a concurrent rotation removed the file.
	} finally {
		closeSync(lock);
		try {
			unlinkSync(lockPath);
		} catch {
			// Best effort.
		}
	}
}

/**
 * Appends one line to `<data dir>/hook-errors.log`. Never throws: hooks must
 * not fail because logging failed. Nothing is written unless the data dir
 * passes the store's checks (owner-only, unless COLLAB_ALLOW_INSECURE_DIR=1;
 * created 0700 when missing) and the log file is a regular file owned by us
 * with mode 0600 (tightened when we own it). The file is created 0600
 * without following symlinks.
 */
export function appendHookLog(
	entry: HookLogEntry,
	options: HookLogOptions = {},
): void {
	try {
		const env = { ...(options.env ?? process.env) };
		const platform = options.platform ?? process.platform;
		const configured =
			options.dir ??
			resolveDataDir({
				env,
				...(options.platform !== undefined ? { platform } : {}),
			});
		// Throws for an unsafe data dir: then nothing is logged.
		const dir = ensureDataDir(configured, { env, platform }).path;
		const path = join(dir, HOOK_LOG_FILE);
		const noFollow = constants.O_NOFOLLOW ?? 0;
		rotateIfNeeded(path, noFollow);
		const fd = openSync(
			path,
			constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | noFollow,
			0o600,
		);
		try {
			let st = fstatSync(fd);
			if (!st.isFile()) return;
			if (platform !== "win32") {
				const uid = process.getuid?.();
				if (uid !== undefined && st.uid !== uid) return;
				if (!isOwnerOnly(st.mode)) {
					try {
						fchmodSync(fd, 0o600);
					} catch {
						// Verified below.
					}
					st = fstatSync(fd);
					if (!isOwnerOnly(st.mode) && !allowInsecureDir(env)) return;
				}
			}
			const when = (options.now?.() ?? new Date()).toISOString();
			const detail = entry.detail ? ` ${clean(entry.detail)}` : "";
			writeSync(
				fd,
				`${when} ${clean(entry.event)} ${clean(entry.code)}${detail}\n`,
			);
		} finally {
			closeSync(fd);
		}
	} catch {
		// Logging is best effort.
	}
}
