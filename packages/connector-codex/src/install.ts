// `collab-codex install [--remove] [--dry-run]`: sets Codex up for collab in
// the user's Codex home ($CODEX_HOME, default ~/.codex). Run by the user in
// their own terminal; refused inside an agent harness.
//
// config.toml (blocks between "# >>> collab" and "# <<< collab" markers, so
// the rest of the file is never rewritten):
// - `default_permissions = "collab"` at the top (only when no profile is
//   selected yet) and `[permissions.collab]`: the built-in workspace profile
//   plus a deny rule for the collab data dir. The agent must not read the
//   device store or the files behind open dialogs; the MCP server refuses
//   dialogs while the thread's sandbox does not deny it (meta.ts).
// - `[mcp_servers.collab]`: this binary's `mcp` command; every tool asks
//   (`prompt`) except the ones that only read or whose effect the user
//   confirms in a dialog (`inbox`, `open_task`, `account`) and the hook tool.
// hooks.json: `mcp_tool` hooks for SessionStart, UserPromptSubmit, Stop and
// Interrupt that call the server's `session_hook` tool. Codex asks the user
// to trust them once in /hooks.
//
// Nothing the user wrote is changed: a `[mcp_servers.collab]` or
// `[permissions.collab]` of their own stops the install; a different
// `default_permissions` is kept and install prints the deny rule to add.

import { randomBytes } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { agentEnvironmentVar, CliError, type Command } from "@collab-mcp/cli";
import { resolveDataDir } from "@collab-mcp/client-core";
import { parse as parseToml } from "smol-toml";
import { CODEX_HOOK_EVENTS, HOOK_TOOL } from "./session.ts";

export const SERVER_KEY = "collab";
export const PROFILE_NAME = "collab";
const BEGIN = "# >>> collab";
const END = "# <<< collab";
/** Tools that run without Codex's approval prompt. */
export const APPROVED_TOOLS = [
	"inbox",
	"open_task",
	"account",
	HOOK_TOOL,
] as const;

export function codexHome(env: Readonly<Record<string, string | undefined>>) {
	const dir = env.CODEX_HOME;
	return dir && isAbsolute(dir) ? dir : join(homedir(), ".codex");
}

/** A TOML basic string (JSON escapes are valid TOML escapes). */
function tomlString(value: string): string {
	return JSON.stringify(value);
}

/** Removes our marked blocks (whole lines between the markers). */
export function stripBlocks(text: string): string {
	const out: string[] = [];
	let inside = false;
	for (const line of text.split("\n")) {
		if (line.startsWith(BEGIN)) {
			inside = true;
			continue;
		}
		if (inside) {
			if (line.startsWith(END)) inside = false;
			continue;
		}
		out.push(line);
	}
	return out.join("\n");
}

export interface ConfigPlan {
	text: string;
	/** default_permissions was set by us. */
	profileSelected: boolean;
	warnings: string[];
}

