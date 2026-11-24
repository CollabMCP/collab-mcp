import {
	chmodSync,
	closeSync,
	constants,
	lstatSync,
	openSync,
	type Stats,
} from "node:fs";
import type { InsecureHandler } from "./data-dir.ts";
import { StoreError } from "./errors.ts";

// Undefined on Windows; 0 keeps the flag expressions valid there.
const O_NOFOLLOW = constants.O_NOFOLLOW ?? 0;

function errorCode(error: unknown): string | undefined {
	const code = (error as { code?: unknown })?.code;
	return typeof code === "string" ? code : undefined;
}

export interface OwnerOnlyOptions {
	/** Create the file (0600, O_EXCL, never through a symlink) when missing. */
	create: boolean;
	platform: string;
	insecure: InsecureHandler;
}

function lstatOrUndefined(path: string): Stats | undefined {
	try {
		return lstatSync(path);
	} catch (error) {
		if (errorCode(error) === "ENOENT") return undefined;
		throw new StoreError(
			"data_dir_invalid",
			`cannot stat ${path}: ${errorCode(error) ?? String(error)}`,
		);
	}
}

/**
 * Makes sure a SQLite file in the (already checked) data dir is a regular
 * file, not a symlink, owned by the current user and owner-only. A file with
 * group/other access that we own is tightened and the result verified; when
 * chmod has no effect (filesystem without POSIX permissions) the insecure
 * handler decides. A missing file is created 0600 when `create` is set.
 *
 * These checks work on the path on purpose: the data dir and all its parents
 * were verified to be changeable only by us (or root), so nobody else can
 * swap the entries. Opening SQLite's own files with a separate descriptor is
 * not safe: closing it drops every POSIX lock the process holds on the file,
 * including SQLite's, which corrupts concurrent access.
 */
export function ensureOwnerOnlyFile(
	path: string,
	options: OwnerOnlyOptions,
): void {
	let st = lstatOrUndefined(path);
	if (!st) {
		if (!options.create) return;
		try {
			closeSync(
				openSync(
					path,
					constants.O_WRONLY |
						constants.O_CREAT |
						constants.O_EXCL |
						O_NOFOLLOW,
					0o600,
				),
			);
		} catch (error) {
			// Another process may have created it first; checked below.
			if (errorCode(error) !== "EEXIST") {
				throw new StoreError(
					"data_dir_invalid",
					`cannot create ${path}: ${errorCode(error) ?? String(error)}`,
				);
			}
		}
		st = lstatOrUndefined(path);
		if (!st) throw new StoreError("data_dir_invalid", `${path} vanished`);
	}
	if (st.isSymbolicLink()) {
		throw new StoreError("data_dir_invalid", `${path} is a symlink`);
	}
	if (!st.isFile()) {
		throw new StoreError("data_dir_invalid", `${path} is not a regular file`);
	}
	if (options.platform === "win32") return;
	const uid = process.getuid?.();
	if (uid !== undefined && st.uid !== uid) {
		throw new StoreError(
			"data_dir_invalid",
			`${path} is owned by another user`,
		);
	}
	if ((st.mode & 0o077) === 0) return;
	try {
		chmodSync(path, 0o600);
	} catch {
		// Verified below.
	}
	const after = lstatOrUndefined(path);
	if (!after || after.isSymbolicLink() || (after.mode & 0o077) !== 0) {
		options.insecure(
			`cannot make ${path} owner-only (filesystem without POSIX permissions?)`,
		);
	}
}
