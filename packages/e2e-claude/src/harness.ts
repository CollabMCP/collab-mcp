// Setup and teardown of a run: output and work dirs, the credential, the
// plugin build, the server, three accounts, two Claude Code devices with the
// plugin installed, the scripted peer, logins and connect codes.

import { spawnSync } from "node:child_process";
import {
	chmodSync,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	openStore,
	type ReportStyle,
	writeReportStyle,
} from "@collab-mcp/client-core";
import { type ClaudeAuth, resolveAuth } from "./auth.ts";
import {
	type ClaudeDevice,
	checkInstall,
	cleanBaseEnv,
	createClaudeDevice,
	installedBinary,
	installPlugin,
	SetupError,
	seedGlobalConfig,
} from "./claude.ts";
import { cleanupAll, onCleanup } from "./cleanup.ts";
import {
	loginDevice,
	type OpenDevice,
	openDevice,
	pair,
	type ScriptedPeer,
	scriptedPeer,
	setReportStyle,
	waitForContact,
} from "./devices.ts";
import type { Redactor } from "./redact.ts";
import { type RunningServer, startRelayServer } from "./server.ts";

export const REPO_ROOT = resolve(
	fileURLToPath(new URL("../../..", import.meta.url)),
);

/**
 * The server repository checkout the relay runs from: COLLAB_E2E_SERVER_DIR, or
 * the parent of this repository when it is checked out inside the server
 * repository (its `clients` submodule).
 */
export function serverDir(): string {
	const configured = process.env.COLLAB_E2E_SERVER_DIR?.trim();
	const dir = configured ? resolve(configured) : resolve(REPO_ROOT, "..");
	if (!existsSync(join(dir, "packages", "server", "src", "main.ts"))) {
		throw new SetupError(
			configured
				? `COLLAB_E2E_SERVER_DIR (${dir}) is not a server repository checkout`
				: "set COLLAB_E2E_SERVER_DIR to a checkout of the server repository",
		);
	}
	return dir;
}

export interface HarnessOptions {
	model: string | undefined;
	keep: boolean;
	/** Reuse a plugin build (a dir with .claude-plugin/marketplace.json). */
	pluginBuild?: string;
	scrub: boolean;
	log: (line: string) => void;
	/** Created by the caller, so setup errors are redacted too. */
	redactor: Redactor;
	/** Told the output dir as soon as it exists. */
	onOutDir?: (dir: string) => void;
}

export interface Harness {
	outDir: string;
	workDir: string;
	transcriptsDir: string;
	redactor: Redactor;
	auth: ClaudeAuth;
	claudeBin: string;
	claudeVersion: string;
	model: string | undefined;
	server: RunningServer;
	alice: ClaudeDevice;
	bob: ClaudeDevice;
	/** collab device ids by name (alice, bob, carol). */
	ids: Record<"alice" | "bob" | "carol", string>;
	carol: ScriptedPeer;
	/** Sets a Claude device's report style (store write, no model). */
	setStyle(device: ClaudeDevice, style: ReportStyle): Promise<void>;
	/** Saves a text file (redacted) under the transcripts dir. */
	save(name: string, text: string): string;
	teardown(): Promise<string[]>;
}

/** Runs `claude --version` with a throwaway HOME and config dir. */
function findClaude(scratch: string): { bin: string; version: string } {
	const bin = process.env.COLLAB_E2E_CLAUDE_BIN || Bun.which("claude");
	if (!bin) throw new SetupError("claude is not on PATH");
	mkdirSync(scratch, { recursive: true, mode: 0o700 });
	const r = spawnSync(bin, ["--version"], {
		encoding: "utf8",
		timeout: 30_000,
		env: {
			...cleanBaseEnv(),
			HOME: scratch,
			CLAUDE_CONFIG_DIR: scratch,
			DISABLE_AUTOUPDATER: "1",
		},
	});
	if (r.status !== 0) throw new SetupError(`${bin} --version failed`);
	return { bin, version: r.stdout.trim() };
}

function buildPlugin(outdir: string, log: (l: string) => void): void {
	log("building the plugin");
	const r = spawnSync("bun", ["scripts/build-plugin.ts", "--outdir", outdir], {
		cwd: join(REPO_ROOT, "packages", "connector-claude-code"),
		encoding: "utf8",
		env: cleanBaseEnv(),
		timeout: 600_000,
	});
	if (r.status !== 0) {
		throw new SetupError(
			`plugin build failed: ${`${r.stdout}${r.stderr}`.slice(-1000)}`,
		);
	}
}

/** Kills processes whose command line or cwd is inside `dir` (Linux). */
export function killProcessesUnder(dir: string): number {
	if (process.platform !== "linux") return 0;
	let killed = 0;
	for (const entry of readdirSync("/proc")) {
		if (!/^\d+$/.test(entry)) continue;
		const pid = Number(entry);
		if (pid === process.pid) continue;
		let hit = false;
		try {
			const cmd = readFileSync(`/proc/${pid}/cmdline`, "utf8");
			hit = cmd.includes(dir);
			if (!hit) hit = readlinkSync(`/proc/${pid}/cwd`).startsWith(dir);
		} catch {
			continue;
		}
		if (!hit) continue;
		try {
			process.kill(pid, "SIGKILL");
			killed++;
		} catch {
			// gone or not ours
		}
	}
	return killed;
}