/** The new config.toml text (throws CliError when the install must stop). */
export function planConfig(
	current: string,
	command: readonly string[],
	dataDir: string,
): ConfigPlan {
	const base = stripBlocks(current);
	let parsed: Record<string, unknown>;
	try {
		parsed = parseToml(base) as Record<string, unknown>;
	} catch {
		throw new CliError(
			"config_unreadable",
			"config.toml is not valid TOML; fix it first (nothing was changed)",
		);
	}
	const servers = parsed.mcp_servers as Record<string, unknown> | undefined;
	if (servers && SERVER_KEY in servers) {
		throw new CliError(
			"server_exists",
			`config.toml already has [mcp_servers.${SERVER_KEY}] of your own; remove it and run this again (nothing was changed)`,
		);
	}
	const perms = parsed.permissions as Record<string, unknown> | undefined;
	if (perms && PROFILE_NAME in perms) {
		throw new CliError(
			"profile_exists",
			`config.toml already has [permissions.${PROFILE_NAME}] of your own; remove it and run this again (nothing was changed)`,
		);
	}
	const warnings: string[] = [];
	const deny = `${tomlString(dataDir)} = "deny"`;
	const selected = parsed.default_permissions;
	let profileSelected = false;
	let top = "";
	if (selected === undefined) {
		profileSelected = true;
		top = [
			`${BEGIN} (default permission profile; collab-codex install --remove undoes it)`,
			`default_permissions = ${tomlString(PROFILE_NAME)}`,
			END,
			"",
		].join("\n");
	} else if (selected !== PROFILE_NAME) {
		warnings.push(
			`config.toml selects the permission profile ${JSON.stringify(selected)}. Add this line to its [permissions.<name>.filesystem] table, or collab dialogs (task approvals, checks) stay off: ${deny}`,
		);
	}
	if (parsed.sandbox_mode !== undefined) {
		warnings.push(
			"config.toml sets sandbox_mode, which makes Codex ignore permission profiles: remove it (and [sandbox_workspace_write]), or collab dialogs stay off",
		);
	}
	if (parsed.approvals_reviewer === "auto_review") {
		warnings.push(
			'config.toml sets approvals_reviewer = "auto_review": a reviewer model, not you, would answer the approval prompts of collab\'s sending tools. Use "user".',
		);
	}
	const [cmd, ...args] = command;
	const tables = [
		`${BEGIN} (managed by collab-codex install; collab-codex install --remove undoes it)`,
		`[permissions.${PROFILE_NAME}]`,
		`description = "Workspace access without the collab data folder"`,
		`extends = ":workspace"`,
		"",
		`[permissions.${PROFILE_NAME}.filesystem]`,
		deny,
		"",
		`[mcp_servers.${SERVER_KEY}]`,
		`command = ${tomlString(cmd ?? "")}`,
		`args = [${[...args, "mcp"].map(tomlString).join(", ")}]`,
		`default_tools_approval_mode = "prompt"`,
		// Codex passes MCP servers only a few variables: name the data dir the
		// deny rule above protects, so the server uses exactly that one.
		`env = { COLLAB_DATA_DIR = ${tomlString(dataDir)} }`,
		...APPROVED_TOOLS.flatMap((t) => [
			"",
			`[mcp_servers.${SERVER_KEY}.tools.${t}]`,
			`approval_mode = "approve"`,
		]),
		END,
		"",
	].join("\n");
	const body = base.replace(/\n*$/, "\n");
	const text = `${top}${body.trim() === "" ? "" : `${body}\n`}${tables}`;
	// The result must parse and say what we meant (never write a broken file).
	const check = parseToml(text) as Record<string, unknown>;
	const server = (check.mcp_servers as Record<string, Record<string, unknown>>)[
		SERVER_KEY
	];
	if (server?.command !== cmd) {
		throw new CliError("config_check_failed", "could not prepare config.toml");
	}
	return { text, profileSelected, warnings };
}

type Json = Record<string, unknown>;

function isOurs(handler: unknown): boolean {
	const h = handler as { type?: unknown; server?: unknown; tool?: unknown };
	return (
		h?.type === "mcp_tool" && h.server === SERVER_KEY && h.tool === HOOK_TOOL
	);
}

function hookInput(event: string): Json {
	// Codex placeholders (not template strings): filled from the hook event.
	const field = (name: string) => `\${${name}}`;
	const input: Json = { event, session_id: field("session_id") };
	if (event !== "Interrupt") input.cwd = field("cwd");
	if (event === "Stop") input.stop_hook_active = field("stop_hook_active");
	return input;
}

/** hooks.json with our handlers removed and, unless removing, added again. */
export function planHooks(current: Json, remove: boolean): Json {
	const hooks = (current.hooks ?? {}) as Record<string, unknown>;
	if (typeof hooks !== "object" || Array.isArray(hooks)) {
		throw new CliError("hooks_unreadable", "hooks.json has no hooks object");
	}
	const next: Record<string, unknown> = {};
	for (const [event, groups] of Object.entries(hooks)) {
		if (!Array.isArray(groups)) {
			next[event] = groups;
			continue;
		}
		const kept = groups
			.map((g) => {
				const list = (g as { hooks?: unknown }).hooks;
				if (!Array.isArray(list)) return g;
				return { ...(g as Json), hooks: list.filter((h) => !isOurs(h)) };
			})
			.filter(
				(g) =>
					!Array.isArray((g as { hooks?: unknown }).hooks) ||
					((g as { hooks: unknown[] }).hooks.length ?? 0) > 0,
			);
		if (kept.length > 0) next[event] = kept;
	}
	if (!remove) {
		for (const event of CODEX_HOOK_EVENTS) {
			const groups = Array.isArray(next[event])
				? (next[event] as unknown[])
				: [];
			groups.push({
				hooks: [
					{
						type: "mcp_tool",
						server: SERVER_KEY,
						tool: HOOK_TOOL,
						input: hookInput(event),
						timeout: 10,
					},
				],
			});
			next[event] = groups;
		}
	}
	return { ...current, hooks: next };
}

function readText(path: string): string {
	try {
		return readFileSync(path, "utf8");
	} catch (error) {
		if ((error as { code?: string }).code === "ENOENT") return "";
		throw new CliError("read_failed", `cannot read ${path}`);
	}
}

