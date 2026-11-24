// `collab-opencode install [--no-dialogs] [--remove] [--dry-run]`: sets up
// collab in OpenCode's global config folder ($OPENCODE_CONFIG_DIR, else
// $XDG_CONFIG_HOME/opencode, else ~/.config/opencode):
//
// - plugins/collab.js: the self-contained plugin (src of
//   @collab-mcp/opencode-plugin) and this install's options. The plugin
//   registers the MCP server and the permission rules for collab's tools.
// - opencode.json: global `policies` deny rules (project config cannot relax
//   them) that keep OpenCode's file and shell tools away from the collab data
//   folder, OpenCode's own config and the collab binaries. Best effort only:
//   OpenCode has no sandbox. A JSONC config is never rewritten; the rules to
//   add by hand are printed instead.
//
// Dialogs are on by default; DIALOGS_WARNING says what they are worth in
// OpenCode. `--no-dialogs` installs policy only. Run by the user in their own
// terminal; refused inside an agent harness.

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
import {
	type CollabPluginOptions,
	collabPlugin,
} from "@collab-mcp/opencode-plugin";
import { DIALOGS_ENV, DIALOGS_WARNING } from "./profile.ts";

export { DIALOGS_WARNING } from "./profile.ts";

export const PLUGIN_FILE = "collab.js";
const MARKER =
	"// collab plugin for OpenCode, written by collab-opencode install.";
const POLICIES_LINE = "// collab policies: ";

export interface PolicyStatement {
	action: "tool.use";
	resource: string;
	effect: "deny";
}

export function opencodeConfigDir(
	env: Readonly<Record<string, string | undefined>>,
): string {
	const own = env.OPENCODE_CONFIG_DIR;
	// OpenCode takes a relative one as is (from its working directory).
	if (own) return resolve(own);
	const xdg = env.XDG_CONFIG_HOME;
	return join(
		xdg && isAbsolute(xdg) ? xdg : join(homedir(), ".config"),
		"opencode",
	);
}

/** Forward slashes, as OpenCode matches permission resources. */
function slash(path: string): string {
	return path.replaceAll("\\", "/");
}

/**
 * The deny rules install adds to OpenCode's global `policies`. OpenCode
 * matches `<permission>:<resource>` with `*` matching anything; file
 * resources are relative inside the project and absolute outside it.
 */
export function collabPolicies(
	dataDir: string,
	configDir: string,
): PolicyStatement[] {
	const data = slash(dataDir);
	const config = slash(configDir);
	const deny = (resource: string): PolicyStatement => ({
		action: "tool.use",
		resource,
		effect: "deny",
	});
	return [
		deny(`read:${data}*`),
		deny(`edit:${data}*`),
		deny(`external_directory:${data}*`),
		deny(`edit:${config}*`),
		deny("edit:*.opencode/*"),
		deny("edit:*opencode.json*"),
		deny("shell:collab*"),
	];
}

/** The plugin file: the self-contained plugin and this install's options. */
export function pluginSource(
	options: CollabPluginOptions,
	policies: readonly PolicyStatement[] = [],
): string {
	return [
		MARKER,
		"// collab-opencode install --remove deletes it. Do not edit.",
		`${POLICIES_LINE}${JSON.stringify(policies)}`,
		`const collabPlugin = ${collabPlugin.toString()};`,
		`export default collabPlugin(${JSON.stringify(options)});`,
		"",
	].join("\n");
}

/** The policies an earlier install recorded in its plugin file. */
export function recordedPolicies(
	plugin: string | undefined,
): PolicyStatement[] {
	const line = plugin?.split("\n").find((l) => l.startsWith(POLICIES_LINE));
	if (!line) return [];
	try {
		const v = JSON.parse(line.slice(POLICIES_LINE.length)) as unknown;
		return Array.isArray(v)
			? v.filter(
					(p): p is PolicyStatement =>
						typeof p === "object" &&
						p !== null &&
						(p as PolicyStatement).action === "tool.use" &&
						(p as PolicyStatement).effect === "deny" &&
						typeof (p as PolicyStatement).resource === "string",
				)
			: [];
	} catch {
		return [];
	}
}

