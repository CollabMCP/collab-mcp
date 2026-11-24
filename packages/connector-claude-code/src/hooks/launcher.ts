// A stable entry point for the status line. Plugins cannot set the status
// line, and `${CLAUDE_PLUGIN_ROOT}` changes with every plugin update (old
// versions are cleaned up), so the user's statusLine command points at
// `${CLAUDE_PLUGIN_DATA}/collab-claude` instead: a symlink (POSIX) or a
// `collab-claude-statusline.cmd` launcher (Windows) to the current
// version's binary, refreshed by the SessionStart hook. The data dir is kept
// across updates and removed on uninstall.

import {
	existsSync,
	mkdirSync,
	readFileSync,
	readlinkSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join } from "node:path";

export const LAUNCHER_NAME = "collab-claude";
export const WINDOWS_LAUNCHER_NAME = "collab-claude-statusline.cmd";
const MAX_PATH = 4096;

export type LauncherResult = "unchanged" | "updated" | "skipped";

function usablePath(value: string | undefined): string | undefined {
	if (!value || value.length > MAX_PATH || /[\0\r\n"%]/.test(value)) {
		return undefined;
	}
	return isAbsolute(value) ? value : undefined;
}

/** Where the launcher is for this platform, or undefined outside a plugin. */
export function statuslineLauncherPath(
	env: Readonly<Record<string, string | undefined>>,
	platform: string = process.platform,
): string | undefined {
	const data = usablePath(env.CLAUDE_PLUGIN_DATA);
	if (!data) return undefined;
	return join(
		data,
		platform === "win32" ? WINDOWS_LAUNCHER_NAME : LAUNCHER_NAME,
	);
}

/**
 * Points the launcher at the current plugin version's binary. Skipped
 * outside a plugin (no CLAUDE_PLUGIN_ROOT / CLAUDE_PLUGIN_DATA) or when the
 * binary is missing. Throws on I/O errors (callers log them).
 */
export function refreshStatuslineLauncher(
	env: Readonly<Record<string, string | undefined>>,
	platform: string = process.platform,
): LauncherResult {
	const root = usablePath(env.CLAUDE_PLUGIN_ROOT);
	const launcher = statuslineLauncherPath(env, platform);
	if (!root || !launcher) return "skipped";
	const win = platform === "win32";
	const binary = join(root, "runtime", `collab-claude${win ? ".exe" : ""}`);
	if (!existsSync(binary)) return "skipped";
	mkdirSync(dirname(launcher), { recursive: true, mode: 0o700 });
	const tmp = `${launcher}.${process.pid}.tmp`;
	if (win) {
		const body = `@"${binary}" %*\r\n`;
		try {
			if (readFileSync(launcher, "utf8") === body) return "unchanged";
		} catch {
			// Missing: write it.
		}
		writeFileSync(tmp, body, { flag: "w" });
		renameSync(tmp, launcher);
		return "updated";
	}
	try {
		if (readlinkSync(launcher) === binary) return "unchanged";
	} catch {
		// Missing or not a link: replace it.
	}
	rmSync(tmp, { force: true });
	symlinkSync(binary, tmp);
	renameSync(tmp, launcher);
	return "updated";
}

/**
 * The status line launcher of this plugin install for `account status`,
 * computed as the SessionStart hook does (from CLAUDE_PLUGIN_DATA in this
 * process's env).
 */
export function statuslineLine(
	pluginData: string | undefined,
	platform: string = process.platform,
): string {
	const path = statuslineLauncherPath(
		{ CLAUDE_PLUGIN_DATA: pluginData },
		platform,
	);
	if (!path) {
		return "Status line launcher: not available (not running as a Claude Code plugin)";
	}
	// Claude Code runs the status line through Git Bash on Windows, which
	// drops backslashes: show forward slashes there.
	const shown = platform === "win32" ? path.replaceAll("\\", "/") : path;
	const command = `"${shown}" statusline`;
	return `Status line launcher: ${shown} (statusLine command for ~/.claude/settings.json: ${JSON.stringify(command)})`;
}
