import { randomBytes } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	fsyncSync,
	lstatSync,
	openSync,
	readSync,
	renameSync,
	unlinkSync,
	writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { assertKeyRef, WRAPPING_KEY_BYTES } from "./encoding.ts";
import { KeystoreError } from "./errors.ts";
import type { KeystoreBackend } from "./types.ts";

/** File name of the raw wrapping key with the given key reference. */
export function wrappingKeyFileName(keyRef: string): string {
	assertKeyRef(keyRef);
	return `wrapping-${keyRef}.key`;
}

/** Upper bound for files this module reads (keys and DPAPI blobs are small). */
const MAX_FILE = 16 * 1024;
// Undefined on Windows; 0 keeps the flag expressions valid there.
const O_NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const O_NONBLOCK = constants.O_NONBLOCK ?? 0;

function errorCode(error: unknown): string | undefined {
	const code = (error as { code?: unknown })?.code;
	return typeof code === "string" ? code : undefined;
}

/** ELOOP (Linux, macOS) or EMLINK (FreeBSD): O_NOFOLLOW hit a symlink. */
function isSymlinkError(error: unknown): boolean {
	const code = errorCode(error);
	return code === "ELOOP" || code === "EMLINK";
}

/**
 * fsync a directory so a rename in it survives power loss. Best effort: some
 * filesystems (and Windows) do not support it, which costs durability only.
 */
export function fsyncDir(
	dir: string,
	platform: string = process.platform,
): void {
	if (platform === "win32") return;
	let fd: number | undefined;
	try {
		fd = openSync(dir, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0));
		fsyncSync(fd);
	} catch {
		// Not supported here.
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

/**
 * Atomically replaces `path` with `data`, owner-only (0600 on POSIX): write a
 * fresh temp file next to it (O_EXCL, never through a symlink), fsync, rename
 * over the target, fsync the directory.
 */
export function writeSecretFile(
	path: string,
	data: Uint8Array,
	platform: string = process.platform,
): void {
	const tmp = `${path}.${randomBytes(8).toString("hex")}.tmp`;
	let fd: number | undefined;
	try {
		fd = openSync(
			tmp,
			constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | O_NOFOLLOW,
			0o600,
		);
		let offset = 0;
		while (offset < data.length) {
			offset += writeSync(fd, data, offset, data.length - offset);
		}
		fsyncSync(fd);
		closeSync(fd);
		fd = undefined;
		renameSync(tmp, path);
	} catch (error) {
		if (fd !== undefined) closeSync(fd);
		try {
			unlinkSync(tmp);
		} catch {
			// Temp file may not exist.
		}
		throw new KeystoreError(
			"store_failed",
			`could not write ${path}: ${errorCode(error) ?? String(error)}`,
		);
	}
	fsyncDir(dirname(path), platform);
}

/** Deletes a secret file; a missing file is not an error. */
export function removeSecretFile(path: string): void {
	try {
		unlinkSync(path);
	} catch (error) {
		if (errorCode(error) !== "ENOENT") {
			throw new KeystoreError(
				"store_failed",
				`could not remove ${path}: ${errorCode(error) ?? String(error)}`,
			);
		}
	}
}

/**
 * Reads a small secret file. Refuses symlinks and anything that is not a
 * regular file (a FIFO cannot block: it is opened non-blocking, then
 * rejected). On POSIX also refuses files that group or others can access, or
 * that belong to another user (fail closed).
 */
export function readSecretFile(
	path: string,
	platform: string = process.platform,
): Uint8Array {
	let fd: number;
	try {
		// Windows has no O_NOFOLLOW; check the link itself first.
		if (platform === "win32" && lstatSync(path).isSymbolicLink()) {
			throw new KeystoreError("key_invalid", `${path} is a symlink`);
		}
		fd = openSync(path, constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
	} catch (error) {
		if (error instanceof KeystoreError) throw error;
		if (isSymlinkError(error)) {
			throw new KeystoreError("key_invalid", `${path} is a symlink`);
		}
		if (errorCode(error) === "ENOENT") {
			throw new KeystoreError("key_missing", `no key file at ${path}`);
		}
		throw new KeystoreError(
			"key_missing",
			`cannot open ${path}: ${errorCode(error) ?? String(error)}`,
		);
	}
	try {
		const st = fstatSync(fd);
		if (!st.isFile()) {
			throw new KeystoreError("key_invalid", `${path} is not a regular file`);
		}
		if (platform !== "win32") {
			if ((st.mode & 0o077) !== 0) {
				throw new KeystoreError(
					"insecure_permissions",
					`${path} is accessible by other users; expected mode 0600`,
				);
			}
			const uid = process.getuid?.();
			if (uid !== undefined && st.uid !== uid) {
				throw new KeystoreError(
					"insecure_permissions",
					`${path} is owned by another user`,
				);
			}
		}
		if (st.size > MAX_FILE) {
			throw new KeystoreError("key_invalid", `${path} is too large`);
		}
		const buf = new Uint8Array(st.size);
		let offset = 0;
		while (offset < buf.length) {
			const n = readSync(fd, buf, offset, buf.length - offset, offset);
			if (n === 0) break;
			offset += n;
		}
		return buf.subarray(0, offset);
	} finally {
		closeSync(fd);
	}
}

/** Owner-only file `wrapping-<keyRef>.key` (raw 32 bytes) in the data dir. */
export function createFileBackend(
	dataDir: string,
	platform: string = process.platform,
): KeystoreBackend {
	const pathFor = (keyRef: string) =>
		join(dataDir, wrappingKeyFileName(keyRef));
	return {
		name: "file",
		kind: "file",
		available: async () => true,
		store: async (key, keyRef) => {
			writeSecretFile(pathFor(keyRef), key, platform);
		},
		load: async (keyRef) => {
			const path = pathFor(keyRef);
			const bytes = readSecretFile(path, platform);
			if (bytes.length !== WRAPPING_KEY_BYTES) {
				bytes.fill(0);
				throw new KeystoreError("key_invalid", `${path} has the wrong length`);
			}
			return bytes;
		},
		remove: async (keyRef) => {
			removeSecretFile(pathFor(keyRef));
		},
	};
}