const same = (a: PolicyStatement, b: PolicyStatement) =>
	a.action === b.action && a.resource === b.resource && a.effect === b.effect;

/**
 * opencode.json with `remove` taken out of `policies` and `add` appended
 * (when not there yet). Undefined when nothing changes.
 */
export function planConfig(
	current: Record<string, unknown>,
	remove: readonly PolicyStatement[],
	add: readonly PolicyStatement[],
): Record<string, unknown> | undefined {
	const list = Array.isArray(current.policies)
		? (current.policies as unknown[])
		: [];
	if (current.policies !== undefined && !Array.isArray(current.policies)) {
		throw new CliError(
			"config_unreadable",
			"opencode.json has a policies value that is not a list; fix it first (nothing was changed)",
		);
	}
	const kept = list.filter(
		(p) => !remove.some((r) => same(r, p as PolicyStatement)),
	);
	const next = [
		...kept,
		...add.filter((a) => !kept.some((k) => same(a, k as PolicyStatement))),
	];
	if (JSON.stringify(next) === JSON.stringify(list)) return undefined;
	const out: Record<string, unknown> = { ...current };
	if (next.length > 0) out.policies = next;
	else delete out.policies;
	return out;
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

/** Replaces a file atomically (through a symlink to its target). */
function writeAtomic(file: string, text: string, fallbackMode = 0o600): void {
	let path = file;
	try {
		path = realpathSync(file);
	} catch {
		// new file
	}
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	let mode = fallbackMode;
	try {
		mode = statSync(path).mode & 0o777;
	} catch {
		// new file
	}
	const tmp = join(
		dirname(path),
		`.collab-install.${randomBytes(6).toString("hex")}.tmp`,
	);
	writeFileSync(tmp, text, { mode, flag: "wx" });
	try {
		if (process.platform !== "win32") chmodSync(tmp, mode);
		renameSync(tmp, path);
	} catch (error) {
		rmSync(tmp, { force: true });
		throw error;
	}
}

type ConfigFile =
	| { kind: "json"; path: string; value: Record<string, unknown> }
	| { kind: "none"; path: string }
	| { kind: "manual"; path: string; why: string };

function readConfig(configDir: string): ConfigFile {
	const json = join(configDir, "opencode.json");
	const jsonc = join(configDir, "opencode.jsonc");
	if (existsSync(jsonc)) {
		return { kind: "manual", path: jsonc, why: "it is JSONC (comments)" };
	}
	if (!existsSync(json)) return { kind: "none", path: json };
	try {
		const value = JSON.parse(readFileSync(json, "utf8")) as unknown;
		if (value && typeof value === "object" && !Array.isArray(value)) {
			return {
				kind: "json",
				path: json,
				value: value as Record<string, unknown>,
			};
		}
	} catch {
		// below
	}
	return { kind: "manual", path: json, why: "it is not plain JSON" };
}

export const installCommand: Command = {
	name: "install",
	summary: "Add collab to OpenCode (plugin and global policies)",
	description: [
		"Writes collab.js into OpenCode's global plugins folder (the plugin starts",
		"the collab MCP server and sets the permission rules for its tools) and adds",
		"deny rules to the global policies in opencode.json. Dialogs (approvals and",
		"checks) are on; read the warning it prints: in OpenCode they are a",
		"convenience, not a security boundary. --no-dialogs installs policy only:",
		"requests that need your decision then wait for a Claude Code or Codex",
		"session. Restart OpenCode afterwards. --remove undoes it.",
		"Run it in your own terminal, never from an agent.",
	].join("\n"),
	flags: [
		{
			name: "no-dialogs",
			type: "boolean",
			description: "no collab dialogs in OpenCode (policy only)",
		},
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
				`refused inside an agent harness (${agent} is set): run collab-opencode install in your own terminal`,
			);
		}
		const configDir = opencodeConfigDir(ctx.env);
		const dir = join(configDir, "plugins");
		const file = join(dir, PLUGIN_FILE);
		const out = ctx.io.stdout;
		const dryRun = input.flags["dry-run"] === true;
		const current = existsSync(file) ? readFileSync(file, "utf8") : undefined;
		if (current !== undefined && !current.startsWith(MARKER)) {
			throw new CliError(
				"plugin_exists",
				`${file} exists and was not written by collab-opencode; move it away first (nothing was changed)`,
			);
		}
		const before = recordedPolicies(current);
		const config = readConfig(configDir);
		const remove = input.flags.remove === true;
		const dialogs = input.flags["no-dialogs"] !== true;
		const dataDir = resolveDataDir({
			env: { ...ctx.env },
			platform: ctx.platform,
		});
		const policies = remove ? [] : collabPolicies(dataDir, configDir);
		const nextConfig =
			config.kind === "json"
				? planConfig(config.value, before, policies)
				: config.kind === "none" && policies.length > 0
					? planConfig(
							{ $schema: "https://opencode.ai/config.json" },
							[],
							policies,
						)
					: undefined;
		// Only the rules this install adds are recorded (and removed later):
		// an identical rule the user had already stays theirs.
		const userRules =
			config.kind === "json" && Array.isArray(config.value.policies)
				? (config.value.policies as PolicyStatement[]).filter(
						(p) => !before.some((b) => same(b, p)),
					)
				: [];
		const added = policies.filter((p) => !userRules.some((u) => same(u, p)));
		const notes: string[] = [];
		if (config.kind === "manual") {
			notes.push(
				`${config.path} was not changed (${config.why}). ${
					remove
						? `If you added collab's deny rules to its "policies" list, remove them by hand: ${JSON.stringify(collabPolicies(dataDir, configDir))}`
						: `Add these to its "policies" list by hand: ${JSON.stringify(policies)}`
				}`,
			);
		}
		if (remove) {
			if (current === undefined && nextConfig === undefined) {
				out.write(["Nothing to remove.", ...notes, ""].join("\n"));
				return notes.length > 0 ? 1 : 0;
			}
			if (dryRun) {
				out.write(
					`Would remove ${file}${nextConfig ? ` and collab's policies from ${config.path}` : ""}.\n`,
				);
				return 0;
			}
			if (nextConfig) {
				writeAtomic(config.path, `${JSON.stringify(nextConfig, null, "\t")}\n`);
			}
			if (current !== undefined) rmSync(file);
			out.write(
				[
					`Removed collab from ${configDir}. Restart OpenCode.`,
					...notes,
					"",
				].join("\n"),
			);
			return notes.length > 0 ? 1 : 0;
		}
		const text = pluginSource(
			{
				command: selfCommand(),
				environment: {
					COLLAB_DATA_DIR: dataDir,
					// Explicit either way: a stray variable in the user's environment
					// (the MCP server inherits OpenCode's) never changes the mode.
					[DIALOGS_ENV]: dialogs ? "1" : "0",
				},
			},
			config.kind === "manual" ? [] : added,
		);
		if (dryRun) {
			out.write(`--- ${file}\n${text}`);
			if (nextConfig) {
				out.write(
					`--- ${config.path}\n${JSON.stringify(nextConfig, null, "\t")}\n`,
				);
			}
			for (const n of notes) out.write(`note: ${n}\n`);
			return 0;
		}
		// The plugin file first: it records the rules, so a failed config write
		// never leaves rules that --remove does not know about.
		writeAtomic(file, text);
		if (nextConfig) {
			writeAtomic(
				config.path,
				`${JSON.stringify(nextConfig, null, "\t")}\n`,
				0o644,
			);
		}
		out.write(
			[
				`Wrote ${file}${nextConfig ? ` and the collab policies in ${config.path}` : ""}. Restart OpenCode.`,
				dialogs
					? `Dialogs are on. WARNING: ${DIALOGS_WARNING}`
					: "Dialogs are off (--no-dialogs): requests that need your decision wait for a Claude Code or Codex session; tasks your policy allows without asking run here.",
				...notes,
				"",
			].join("\n"),
		);
		return notes.length > 0 ? 1 : 0;
	},
};
