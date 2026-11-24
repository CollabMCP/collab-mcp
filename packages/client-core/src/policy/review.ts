// Full-result review files: before a result check prompt, the full result is
// written to an owner-only file so the user can inspect everything that
// "send" would send, not only the excerpts shown in the dialog.

import { createHash, randomBytes } from "node:crypto";
import {
	closeSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { PolicyError } from "./errors.ts";

/** Directory name below the device data dir. */
export const RESULT_REVIEW_DIR = "result-review";
/** Leftover review files older than this are removed on the next prompt. */
export const RESULT_REVIEW_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** Current short names, and the longer names of earlier versions. */
const FILE_NAME = /^(?:[0-9a-f]{8}|[0-9a-f]{16}-[0-9a-f]{16})\.txt$/;

export function sha256Hex(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

/** The per-device review directory (inside the 0700 data dir). */
export function resultReviewDir(dataDir: string): string {
	return join(dataDir, RESULT_REVIEW_DIR);
}

function ensurePrivateDir(dir: string, platform: NodeJS.Platform): void {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const st = lstatSync(dir);
	if (!st.isDirectory() || st.isSymbolicLink()) {
		throw new PolicyError("review_file_failed", "not a directory");
	}
	if (platform === "win32") return;
	if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
		throw new PolicyError(
			"review_file_failed",
			"directory owned by another user",
		);
	}
	if ((st.mode & 0o077) !== 0) {
		throw new PolicyError("review_file_failed", "directory is not owner-only");
	}
}

function pruneOld(dir: string, now: number): void {
	for (const name of readdirSync(dir)) {
		if (!FILE_NAME.test(name)) continue;
		const path = join(dir, name);
		try {
			const st = lstatSync(path);
			if (st.isFile() && now - st.mtimeMs > RESULT_REVIEW_MAX_AGE_MS) {
				rmSync(path, { force: true });
			}
		} catch {
			// Removed concurrently by another process.
		}
	}
}

/**
 * Writes `text` to a new 0600 file in `dir` (created 0700 if missing) and
 * returns its path. The name is short (8 random hex digits) so dialogs can
 * show the whole path. Never overwrites or follows an existing file.
 */
export function writeReviewFile(
	dir: string,
	text: string,
	options: {
		now?: number;
		platform?: NodeJS.Platform | undefined;
		/** File names to try (tests); random 8 hex digits by default. */
		randomName?: () => string;
	} = {},
): string {
	const randomName =
		options.randomName ?? (() => randomBytes(4).toString("hex"));
	try {
		ensurePrivateDir(dir, options.platform ?? process.platform);
		pruneOld(dir, options.now ?? Date.now());
		for (let attempt = 0; ; attempt++) {
			const path = join(dir, `${randomName()}.txt`);
			let fd: number;
			try {
				fd = openSync(path, "wx", 0o600);
			} catch (error) {
				const code = (error as NodeJS.ErrnoException)?.code;
				if (code === "EEXIST" && attempt < 8) continue;
				throw error;
			}
			try {
				writeFileSync(fd, text, "utf8");
			} finally {
				closeSync(fd);
			}
			return path;
		}
	} catch (error) {
		if (error instanceof PolicyError) throw error;
		throw new PolicyError(
			"review_file_failed",
			String((error as Error)?.message ?? error),
		);
	}
}

/**
 * Contact-supplied text for a review file: control characters other than
 * newline and tab, and format characters (bidi controls, zero-width), are written as visible escapes (`\u{1b}`), so viewing the
 * file in a terminal cannot run escape sequences. Nothing is dropped.
 */
export function visibleControls(text: string): string {
	return text.replace(
		/[^\P{Cc}\n\t]|\p{Cf}/gu,
		(c) => `\\u{${(c.codePointAt(0) ?? 0).toString(16)}}`,
	);
}

export function removeReviewFile(path: string): void {
	try {
		rmSync(path, { force: true });
	} catch {
		// Best effort; old files are pruned later.
	}
}
