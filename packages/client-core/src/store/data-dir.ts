import {
	chmodSync,
	lstatSync,
	mkdirSync,
	realpathSync,
	type Stats,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, posix, sep, win32 } from "node:path";
import { StoreError } from "./errors.ts";
import {
	type AclRunner,
	checkWindowsAcl,
	restrictWindowsAcl,
} from "./windows-acl.ts";

export const APP_DIR_NAME = "collaboratormcp";
export const DATA_DIR_ENV = "COLLAB_DATA_DIR";
/**
 * Set to "1" to accept a data dir (or store file) whose permissions cannot be
 * made owner-only, e.g. on a filesystem without POSIX permissions such as
 * /mnt/c on WSL. The store then reports a warning in its status.
 */
export const INSECURE_DIR_ENV = "COLLAB_ALLOW_INSECURE_DIR";

export interface DataDirOptions {
	/** Explicit directory (highest precedence; tests use temp dirs). */
	dataDir?: string;
	env?: Record<string, string | undefined>;
	platform?: string;
	homeDir?: string;
}

/**
 * Harness-neutral per-OS data directory. Precedence: explicit option, then
 * COLLAB_DATA_DIR, then the OS default:
 * - Linux (and WSL): $XDG_DATA_HOME/collaboratormcp or ~/.local/share/collaboratormcp
 * - macOS: ~/Library/Application Support/collaboratormcp
 * - Windows: %APPDATA%\collaboratormcp
 */
export function resolveDataDir(options: DataDirOptions = {}): string {
	const platform = options.platform ?? process.platform;
	const env = options.env ?? process.env;
	const path = platform === "win32" ? win32 : posix;
	const home = () => options.homeDir ?? homedir();

	if (options.dataDir !== undefined && options.dataDir !== "") {
		return path.resolve(options.dataDir);
	}
	const fromEnv = env[DATA_DIR_ENV];
	if (fromEnv !== undefined && fromEnv !== "") return path.resolve(fromEnv);

	if (platform === "win32") {
		const appData = env.APPDATA;
		const base =
			appData && win32.isAbsolute(appData)
				? appData
				: win32.join(home(), "AppData", "Roaming");
		return win32.join(base, APP_DIR_NAME);
	}
	if (platform === "darwin") {
		return posix.join(home(), "Library", "Application Support", APP_DIR_NAME);
	}
	// XDG spec: relative values are invalid and must be ignored.
	const xdg = env.XDG_DATA_HOME;
	const base =
		xdg && posix.isAbsolute(xdg) ? xdg : posix.join(home(), ".local", "share");
	return posix.join(base, APP_DIR_NAME);
}

export interface EnsureDataDirOptions {
	platform?: string;
	env?: Record<string, string | undefined>;
	homeDir?: string;
	/** Windows: runs icacls (tests only). */
	aclRunner?: AclRunner;
}

/**
 * Windows: a new data dir gets an owner-only ACL (inherited by everything
 * inside); every open checks that no broad group (Everyone, Users,
 * Authenticated Users) has access. See windows-acl.ts for the limits.
 */
function ensureWindowsAcl(
	path: string,
	created: boolean,
	options: EnsureDataDirOptions,
	env: Record<string, string | undefined>,
	warnings: string[],
	insecure: InsecureHandler,
): void {
	const acl = {
		env,
		...(options.aclRunner ? { runner: options.aclRunner } : {}),
	};
	if (created && !restrictWindowsAcl(path, acl)) {
		insecure(`cannot set an owner-only ACL on ${path}`);
	}
	const check = checkWindowsAcl(path, acl);
	if (check.status === "broad") {
		insecure(
			`${path} is accessible by ${check.principal} (expected an owner-only ACL; see the user guide)`,
		);
	} else if (check.status === "unknown") {
		warnings.push(`could not check the ACL of ${path} (icacls failed)`);
	}
}

export interface DataDirInfo {
	/**
	 * The real path of the data dir (no symlinks anywhere). Every later file
	 * operation must use this path, never the configured spelling.
	 */
	path: string;
	/** Problems accepted because COLLAB_ALLOW_INSECURE_DIR=1 is set. */
	warnings: string[];
}

/** True when the user accepted loose permissions (COLLAB_ALLOW_INSECURE_DIR=1). */
export function allowInsecureDir(
	env: Record<string, string | undefined> = process.env,
): boolean {
	return env[INSECURE_DIR_ENV] === "1";
}

/** Reports a permission problem: a warning when accepted, otherwise an error. */
export type InsecureHandler = (problem: string) => void;

