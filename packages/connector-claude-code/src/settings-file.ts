// The Claude Code user settings file (`$CLAUDE_CONFIG_DIR/settings.json`,
// default `~/.claude/settings.json`), as edited by `allow-tools` and
// `statusline-setup`. Each command touches only its own key and keeps every
// other key. A file that is not a JSON object is never rewritten (the
// command fails and prints what to add by hand). A symlinked settings file
// (dotfile managers) is edited at its target, so the link stays a link. The
// write is atomic and keeps the file mode.

import { randomBytes } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { CliError } from "@collab-mcp/cli";

export type Json = Record<string, unknown>;

export function isObject(v: unknown): v is Json {
	return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** The Claude Code config dir: `$CLAUDE_CONFIG_DIR`, default `~/.claude`. */
export function claudeConfigDir(
	env: Readonly<Record<string, string | undefined>>,
): string {
	return env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
}

export function settingsPath(
	env: Readonly<Record<string, string | undefined>>,
): string {
	return join(claudeConfigDir(env), "settings.json");
}

/** The settings file to edit: the configured one, or its symlink target. */
export function resolveSettingsFile(
	env: Readonly<Record<string, string | undefined>>,
): string {
	const configured = settingsPath(env);
	try {
		return realpathSync(configured);
	} catch {
		// missing: created at the configured path
		return configured;
	}
}

/**
 * The settings at `path`, or undefined when the file does not exist. Throws
 * `settings_unreadable` (with `byHand` appended) when the file is not a JSON
 * object; the file is then never written.
 */
export function readSettings(path: string, byHand: string): Json | undefined {
	if (!existsSync(path)) return undefined;
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch {
		throw new CliError(
			"settings_unreadable",
			`${path} cannot be read; not changed. ${byHand}`,
		);
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		throw new CliError(
			"settings_unreadable",
			`${path} is not valid JSON; not changed. ${byHand}`,
		);
	}
	if (!isObject(parsed)) {
		throw new CliError(
			"settings_unreadable",
			`${path} is not a JSON object; not changed. ${byHand}`,
		);
	}
	return parsed;
}

/** Writes the settings atomically, keeping the mode of an existing file. */
export function writeSettings(path: string, settings: Json): void {
	writeAtomic(path, `${JSON.stringify(settings, null, 2)}\n`);
}

function writeAtomic(path: string, body: string): void {
	const dir = dirname(path);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	let mode = 0o600;
	try {
		mode = statSync(path).mode & 0o777;
	} catch {
		// new file
	}
	const tmp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
	writeFileSync(tmp, body, { mode, flag: "wx" });
	try {
		renameSync(tmp, path);
	} catch (error) {
		try {
			unlinkSync(tmp);
		} catch {
			// already gone
		}
		throw error;
	}
}