export async function setupHarness(options: HarnessOptions): Promise<Harness> {
	const { log } = options;
	const { redactor } = options;
	// Credential first: no point in building anything without one.
	const auth = resolveAuth(redactor);
	log(`credential: ${auth.source}`);

	const outDir = mkdtempSync(join(tmpdir(), "collab-e2e-claude-"));
	chmodSync(outDir, 0o700);
	options.onOutDir?.(outDir);
	const workDir = join(outDir, "work");
	const transcriptsDir = join(outDir, "transcripts");
	mkdirSync(workDir, { mode: 0o700 });
	mkdirSync(transcriptsDir, { mode: 0o700 });
	log(`output: ${outDir}`);

	const save = (name: string, text: string): string => {
		const p = join(transcriptsDir, name);
		writeFileSync(p, redactor.redact(text), { mode: 0o600 });
		return p;
	};

	// Registered before anything starts: removes the work dir (config dirs,
	// data dirs, the server database) and kills leftovers, keeps transcripts.
	onCleanup("work dir", () => {
		const killed = killProcessesUnder(workDir);
		if (killed > 0) log(`killed ${killed} leftover process(es)`);
		if (!options.keep) rmSync(workDir, { recursive: true, force: true });
	});

	const claude = findClaude(join(workDir, "claude-version"));
	log(`claude: ${claude.bin} (${claude.version})`);

	const pluginBuild = join(workDir, "plugin-build");
	if (options.pluginBuild) {
		if (!existsSync(join(options.pluginBuild, ".claude-plugin"))) {
			throw new SetupError(`${options.pluginBuild} is not a plugin build`);
		}
		cpSync(options.pluginBuild, pluginBuild, { recursive: true });
	} else {
		buildPlugin(pluginBuild, log);
	}

	const baseEnv = cleanBaseEnv();
	const server = await startRelayServer({
		serverDir: serverDir(),
		workDir,
		redactor,
		baseEnv,
	});
	onCleanup("server", async () => {
		await server.stop();
		try {
			save("server.log", readFileSync(server.logFile, "utf8"));
		} catch {
			// no log
		}
	});
	log(`server: ${server.url}`);
	const passwords = {
		alice: await server.createAccount("alice"),
		bob: await server.createAccount("bob"),
		carol: await server.createAccount("carol"),
	};

	const alice = createClaudeDevice({
		workDir,
		name: "alice",
		auth,
		baseEnv,
		scrub: options.scrub,
	});
	const bob = createClaudeDevice({
		workDir,
		name: "bob",
		auth,
		baseEnv,
		scrub: options.scrub,
	});
	for (const d of [alice, bob]) {
		seedGlobalConfig(d);
		installPlugin(d, pluginBuild, claude.bin);
		const check = checkInstall(d);
		if (!check.pluginInstalled || !check.pluginEnabled) {
			throw new SetupError(
				`${d.name}: the plugin is not installed and enabled`,
			);
		}
		if (check.credentialFiles.length > 0) {
			throw new SetupError(
				`${d.name}: a credential file appeared in the config dir`,
			);
		}
		log(
			`${d.name}: plugin installed, allow rules: ${check.allowRules.join(", ")}`,
		);
	}

	// collab devices: log in and connect in-process (no model).
	const names = {
		alice: new Map<string, string>(),
		bob: new Map<string, string>(),
		carol: new Map<string, string>(),
	};
	const carolDir = join(workDir, "carol", "collab-data");
	let carol: ScriptedPeer | undefined;
	const opened = async (name: "alice" | "bob" | "carol", dataDir: string) => {
		const d = await openDevice({ name, dataDir }, names[name]);
		// Closed on teardown (closing twice is harmless).
		onCleanup(`collab session ${name}`, () => {
			if (name === "carol" && carol) carol.close();
			else d.close();
		});
		return d;
	};
	const open: Record<"alice" | "bob" | "carol", OpenDevice> = {
		alice: await opened("alice", alice.dataDir),
		bob: await opened("bob", bob.dataDir),
		carol: await opened("carol", carolDir),
	};
	const ids = {
		alice: open.alice.deviceId,
		bob: open.bob.deviceId,
		carol: open.carol.deviceId,
	};
	for (const self of ["alice", "bob", "carol"] as const) {
		for (const other of ["alice", "bob", "carol"] as const) {
			if (self !== other) names[self].set(ids[other], other);
		}
	}
	for (const n of ["alice", "bob", "carol"] as const) {
		await loginDevice(open[n], server.url, passwords[n]);
	}
	await pair(open.alice, open.bob);
	await pair(open.alice, open.carol);
	await pair(open.bob, open.carol);
	for (const [a, b] of [
		["alice", "bob"],
		["alice", "carol"],
		["bob", "alice"],
		["bob", "carol"],
		["carol", "alice"],
		["carol", "bob"],
	] as const) {
		await waitForContact(open[a], ids[b]);
	}
	log("devices logged in and connected (alice, bob, carol)");
	setReportStyle(open.alice, "direct");
	setReportStyle(open.bob, "direct");
	// The Claude devices' sessions now run inside Claude Code only.
	open.alice.close();
	open.bob.close();
	carol = scriptedPeer(open.carol);

	return {
		outDir,
		workDir,
		transcriptsDir,
		redactor,
		auth,
		claudeBin: claude.bin,
		claudeVersion: claude.version,
		model: options.model,
		server,
		alice,
		bob,
		ids,
		carol,
		async setStyle(device, style) {
			const store = await openStore({ dataDir: device.dataDir });
			try {
				writeReportStyle(store.db, style);
			} finally {
				store.close();
			}
		},
		save,
		teardown: cleanupAll,
	};
}

/** The installed plugin binary of a device, or a setup error. */
export function pluginBinary(device: ClaudeDevice): string {
	const bin = installedBinary(device);
	if (!bin) throw new SetupError(`${device.name}: no installed plugin binary`);
	return bin;
}