/**
 * Replaces the file atomically. A symlinked file (dotfile managers) is
 * written through its target; the temp file gets a random name and is
 * created exclusively.
 */
function writeAtomic(file: string, text: string): void {
	let path = file;
	try {
		path = realpathSync(file);
	} catch {
		// new file
	}
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	let mode = 0o600;
	try {
		mode = statSync(path).mode & 0o777;
	} catch {
		// new file
	}
	const tmp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
	writeFileSync(tmp, text, { mode, flag: "wx" });
	try {
		if (process.platform !== "win32") chmodSync(tmp, mode);
		renameSync(tmp, path);
	} catch (error) {
		rmSync(tmp, { force: true });
		throw error;
	}
}

/** The command line that starts this binary (dev runs: runtime + script). */
export function selfCommand(
	argv: readonly string[] = process.argv,
	execPath: string = process.execPath,
): string[] {
	const script = argv[1];
	if (script && /\.(ts|js|mjs)$/.test(script)) {
		return [execPath, resolve(script)];
	}
	return [execPath];
}

export const installCommand: Command = {
	name: "install",
	summary: "Set Codex up for collab (config.toml and hooks.json in ~/.codex)",
	description: [
		"Adds the collab MCP server, a permission profile that keeps the agent out",
		"of the collab data folder, the tool approval modes and the hooks to your",
		"Codex home ($CODEX_HOME, default ~/.codex). Then open Codex, run /hooks",
		"once to trust the collab hooks, and restart Codex. --remove undoes it.",
		"Run it in your own terminal, never from an agent.",
	].join("\n"),
	flags: [
		{
			name: "remove",
			type: "boolean",
			description: "remove what install added",
		},
		{
			name: "dry-run",
			type: "boolean",
			description: "print the changes without writing",
		},
	],
	async run(ctx, input) {
		const agent = agentEnvironmentVar(ctx.env);
		if (agent) {
			throw new CliError(
				"inside_agent",
				`refused inside an agent harness (${agent} is set): run collab-codex install in your own terminal`,
			);
		}
		const home = codexHome(ctx.env);
		const configPath = join(home, "config.toml");
		const hooksPath = join(home, "hooks.json");
		const remove = input.flags.remove === true;
		const dryRun = input.flags["dry-run"] === true;
		const out = ctx.io.stdout;
		const configText = readText(configPath);
		let hooksJson: Json = {};
		const hooksText = readText(hooksPath);
		if (hooksText.trim() !== "") {
			try {
				hooksJson = JSON.parse(hooksText) as Json;
			} catch {
				throw new CliError(
					"hooks_unreadable",
					"hooks.json is not valid JSON; fix it first (nothing was changed)",
				);
			}
			if (
				!hooksJson ||
				typeof hooksJson !== "object" ||
				Array.isArray(hooksJson)
			) {
				throw new CliError(
					"hooks_unreadable",
					"hooks.json is not a JSON object",
				);
			}
		}
		const nextHooks = planHooks(hooksJson, remove);
		let nextConfig: string;
		let warnings: string[] = [];
		if (remove) {
			nextConfig = stripBlocks(configText)
				.replace(/^\n+/, "")
				.replace(/\n+$/, "\n");
			if (nextConfig === "\n") nextConfig = "";
		} else {
			const dataDir = resolveDataDir({
				env: { ...ctx.env },
				platform: ctx.platform,
			});
			const plan = planConfig(configText, selfCommand(), dataDir);
			nextConfig = plan.text;
			warnings = plan.warnings;
		}
		if (dryRun) {
			out.write(
				`--- ${configPath}\n${nextConfig}\n--- ${hooksPath}\n${JSON.stringify(nextHooks, null, "\t")}\n`,
			);
			for (const w of warnings) out.write(`warning: ${w}\n`);
			return 0;
		}
		if (remove && !existsSync(configPath) && !existsSync(hooksPath)) {
			out.write("Nothing to remove.\n");
			return 0;
		}
		writeAtomic(configPath, nextConfig);
		writeAtomic(hooksPath, `${JSON.stringify(nextHooks, null, "\t")}\n`);
		if (remove) {
			out.write(
				`Removed collab from ${configPath} and ${hooksPath}. Restart Codex.\n`,
			);
			return 0;
		}
		out.write(
			[
				`Updated ${configPath} and ${hooksPath}.`,
				"Next: open Codex, run /hooks and trust the four collab hooks, then restart Codex.",
				...warnings.map((w) => `warning: ${w}`),
				"",
			].join("\n"),
		);
		return warnings.length > 0 ? 1 : 0;
	},
};