export function insecureHandler(
	allow: boolean,
	warnings: string[],
): InsecureHandler {
	return (problem) => {
		if (allow) {
			warnings.push(problem);
			return;
		}
		throw new StoreError(
			"data_dir_invalid",
			`${problem}; set ${INSECURE_DIR_ENV}=1 to accept the risk`,
		);
	};
}

function errorCode(error: unknown): string | undefined {
	const code = (error as { code?: unknown })?.code;
	return typeof code === "string" ? code : undefined;
}

function tryRealpath(path: string): string | undefined {
	try {
		return realpathSync(path);
	} catch {
		return undefined;
	}
}

const STICKY = 0o1000;

/**
 * A parent directory is safe when only we or root can rename or replace its
 * entries: owned by us or root, and not writable by group or others unless
 * the sticky bit is set (like /tmp).
 */
function checkParent(
	path: string,
	st: Stats,
	uid: number | undefined,
	insecure: InsecureHandler,
): void {
	if (uid !== undefined && st.uid !== uid && st.uid !== 0) {
		throw new StoreError(
			"data_dir_invalid",
			`parent ${path} is owned by another user`,
		);
	}
	if ((st.mode & 0o022) !== 0 && (st.mode & STICKY) === 0) {
		insecure(`parent ${path} is writable by other users`);
	}
}

/**
 * Creates the data dir (0700) if needed and checks it, fail closed:
 * - the parent path is resolved once with realpath, and the result is what
 *   every later operation uses (returned as `path`);
 * - the data dir itself must not be a symlink and must be a directory owned
 *   by the current user (POSIX);
 * - every parent up to the home dir (or up to / for a dir outside home) must
 *   be owned by us or root and not group/other-writable unless sticky;
 * - an existing dir with group/other access is tightened to 0700 only when it
 *   passed these checks and is not group/other-writable; the new mode is
 *   verified, since some filesystems (e.g. /mnt/c on WSL) ignore chmod.
 * Permission problems throw `data_dir_invalid` unless COLLAB_ALLOW_INSECURE_DIR=1.
 */
export function ensureDataDir(
	dir: string,
	options: EnsureDataDirOptions = {},
): DataDirInfo {
	const platform = options.platform ?? process.platform;
	const env = options.env ?? process.env;
	const warnings: string[] = [];
	const insecure = insecureHandler(allowInsecureDir(env), warnings);

	let created = false;
	try {
		created = mkdirSync(dir, { recursive: true, mode: 0o700 }) !== undefined;
	} catch (error) {
		throw new StoreError(
			"data_dir_invalid",
			`cannot create: ${errorCode(error) ?? String(error)}`,
		);
	}
	const realParent = tryRealpath(dirname(dir));
	const name = basename(dir);
	if (!realParent || name === "" || name === "." || name === "..") {
		throw new StoreError("data_dir_invalid", "cannot resolve the path");
	}
	const path = join(realParent, name);
	let st: Stats;
	try {
		st = lstatSync(path);
	} catch (error) {
		throw new StoreError(
			"data_dir_invalid",
			`cannot stat: ${errorCode(error) ?? String(error)}`,
		);
	}
	if (st.isSymbolicLink()) {
		throw new StoreError(
			"data_dir_invalid",
			`${path} is a symlink; point ${DATA_DIR_ENV} at the real directory`,
		);
	}
	if (!st.isDirectory()) {
		throw new StoreError("data_dir_invalid", "not a directory");
	}
	if (platform === "win32") {
		ensureWindowsAcl(path, created, options, env, warnings, insecure);
		return { path, warnings };
	}

	const uid = process.getuid?.();
	if (uid !== undefined && st.uid !== uid) {
		throw new StoreError("data_dir_invalid", "owned by another user");
	}

	// Parents up to the trusted root: the home dir when inside it, else /.
	const home = tryRealpath(options.homeDir ?? homedir());
	const stopAt =
		home && home !== sep && path.startsWith(home + sep) ? home : undefined;
	for (let p = realParent; ; p = dirname(p)) {
		if (p === stopAt) break;
		checkParent(p, lstatSync(p), uid, insecure);
		if (dirname(p) === p) break;
	}

	if ((st.mode & 0o077) !== 0) {
		if ((st.mode & 0o022) !== 0 && !created) {
			// Someone else may already have planted files in it.
			insecure(`${path} is writable by other users (expected mode 0700)`);
		}
		try {
			chmodSync(path, 0o700);
		} catch {
			// Verified below.
		}
		if ((lstatSync(path).mode & 0o077) !== 0) {
			insecure(
				`cannot make ${path} owner-only (filesystem without POSIX permissions?)`,
			);
		}
	}
	return { path, warnings };
}
