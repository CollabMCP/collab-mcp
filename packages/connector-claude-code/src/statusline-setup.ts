// `collab-claude statusline-setup [--remove]`: sets (or removes) the
// `statusLine` setting that runs this plugin's status line segment
// (`collab-claude statusline`, see statusline.ts). Plugins cannot set the
// status line; only settings can. Run by the installers.
//
// The command points at the stable launcher the SessionStart hook keeps in
// the plugin data dir (see hooks/launcher.ts), never into the plugin root,
// which changes with every update:
//   "<config dir>/plugins/data/<id>/collab-claude" statusline
// (`collab-claude-statusline.cmd` on Windows, written with forward slashes
// because Claude Code runs it through Git Bash, which drops backslashes).
//
// Only `statusLine` is touched, and only when it is absent or already ours:
// a different status line is never changed (install fails and prints the
// setting to merge by hand; remove leaves it and says so). File handling
// (symlinks, atomic write, unreadable files) is in settings-file.ts.

import { posix, win32 } from "node:path";
import { CliError, type Command, UsageError } from "@collab-mcp/cli";
import { LAUNCHER_NAME, WINDOWS_LAUNCHER_NAME } from "./hooks/launcher.ts";
import {
	claudeConfigDir,
	isObject,
	type Json,
	readSettings,
	resolveSettingsFile,
	writeSettings,
} from "./settings-file.ts";

/** The plugin's name in its marketplace (plugin.json `name`). */
export const PLUGIN_NAME = "collab";
export const DEFAULT_MARKETPLACE = "collab-local";
const MARKETPLACE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MAX_PATH = 4096;

/** Binary names whose `statusline` command is this plugin's segment. */
const OUR_NAMES: readonly string[] = [
	LAUNCHER_NAME,
	`${LAUNCHER_NAME}.exe`,
	WINDOWS_LAUNCHER_NAME,
];

/**
 * The plugin data dir name Claude Code uses: the plugin id with every
 * character other than a letter, digit, `_` or `-` replaced by `-`.
 */
export function pluginDataId(marketplace: string): string {
	return `${PLUGIN_NAME}@${marketplace}`.replace(/[^A-Za-z0-9_-]/g, "-");
}

export interface StatuslineTarget {
	/** The launcher the command runs (forward slashes on Windows). */
	launcher: string;
	/** The `statusLine.command` value. */
	command: string;
}

/**
 * The launcher and statusLine command for this platform: from
 * `CLAUDE_PLUGIN_DATA` when running as the plugin, otherwise
 * `<config dir>/plugins/data/<id>`. Throws when the path is not absolute or
 * holds a character the shell would interpret inside double quotes.
 */
export function statuslineTarget(
	env: Readonly<Record<string, string | undefined>>,
	platform: string,
	marketplace: string = DEFAULT_MARKETPLACE,
): StatuslineTarget {
	if (!MARKETPLACE_RE.test(marketplace)) {
		throw new UsageError(`invalid marketplace name: ${marketplace}`);
	}
	const win = platform === "win32";
	const path = win ? win32 : posix;
	const dataDir =
		env.CLAUDE_PLUGIN_DATA ||
		path.join(
			claudeConfigDir(env),
			"plugins",
			"data",
			pluginDataId(marketplace),
		);
	let launcher = path.join(
		dataDir,
		win ? WINDOWS_LAUNCHER_NAME : LAUNCHER_NAME,
	);
	if (win) launcher = launcher.replaceAll("\\", "/");
	if (
		launcher.length > MAX_PATH ||
		!path.isAbsolute(launcher) ||
		/[\0\r\n"$`%\\]/.test(launcher)
	) {
		throw new CliError(
			"statusline_path_unusable",
			`The status line launcher path is not usable in a shell command (${JSON.stringify(launcher)}); not changed.`,
		);
	}
	return { launcher, command: `"${launcher}" statusline` };
}

/**
 * Whether a statusLine setting runs this plugin's segment: a command
 * setting whose command is exactly one (optionally double-quoted) path to
 * one of our binaries or launchers followed by the `statusline` argument.
 * Anything else (a script that also calls us, another tool) is not ours.
 */
export function isOurStatusLine(value: unknown): boolean {
	if (!isObject(value) || value.type !== "command") return false;
	const command = value.command;
	if (typeof command !== "string") return false;
	const m = /^\s*(?:"([^"]+)"|([^\s"]+))\s+statusline\s*$/.exec(command);
	const file = m?.[1] ?? m?.[2];
	if (!file) return false;
	// A backslash separates directories only in a Windows path (drive letter
	// or UNC); elsewhere the shell treats it as an escape.
	const windows = /^(?:[A-Za-z]:[\\/]|\\\\)/.test(file);
	const name = file.split(windows ? /[\\/]/ : "/").pop() ?? "";
	return OUR_NAMES.includes(name);
}

