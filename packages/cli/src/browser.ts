// Opens the login page in the user's browser. Always a direct process spawn
// with an argument vector (like execFile), never a shell string. The URL is
// checked first (only http and https URLs made of URL characters are opened)
// and then normalized: every character outside a strict safe set is
// percent-encoded, so a launcher that re-parses the URL (PowerShell, cmd
// built-ins) never sees "$", "'", "(", ")", "!", ",", ";" or "*".

import { spawn } from "node:child_process";
import { accessSync, constants, readFileSync } from "node:fs";
import { delimiter, join } from "node:path";

export interface BrowserCommand {
	file: string;
	args: string[];
	/** Pass the arguments to the Windows process as they are (cmd.exe). */
	verbatim?: boolean;
}

/** Characters allowed in a URL we accept at all (RFC 3986 plus "%"). */
const URL_CHARS = /^[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+$/;

/** Characters `safeUrl` leaves as they are; everything else is percent-encoded. */
const SAFE_CHAR = /^[A-Za-z0-9\-._~:/?#[\]@&=+%]$/;

/** True for an absolute http(s) URL without spaces, quotes or control characters. */
export function isOpenableUrl(url: string): boolean {
	if (!URL_CHARS.test(url)) return false;
	try {
		const u = new URL(url);
		return u.protocol === "https:" || u.protocol === "http:";
	} catch {
		return false;
	}
}

/**
 * The URL as handed to a launcher: normalized by the URL parser, then every
 * character outside `A-Za-z0-9-._~:/?#[]@&=+%` percent-encoded (a "%" that
 * does not start an escape becomes "%25"). Browsers and servers treat the
 * encoded forms the same. Undefined when the URL is not openable.
 */
export function safeUrl(url: string): string | undefined {
	if (!isOpenableUrl(url)) return undefined;
	const href = new URL(url).href;
	let out = "";
	for (let i = 0; i < href.length; i++) {
		const c = href.charAt(i);
		if (c === "%") {
			out += /^[0-9A-Fa-f]{2}$/.test(href.slice(i + 1, i + 3)) ? c : "%25";
		} else if (SAFE_CHAR.test(c)) {
			out += c;
		} else {
			// Only ASCII remains after isOpenableUrl and the URL parser.
			out += `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`;
		}
	}
	return isOpenableUrl(out) ? out : undefined;
}

/**
 * Escapes a URL for cmd.exe's `start`: every cmd metacharacter gets a caret,
 * so "&" in the query does not end the command. The URL has no spaces or
 * quotes (isOpenableUrl), so it reaches cmd.exe as one unquoted word.
 */
export function escapeForCmd(url: string): string {
	return url.replace(/[&|<>^()%!]/g, (c) => `^${c}`);
}

export interface BrowserEnv {
	platform: string;
	env: Readonly<Record<string, string | undefined>>;
	/** Whether an executable exists on PATH (injected in tests). */
	hasCommand?: (name: string) => boolean;
	/** Whether this Linux is WSL (injected in tests). */
	isWsl?: boolean;
	/** Whether a file exists and is executable (injected in tests). */
	isExecutable?: (path: string) => boolean;
}

/** rundll32 of the Windows host as seen from WSL (default mount point). */
export const WSL_RUNDLL32 = "/mnt/c/Windows/System32/rundll32.exe";

/** The Windows URL protocol handler: takes the URL as one argument, no cmd parsing. */
const URL_HANDLER = "url.dll,FileProtocolHandler";

function executable(path: string): boolean {
	try {
		accessSync(path, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

function onPath(
	name: string,
	env: Readonly<Record<string, string | undefined>>,
): boolean {
	for (const dir of (env.PATH ?? "").split(delimiter)) {
		if (dir === "") continue;
		if (executable(join(dir, name))) return true;
	}
	return false;
}

function detectWsl(env: Readonly<Record<string, string | undefined>>): boolean {
	if (env.WSL_DISTRO_NAME || env.WSL_INTEROP) return true;
	try {
		return /microsoft/i.test(readFileSync("/proc/version", "utf8"));
	} catch {
		return false;
	}
}

/** rundll32.exe in the Windows system directory (SystemRoot when it is a plain path). */
function windowsRundll32(
	env: Readonly<Record<string, string | undefined>>,
): string {
	const root = env.SystemRoot ?? env.SYSTEMROOT;
	if (root && /^[A-Za-z]:\\[A-Za-z0-9 _.\\-]*$/.test(root)) {
		return `${root.replace(/\\+$/, "")}\\System32\\rundll32.exe`;
	}
	return "C:\\Windows\\System32\\rundll32.exe";
}

/**
 * The launcher for this platform, or undefined when there is none. The URL
 * argument is `safeUrl(url)`. Windows and WSL use `rundll32.exe
 * url.dll,FileProtocolHandler <url>` by absolute path (never wslview, never
 * a PowerShell parse); WSL falls back to `cmd.exe /d /c start` with cmd
 * escaping when the Windows system directory is not mounted at /mnt/c.
 */
export function browserCommand(
	rawUrl: string,
	where: BrowserEnv,
): BrowserCommand | undefined {
	const url = safeUrl(rawUrl);
	if (url === undefined) return undefined;
	const has = where.hasCommand ?? ((name: string) => onPath(name, where.env));
	const isExec = where.isExecutable ?? executable;
	switch (where.platform) {
		case "darwin":
			return { file: "open", args: [url] };
		case "win32":
			return { file: windowsRundll32(where.env), args: [URL_HANDLER, url] };
		default: {
			if (where.isWsl ?? (where.platform === "linux" && detectWsl(where.env))) {
				if (isExec(WSL_RUNDLL32)) {
					return { file: WSL_RUNDLL32, args: [URL_HANDLER, url] };
				}
				if (has("cmd.exe")) {
					return {
						file: "cmd.exe",
						args: ["/d", "/c", "start", escapeForCmd(url)],
					};
				}
			}
			if (has("xdg-open")) return { file: "xdg-open", args: [url] };
			return undefined;
		}
	}
}

/**
 * Starts the browser; resolves false when no launcher exists or it could not
 * be started. The launcher runs detached, so it outlives the CLI and is never
 * killed with it (xdg-open may become the browser process itself).
 */
export function openBrowser(url: string, where: BrowserEnv): Promise<boolean> {
	const command = browserCommand(url, where);
	if (!command) return Promise.resolve(false);
	return new Promise((resolve) => {
		try {
			const child = spawn(command.file, command.args, {
				detached: true,
				stdio: "ignore",
				windowsHide: true,
				windowsVerbatimArguments: command.verbatim === true,
			});
			child.once("error", () => resolve(false));
			child.once("spawn", () => resolve(true));
			child.unref();
		} catch {
			resolve(false);
		}
	});
}
