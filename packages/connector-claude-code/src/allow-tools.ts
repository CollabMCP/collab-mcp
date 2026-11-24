// `collab-claude allow-tools [--remove]`: adds (or removes) Claude Code
// permission allow rules for the collab tools that only read or show a
// dialog, so using them never stops for a permission prompt. Plugins cannot
// pre-approve their own tools; only settings can. Run by the installers.
//
// Tools that send anything (send_message, send_task, task_update, ...) are
// never added: replying stays behind Claude Code's permission prompt.
//
// The user settings file (`$CLAUDE_CONFIG_DIR/settings.json`, default
// `~/.claude/settings.json`) is edited in place: only `permissions.allow` is
// touched, every other key is kept, and a file that is not a JSON object is
// left alone (the command fails and prints the rules to add by hand).

import { CliError, type Command, UsageError } from "@collab-mcp/cli";
import {
	isObject,
	type Json,
	readSettings,
	resolveSettingsFile,
	writeSettings,
} from "./settings-file.ts";

export { settingsPath } from "./settings-file.ts";

/** Tool name prefix of the plugin's MCP server (plugin collab, server collab). */
export const TOOL_PREFIX = "mcp__plugin_collab_collab__";

/** Tools that only read, or whose effect the user confirms in a dialog. */
export const QUIET_TOOLS = ["inbox", "open_task", "account"] as const;

export const ALLOW_RULES: readonly string[] = QUIET_TOOLS.map(
	(t) => `${TOOL_PREFIX}${t}`,
);

/**
 * The settings with ALLOW_RULES added to (or removed from)
 * `permissions.allow`; `changed` false when nothing had to change. Throws
 * when `permissions` or `permissions.allow` has an unexpected shape.
 */
export function applyAllowRules(
	settings: Json,
	remove: boolean,
): { settings: Json; changed: boolean } {
	const permissions = settings.permissions ?? {};
	if (!isObject(permissions)) throw new Error("permissions is not an object");
	const allow = permissions.allow ?? [];
	if (!Array.isArray(allow) || !allow.every((r) => typeof r === "string")) {
		throw new Error("permissions.allow is not a list of strings");
	}
	const next = remove
		? allow.filter((r) => !ALLOW_RULES.includes(r))
		: [...allow, ...ALLOW_RULES.filter((r) => !allow.includes(r))];
	if (next.length === allow.length && next.every((r, i) => r === allow[i])) {
		return { settings, changed: false };
	}
	return {
		settings: { ...settings, permissions: { ...permissions, allow: next } },
		changed: true,
	};
}

export const allowToolsCommand: Command = {
	name: "allow-tools",
	summary: "Let Claude Code use collab's read-only tools without asking",
	description: [
		`Adds ${ALLOW_RULES.join(", ")}`,
		"to permissions.allow in the Claude Code user settings. Sending tools keep",
		"their permission prompt. --remove takes the rules out again.",
	].join("\n"),
	flags: [
		{
			name: "remove",
			type: "boolean",
			description: "Remove the rules instead of adding them",
		},
	],
	async run(ctx, input) {
		if (input.args.length > 0) throw new UsageError("no arguments expected");
		const remove = input.flags.remove === true;
		const path = resolveSettingsFile(ctx.env);
		const byHand = `Add to permissions.allow in ${path} by hand: ${ALLOW_RULES.join(", ")}`;
		const existing = readSettings(path, byHand);
		if (!existing && remove) {
			ctx.out.result({ changed: false, path }, () => "Nothing to remove.");
			return 0;
		}
		const settings: Json = existing ?? {};
		let result: { settings: Json; changed: boolean };
		try {
			result = applyAllowRules(settings, remove);
		} catch (error) {
			throw new CliError(
				"settings_unreadable",
				`${path}: ${error instanceof Error ? error.message : "unexpected shape"}; not changed. ${byHand}`,
			);
		}
		if (result.changed) {
			writeSettings(path, result.settings);
		}
		ctx.out.result({ changed: result.changed, path, rules: ALLOW_RULES }, () =>
			result.changed
				? `${remove ? "Removed" : "Added"} the collab allow rules in ${path}.`
				: `The collab allow rules were already ${remove ? "absent" : "present"} in ${path}.`,
		);
		return 0;
	},
};
