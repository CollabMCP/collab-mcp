// Runs `collab-codex mcp` from source under Bun and talks MCP over stdio as
// Codex does (no roots, the session in each call's _meta), and builds the
// single binary once to check that it starts.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { tempRoot } from "@collab-mcp/connector-core/testing";

const PKG = fileURLToPath(new URL("..", import.meta.url));
const MAIN = join(PKG, "src/main.ts");
const SID = "0190f3a2-7c1d-7000-8000-00000000c0de";

let root: { dir: string; done(): void };
beforeAll(() => {
	root = tempRoot("collab-codex-bin-");
});
afterAll(() => root.done());

function env(): Record<string, string> {
	return {
		PATH: process.env.PATH ?? "",
		HOME: root.dir,
		COLLAB_DATA_DIR: join(root.dir, "data"),
		COLLAB_KEYSTORE: "file",
		COLLAB_DESKTOP_NOTIFY: "0",
		COLLAB_WATCH: "0",
	};
}

function talk(
	cmd: string,
	args: string[],
	messages: object[],
	count: number,
): Promise<Array<Record<string, unknown>>> {
	return new Promise((resolve, reject) => {
		const child = spawn(cmd, args, { env: env(), cwd: root.dir });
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

const MESSAGES = [
	{
		jsonrpc: "2.0",
		id: 1,
		method: "initialize",
		params: {
			protocolVersion: "2025-06-18",
			capabilities: { elicitation: { form: {}, url: {} } },
			clientInfo: { name: "codex-mcp-client", version: "test" },
		},
	},
	{ jsonrpc: "2.0", method: "notifications/initialized" },
	{ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
	{
		jsonrpc: "2.0",
		id: 3,
		method: "tools/call",
		params: {
			name: "account",
			arguments: { action: "status" },
			_meta: { sessionId: SID, threadId: SID, callId: "call-1" },
		},
	},
];

test("collab-codex mcp from source: tools, sandbox capability, dialogs off without a protecting sandbox", async () => {
	const answers = await talk(process.execPath, [MAIN, "mcp"], MESSAGES, 3);
	const init = answers.find((a) => a.id === 1)?.result as {
		serverInfo: { name: string };
		capabilities: { experimental?: Record<string, unknown> };
	};
	expect(init.serverInfo.name).toBe("collab");
	expect(init.capabilities.experimental).toHaveProperty("codex/sandbox-state");
	const list = answers.find((a) => a.id === 2)?.result as
		| { tools: Array<{ name: string }> }
		| undefined;
	const tools = (list?.tools ?? []).map((t) => t.name);
	expect(tools).toContain("session_hook");
	expect(tools).toContain("open_task");
	const status = answers.find((a) => a.id === 3)?.result as {
		content: Array<{ text: string }>;
	};
	expect(status.content[0]?.text).toContain("Dialogs: not available (");
}, 60_000);

test("the single binary builds and runs", () => {
	const out = join(root.dir, "collab-codex");
	const b = spawnSync(
		process.execPath,
		[join(PKG, "scripts/build-binary.ts"), "--outfile", out],
		{ encoding: "utf8", timeout: 180_000 },
	);
	expect(b.status).toBe(0);
	const r = spawnSync(out, ["version", "--json"], {
		env: env(),
		encoding: "utf8",
		timeout: 30_000,
	});
	expect(r.status).toBe(0);
	expect(JSON.parse(r.stdout)).toHaveProperty("version");
}, 200_000);