export type StatuslineOutcome =
	| "added"
	| "present"
	| "foreign"
	| "removed"
	| "absent";

/**
 * The settings with our statusLine set (or removed), and what happened.
 * A foreign statusLine is never changed (`foreign`, same settings).
 */
export function applyStatusLine(
	settings: Json,
	command: string,
	remove: boolean,
): { settings: Json; outcome: StatuslineOutcome } {
	const current = settings.statusLine;
	if (current !== undefined && !isOurStatusLine(current)) {
		return { settings, outcome: "foreign" };
	}
	if (remove) {
		if (current === undefined) return { settings, outcome: "absent" };
		const { statusLine: _ours, ...rest } = settings;
		return { settings: rest, outcome: "removed" };
	}
	if (current !== undefined) return { settings, outcome: "present" };
	return {
		settings: { ...settings, statusLine: { type: "command", command } },
		outcome: "added",
	};
}

export const statuslineSetupCommand: Command = {
	name: "statusline-setup",
	summary: "Show collab's status line segment in Claude Code",
	description: [
		"Sets statusLine in the Claude Code user settings to run the plugin's",
		"status line launcher (`collab-claude statusline`). A different status line",
		"is never changed: the command then fails and prints the setting to merge",
		"by hand. --remove deletes the setting only when it is collab's.",
	].join("\n"),
	flags: [
		{
			name: "remove",
			type: "boolean",
			description: "Remove collab's status line instead of setting it",
		},
		{
			name: "marketplace",
			type: "string",
			valueName: "name",
			description: `Marketplace the plugin was installed from (default ${DEFAULT_MARKETPLACE})`,
		},
	],
	async run(ctx, input) {
		if (input.args.length > 0) throw new UsageError("no arguments expected");
		const remove = input.flags.remove === true;
		if (remove && input.flags.marketplace !== undefined) {
			throw new UsageError(
				"--marketplace is not used with --remove (any collab status line is removed)",
			);
		}
		const marketplace =
			typeof input.flags.marketplace === "string"
				? input.flags.marketplace
				: DEFAULT_MARKETPLACE;
		const path = resolveSettingsFile(ctx.env);
		if (remove) {
			const existing = readSettings(
				path,
				`Remove statusLine from ${path} by hand if it runs collab-claude statusline.`,
			);
			const { settings, outcome } = applyStatusLine(existing ?? {}, "", true);
			const changed = outcome === "removed";
			if (changed) writeSettings(path, settings);
			ctx.out.result({ changed, outcome, path }, () =>
				outcome === "removed"
					? `Removed the collab status line from ${path}.`
					: outcome === "absent"
						? `The collab status line was already absent in ${path}.`
						: `The statusLine in ${path} is not collab's; not changed.`,
			);
			return 0;
		}
		const target = statuslineTarget(ctx.env, ctx.platform, marketplace);
		const setting = { type: "command", command: target.command };
		const snippet = JSON.stringify({ statusLine: setting });
		const existing = readSettings(path, `Set by hand in ${path}: ${snippet}`);
		const { settings, outcome } = applyStatusLine(
			existing ?? {},
			target.command,
			false,
		);
		if (outcome === "foreign") {
			throw new CliError(
				"statusline_foreign",
				[
					`${path} already has a different statusLine; not changed.`,
					`To show collab too, append the output of ${target.command}`,
					`to your status line command, or replace the setting by hand with: ${snippet}`,
				].join(" "),
				undefined,
				{ path, statusLine: setting },
			);
		}
		const changed = outcome === "added";
		if (changed) writeSettings(path, settings);
		const current = existing?.statusLine;
		const other =
			!changed && isObject(current) && current.command !== target.command
				? ` (it runs ${String(current.command)}, not ${target.command}; not changed. If that path is stale, run with --remove and then again)`
				: "";
		ctx.out.result({ changed, outcome, path, statusLine: setting }, () =>
			changed
				? `Set the collab status line in ${path}: ${target.command} (it shows once a session with the plugin has started).`
				: `The collab status line is already present in ${path}${other}.`,
		);
		return 0;
	},
};
