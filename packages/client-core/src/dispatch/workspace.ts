import { lstatSync, realpathSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";

/**
 * Checks whether a hinted file exists inside a workspace folder. Gets the
 * absolute folder and a relative path already normalized by
 * `normalizeHintPath` (`/`-separated, no `.`, `..` or empty segments).
 * Injected so tests need no real files.
 */
export type HintedFileExists = (
	folder: string,
	relativePath: string,
) => boolean;

/**
 * Default check: walks the path component by component under the realpath of
 * the folder with `lstat`. A symlink is only followed when its target stays
 * inside the folder; a missing component, an escaping symlink or any error
 * means "does not exist". Nothing is read.
 */
export const defaultHintedFileExists: HintedFileExists = (
	folder,
	relativePath,
) => {
	try {
		const root = realpathSync(folder);
		let current = root;
		for (const segment of relativePath.split("/")) {
			const next = join(current, segment);
			const stat = lstatSync(next);
			if (stat.isSymbolicLink()) {
				const target = realpathSync(next);
				if (!isInsideFolder(root, target)) return false;
				current = target;
			} else {
				current = next;
			}
		}
		return true;
	} catch {
		return false;
	}
};

/**
 * Normalizes a hinted file path (untrusted, from the sender). Only relative
 * paths are accepted: absolute paths (POSIX, Windows drive or UNC) return
 * null, as do paths with a `..` segment or a NUL. `\` counts as a separator;
 * empty and `.` segments are dropped. Returns `a/b/c` or null.
 */
export function normalizeHintPath(hint: string): string | null {
	if (typeof hint !== "string" || hint.length === 0 || hint.includes("\0")) {
		return null;
	}
	if (/^[\\/]/.test(hint) || /^[A-Za-z]:/.test(hint) || isAbsolute(hint)) {
		return null;
	}
	const segments: string[] = [];
	for (const segment of hint.split(/[\\/]+/)) {
		if (segment === "" || segment === ".") continue;
		if (segment === "..") return null;
		segments.push(segment);
	}
	return segments.length > 0 ? segments.join("/") : null;
}

/** At most this many hinted-file checks are made per item (all folders together). */
export const MAX_FILE_CHECKS_PER_ITEM = 200;

/** The usable hinted paths of an item: normalized, deduplicated, in order. */
export function hintPaths(filePaths: readonly string[] | undefined): string[] {
	const out: string[] = [];
	for (const p of filePaths ?? []) {
		const n = normalizeHintPath(p);
		if (n !== null && !out.includes(n)) out.push(n);
	}
	return out;
}

/**
 * Normalizes a git remote for comparison: drops the scheme, user info, port,
 * leading/trailing slashes and a trailing `.git`, and lowercases everything
 * (hosts like GitHub and GitLab treat paths case-insensitively; a false match
 * only affects ranking). `https://User@GitHub.com/Acme/api.git`,
 * `ssh://git@github.com:22/acme/api` and `git@github.com:acme/API.git` all
 * become `github.com/acme/api`. Local paths keep their path only. Returns
 * null for an empty or unusable value.
 */
export function normalizeGitRemote(remote: string): string | null {
	const s = remote.trim();
	if (s.length === 0) return null;
	let host = "";
	let path: string;
	const scheme = /^([a-z][a-z0-9+.-]*):\/\/(.*)$/i.exec(s);
	if (scheme) {
		const rest = scheme[2] ?? "";
		const slash = rest.indexOf("/");
		let authority = slash < 0 ? rest : rest.slice(0, slash);
		path = slash < 0 ? "" : rest.slice(slash + 1);
		const at = authority.lastIndexOf("@");
		if (at >= 0) authority = authority.slice(at + 1);
		host = authority.replace(/:[0-9]*$/, "");
		if ((scheme[1] ?? "").toLowerCase() === "file") host = "";
	} else {
		// scp-like `[user@]host:path`; a one-letter "host" is a Windows drive.
		const scp = /^(?:[^@/]+@)?([^:/\\]{2,}):(.*)$/.exec(s);
		if (scp) {
			host = scp[1] ?? "";
			path = scp[2] ?? "";
		} else {
			path = s;
		}
	}
	path = path
		.replace(/\\/g, "/")
		.replace(/\/+$/, "")
		.replace(/\.git$/i, "")
		.replace(/\/+$/, "")
		.replace(/^\/+/, "");
	if (path.length === 0) return null;
	return (host.length > 0 ? `${host}/${path}` : path).toLowerCase();
}

/** Resolves an absolute folder path; returns null for a relative or empty one. */
export function normalizeFolder(folder: string): string | null {
	if (typeof folder !== "string" || folder.length === 0) return null;
	if (!isAbsolute(folder)) return null;
	return resolve(folder);
}

/** True when `child` is `folder` itself or inside it (both absolute, resolved). */
export function isInsideFolder(folder: string, child: string): boolean {
	const rel = relative(folder, child);
	if (rel === "") return true;
	if (isAbsolute(rel)) return false;
	const first = rel.split(sep)[0];
	return first !== "..";
}

/**
 * Resolves a hinted file path against a workspace folder: the path is
 * normalized with `normalizeHintPath` (relative only, no `..`) and checked
 * with `exists`. Returns the absolute path when it exists, otherwise null.
 */
export function findHintedFile(
	folder: string,
	hintPath: string,
	exists: HintedFileExists = defaultHintedFileExists,
): string | null {
	const rel = normalizeHintPath(hintPath);
	if (rel === null) return null;
	return exists(folder, rel) ? join(folder, rel) : null;
}

export function folderName(folder: string): string {
	return basename(folder);
}
