// A Claude Code device: its own HOME, CLAUDE_CONFIG_DIR (onboarding done,
// project folder trusted, the collab plugin installed from the local
// marketplace, the allow-tools rules), project folder and collab data dir.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ClaudeAuth } from "./auth.ts";

export const PLUGIN_ID = "collab@collab-local";
export const ALLOW_RULES = [
	"mcp__plugin_collab_collab__inbox",
	"mcp__plugin_collab_collab__open_task",
	"mcp__plugin_collab_collab__account",
] as const;

export interface ClaudeDevice {
	name: string;
	root: string;
	home: string;
	configDir: string;
	projectDir: string;
	dataDir: string;
	/** Environment for `claude` (and the plugin binary) of this device. */
	env(extra?: Record<string, string>): Record<string, string>;
}

/**
 * The runner's environment without anything that would leak into or steer
 * the sessions: Claude Code's own variables (the runner may itself run inside
 * Claude Code), credentials, collab settings and XDG dirs.
 */
export function cleanBaseEnv(
	env: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [k, v] of Object.entries(env)) {
		if (v === undefined) continue;
		if (
			k.startsWith("CLAUDE") ||
			k.startsWith("ANTHROPIC") ||
			k.startsWith("COLLAB_") ||
			k.startsWith("XDG_") ||
			k.startsWith("TMUX") ||
			k === "AI_AGENT" ||
			k === "MCP_PROTOCOL_NEGOTIATION"
		) {
			continue;
		}
		out[k] = v;
	}
	return out;
}

export interface DeviceOptions {
	workDir: string;
	name: string;
	auth: ClaudeAuth;
	baseEnv: Record<string, string>;
	/** CLAUDE_CODE_SUBPROCESS_ENV_SCRUB (default on). */
	scrub: boolean;
}

