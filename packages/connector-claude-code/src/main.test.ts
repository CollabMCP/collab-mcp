// Assembles the plugin (single binary included) and talks MCP to `collab-claude mcp` over stdio;
// also runs the entry point from source under Bun.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { tempRoot } from "./fixtures/harness.ts";

const PKG = fileURLToPath(new URL("..", import.meta.url));
const MAIN = join(PKG, "src/main.ts");
/** The literal placeholder Claude Code expands in .mcp.json. */
const PLUGIN_ROOT = ["$", "{CLAUDE_PLUGIN_ROOT}"].join("");

let root: { dir: string; done(): void };
let pluginOut: string;
let binary: string;
let mcpCommand: { command: string; args: string[] };

beforeAll(() => {
	root = tempRoot("collab-cc-bin-");
	// Assembles the plugin (which compiles the binary).
	pluginOut = join(root.dir, "plugin-out");
	const r = spawnSync(
		process.execPath,
		[join(PKG, "scripts/build-plugin.ts"), "--outdir", pluginOut],
		{ encoding: "utf8", timeout: 180_000 },
	);
	if (r.status !== 0) throw new Error(`build failed: ${r.stderr}`);
	// The binary the plugin's .mcp.json starts (its folder may be renamed).
	const mcp = JSON.parse(
		readFileSync(join(pluginOut, "plugin/.mcp.json"), "utf8"),
	) as { mcpServers: { collab: { command: string; args: string[] } } };
	mcpCommand = mcp.mcpServers.collab;
	binary = mcpCommand.command.replace(PLUGIN_ROOT, join(pluginOut, "plugin"));
}, 200_000);
afterAll(() => {
	root.done();
});

function env(name: string): Record<string, string> {
	return {
		PATH: process.env.PATH ?? "",
		HOME: root.dir,
		COLLAB_DATA_DIR: join(root.dir, name),
		COLLAB_KEYSTORE: "file",
		COLLAB_DESKTOP_NOTIFY: "0",
		CLAUDE_CODE_SESSION_ID: `bin-${name}`,
		CLAUDE_PROJECT_DIR: root.dir,
	};
}

/** Sends JSON-RPC lines and collects answers until `count` responses arrived. */
function talk(
	cmd: string,
	args: string[],
	envVars: Record<string, string>,
	messages: object[],
	count: number,
): Promise<Array<Record<string, unknown>>> {
	return new Promise((resolve, reject) => {
		const child = spawn(cmd, args, { env: envVars });
		const answers: Array<Record<string, unknown>> = [];
		let buf = "";
		let stderr = "";
		const timer = setTimeout(() => {
			child.kill();
			reject(new Error(`timeout; stderr: ${stderr}`));
		}, 30_000);
		child.stderr.on("data", (d) => {
			stderr += String(d);
		});
		child.stdout.on("data", (d) => {
			buf += String(d);
			let nl = buf.indexOf("\n");
			while (nl >= 0) {
				const line = buf.slice(0, nl);
				buf = buf.slice(nl + 1);
				nl = buf.indexOf("\n");
				if (!line.trim()) continue;
				const msg = JSON.parse(line) as Record<string, unknown>;
				if ("id" in msg && !("method" in msg)) answers.push(msg);
				if (answers.length >= count) {
					clearTimeout(timer);
					child.stdin.end();
					child.on("exit", (code) => {
						if (code !== 0) reject(new Error(`exit ${code}: ${stderr}`));
						else resolve(answers);
					});
				}
			}
		});
		for (const m of messages) child.stdin.write(`${JSON.stringify(m)}\n`);
	});
}

const INIT = [
	{
		jsonrpc: "2.0",
		id: 1,
		method: "initialize",
		params: {
			protocolVersion: "2025-11-25",
			capabilities: {},
			clientInfo: { name: "claude-code", version: "test" },
		},
	},
	{ jsonrpc: "2.0", method: "notifications/initialized" },
	{
		jsonrpc: "2.0",
		id: 2,
		method: "tools/call",
		params: { name: "account", arguments: { action: "status" } },
	},
];

function checkAnswers(answers: Array<Record<string, unknown>>) {
	const init = answers.find((a) => a.id === 1)?.result as {
		serverInfo: { name: string };
	};
	expect(init.serverInfo.name).toBe("collab");
	const status = answers.find((a) => a.id === 2)?.result as {
		content: Array<{ text: string }>;
	};
	expect(status.content[0]?.text).toContain("Logged in: no");
	// No elicitation capability: headless.
	expect(status.content[0]?.text).toContain("Dialogs: not available");
}

describe("collab-claude binary of the assembled plugin", () => {
	test("the plugin's .mcp.json command answers initialize and a tool call, exits on stdin close", async () => {
		expect(mcpCommand.command).toMatch(
			/^\$\{CLAUDE_PLUGIN_ROOT\}\/[a-z]+\/collab-claude$/,
		);
		expect(mcpCommand.args).toEqual(["mcp"]);
		const answers = await talk(binary, mcpCommand.args, env("bin"), INIT, 2);
		checkAnswers(answers);
	}, 60_000);

	test("other commands go to the collab CLI", () => {
		const r = spawnSync(binary, ["version", "--json"], {
			env: env("bin"),
			encoding: "utf8",
			timeout: 30_000,
		});
		expect(r.status).toBe(0);
		expect(JSON.parse(r.stdout)).toHaveProperty("version");
	});

	test("hook runs never fail towards the harness", () => {
		const r = spawnSync(binary, ["hook", "no-such-event"], {
			env: env("bin"),
			encoding: "utf8",
			input: "{}",
			timeout: 30_000,
		});
		expect(r.status).toBe(0);
		expect(r.stdout).toBe("");
	});
});

test("the entry point runs from source under Bun", async () => {
	const answers = await talk(
		process.execPath,
		[MAIN, "mcp"],
		env("src"),
		INIT,
		2,
	);
	checkAnswers(answers);
}, 60_000);

test("under Codex (PLUGIN_ROOT set, no Claude Code session) the binary does nothing", () => {
	const codexEnv = {
		...env("codex"),
		CLAUDE_CODE_SESSION_ID: "",
		PLUGIN_ROOT: root.dir,
	};
	const mcp = spawnSync(process.execPath, [MAIN, "mcp"], {
		env: codexEnv,
		encoding: "utf8",
		input: "",
		timeout: 30_000,
	});
	expect(mcp.status).toBe(1);
	expect(mcp.stdout).toBe("");
	expect(mcp.stderr).toContain("collab-codex");
	const hook = spawnSync(
		process.execPath,
		[MAIN, "hook", "stop", "--adapter", "claude-code"],
		{ env: codexEnv, encoding: "utf8", input: "{}", timeout: 30_000 },
	);
	expect(hook.status).toBe(0);
	expect(hook.stdout).toBe("");
});