export function createClaudeDevice(options: DeviceOptions): ClaudeDevice {
	const root = join(options.workDir, options.name);
	const home = join(root, "home");
	const configDir = join(root, "claude-config");
	const projectDir = join(root, "project");
	const dataDir = join(root, "collab-data");
	for (const d of [root, home, configDir, projectDir]) {
		mkdirSync(d, { recursive: true, mode: 0o700 });
	}
	mkdirSync(dataDir, { recursive: true, mode: 0o700 });
	return {
		name: options.name,
		root,
		home,
		configDir,
		projectDir,
		dataDir,
		env(extra = {}) {
			return {
				...options.baseEnv,
				HOME: home,
				XDG_CONFIG_HOME: join(home, ".config"),
				XDG_DATA_HOME: join(home, ".local", "share"),
				XDG_CACHE_HOME: join(home, ".cache"),
				XDG_STATE_HOME: join(home, ".local", "state"),
				CLAUDE_CONFIG_DIR: configDir,
				COLLAB_DATA_DIR: dataDir,
				COLLAB_KEYSTORE: "file",
				COLLAB_DEVICE_NAME: options.name,
				COLLAB_DESKTOP_NOTIFY: "0",
				DISABLE_AUTOUPDATER: "1",
				DISABLE_TELEMETRY: "1",
				DISABLE_ERROR_REPORTING: "1",
				CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY: "1",
				...(options.scrub ? { CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1" } : {}),
				[options.auth.envVar]: options.auth.value,
				...extra,
			};
		},
	};
}

/** Where the status line command leaves the last status JSON. */
export function statusLineFile(device: ClaudeDevice): string {
	return join(device.root, "statusline.json");
}

/** The session cost the status line saw last (interactive sessions). */
export function statusLineCost(device: ClaudeDevice): number {
	try {
		const s = JSON.parse(readFileSync(statusLineFile(device), "utf8")) as {
			cost?: { total_cost_usd?: unknown };
		};
		const c = s.cost?.total_cost_usd;
		return typeof c === "number" ? c : 0;
	} catch {
		return 0;
	}
}

/** Marks onboarding as done and the project folder as trusted. */
export function seedGlobalConfig(device: ClaudeDevice): void {
	const file = join(device.configDir, ".claude.json");
	let config: Record<string, unknown> = {};
	if (existsSync(file)) {
		try {
			config = JSON.parse(readFileSync(file, "utf8")) as Record<
				string,
				unknown
			>;
		} catch {
			config = {};
		}
	}
	const projects = (config.projects ?? {}) as Record<string, unknown>;
	projects[device.projectDir] = {
		...((projects[device.projectDir] as Record<string, unknown>) ?? {}),
		hasTrustDialogAccepted: true,
		hasCompletedProjectOnboarding: true,
		projectOnboardingSeenCount: 1,
	};
	config = {
		...config,
		hasCompletedOnboarding: true,
		theme: "dark",
		bypassPermissionsModeAccepted: false,
		projects,
	};
	writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
	const settings = join(device.configDir, "settings.json");
	if (!existsSync(settings)) {
		// The status line command gets the session's cost on stdin: kept in a
		// file for the cost summary of interactive sessions (prints nothing).
		const settingsJson = {
			spinnerTipsEnabled: false,
			statusLine: {
				type: "command",
				// Written whole, then renamed: a read never sees half a file.
				command: `cat > '${statusLineFile(device)}.tmp' && mv '${statusLineFile(device)}.tmp' '${statusLineFile(device)}'`,
			},
		};
		writeFileSync(settings, `${JSON.stringify(settingsJson, null, 2)}\n`, {
			mode: 0o600,
		});
	}
}

export class SetupError extends Error {
	override name = "SetupError";
}

function run(
	cmd: string[],
	env: Record<string, string>,
	cwd: string,
): { status: number; out: string } {
	const r = spawnSync(cmd[0] ?? "", cmd.slice(1), {
		env,
		cwd,
		encoding: "utf8",
		timeout: 120_000,
	});
	return {
		status: r.status ?? -1,
		out: `${r.stdout ?? ""}${r.stderr ?? ""}`,
	};
}

/**
 * Installs the plugin like a user would (local marketplace, `claude plugin
 * install`) and adds the allow rules with the plugin's own `allow-tools`.
 * No credential is needed for this (none is passed).
 */
export function installPlugin(
	device: ClaudeDevice,
	marketplaceDir: string,
	claudeBin: string,
): void {
	const env = device.env();
	delete env.CLAUDE_CODE_OAUTH_TOKEN;
	delete env.ANTHROPIC_API_KEY;
	const steps: string[][] = [
		[claudeBin, "plugin", "marketplace", "add", marketplaceDir],
		[claudeBin, "plugin", "install", PLUGIN_ID],
		[join(marketplaceDir, "plugin", "runtime", "collab-claude"), "allow-tools"],
	];
	for (const step of steps) {
		const r = run(step, env, device.projectDir);
		if (r.status !== 0) {
			throw new SetupError(
				`${device.name}: ${step.slice(1).join(" ")} failed (${r.status}): ${r.out.trim().slice(0, 500)}`,
			);
		}
	}
}

export interface InstallCheck {
	pluginInstalled: boolean;
	pluginEnabled: boolean;
	allowRules: string[];
	/** Paths of credential files in the config dir (must stay empty). */
	credentialFiles: string[];
}

/** What the config dir says after the install (no model call). */
export function checkInstall(device: ClaudeDevice): InstallCheck {
	const read = (p: string): Record<string, unknown> => {
		try {
			return JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>;
		} catch {
			return {};
		}
	};
	const settings = read(join(device.configDir, "settings.json"));
	const installed = read(
		join(device.configDir, "plugins", "installed_plugins.json"),
	);
	const plugins = (installed.plugins ?? {}) as Record<string, unknown>;
	const enabled = (settings.enabledPlugins ?? {}) as Record<string, unknown>;
	const allow = ((settings.permissions as { allow?: unknown })?.allow ??
		[]) as unknown[];
	return {
		pluginInstalled: Object.hasOwn(plugins, PLUGIN_ID),
		pluginEnabled: enabled[PLUGIN_ID] === true,
		allowRules: allow.filter((r): r is string => typeof r === "string"),
		credentialFiles: [".credentials.json"]
			.map((f) => join(device.configDir, f))
			.filter((p) => existsSync(p)),
	};
}

/** The installed plugin's binary (in the config dir's plugin cache). */
export function installedBinary(device: ClaudeDevice): string | undefined {
	const installed = (() => {
		try {
			return JSON.parse(
				readFileSync(
					join(device.configDir, "plugins", "installed_plugins.json"),
					"utf8",
				),
			) as { plugins?: Record<string, { installPath?: string }[]> };
		} catch {
			return {};
		}
	})();
	const entry = installed.plugins?.[PLUGIN_ID]?.[0];
	if (!entry?.installPath) return undefined;
	const bin = join(entry.installPath, "runtime", "collab-claude");
	return existsSync(bin) ? bin : undefined;
}
