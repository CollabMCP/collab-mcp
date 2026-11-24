// Runs the real entry point (src/main.ts) under Node with type stripping, the
// way the CLI runs without Bun. Skipped when no Node with type stripping is
// on PATH.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { tempDir } from "./fixtures/io.ts";
import { DEFAULT_HOOK_STDIN_TIMEOUT_MS } from "./hook/stdin.ts";
import { CLI_VERSION } from "./version.ts";

const MAIN = fileURLToPath(new URL("./main.ts", import.meta.url));

function nodeStrips(): boolean {
	const probe = spawnSync(
		"node",
		[
			"-e",
			"process.stdout.write(String(Boolean(process.features.typescript)))",
		],
		{ encoding: "utf8" },
	);
	return probe.status === 0 && probe.stdout === "true";
}
const hasNode = nodeStrips();

// CI sets COLLAB_REQUIRE_NODE=1 so a missing or too old Node fails instead
// of skipping the suite.
test.if(process.env.COLLAB_REQUIRE_NODE === "1")(
	"node with type stripping is on PATH",
	() => {
		expect(hasNode).toBe(true);
	},
);

let tmp: { dir: string; done: () => void };
beforeAll(() => {
	tmp = tempDir("collab-node-");
});
afterAll(() => tmp.done());

function node(args: string[], input?: string, timeout = 20_000) {
	const env: Record<string, string> = {
		PATH: process.env.PATH ?? "",
		HOME: tmp.dir,
		COLLAB_DATA_DIR: join(tmp.dir, "data"),
		COLLAB_KEYSTORE: "file",
	};
	return spawnSync("node", [MAIN, ...args], {
		encoding: "utf8",
		env,
		timeout,
		...(input !== undefined ? { input } : {}),
	});
}

describe.skipIf(!hasNode)("collab under node", () => {
	test("version", () => {
		const r = node(["version", "--json"]);
		expect(r.stderr).toBe("");
		expect(r.status).toBe(0);
		const data = JSON.parse(r.stdout);
		expect(data.version).toBe(CLI_VERSION);
		expect(data.runtime.name).toBe("node");
	});

	test("status --json creates the device with the node:sqlite driver", () => {
		const r = node(["status", "--json"]);
		expect(r.stderr).toBe("");
		expect(r.status).toBe(0);
		const data = JSON.parse(r.stdout);
		expect(data.store.driver).toBe("node");
		expect(data.device.created).toBe(true);
		const again = JSON.parse(node(["status", "--json"]).stdout);
		expect(again.device).toMatchObject({ id: data.device.id, created: false });
	});

	test("exit codes: usage 2, error 1", () => {
		expect(node(["nope"]).status).toBe(2);
		// Not logged in: sending needs a server.
		expect(node(["send", "bob", "hi"]).status).toBe(1);
	});

	test("hook with invalid input prints nothing and exits 0", () => {
		const r = node(["hook", "stop"], "not json");
		expect(r.status).toBe(0);
		expect(r.stdout).toBe("");
		expect(r.stderr).toBe("");
	});

	test("hook mode starts before parsing: a bad flag before hook is silent", () => {
		for (const args of [
			["--json", "--bogus", "hook", "stop"],
			["--bogus", "hook", "stop"],
		]) {
			const r = node(args, "{}");
			expect(r.status).toBe(0);
			expect(r.stdout).toBe("");
			expect(r.stderr).toBe("");
		}
	});

	test("hook exits 0 when the harness never closes stdin", async () => {
		const child = spawn("node", [MAIN, "hook", "session-start"], {
			env: {
				PATH: process.env.PATH ?? "",
				HOME: tmp.dir,
				COLLAB_DATA_DIR: join(tmp.dir, "data"),
			},
			stdio: ["pipe", "pipe", "pipe"],
		});
		child.stdin.write('{"partial":');
		let stdout = "";
		child.stdout.on("data", (d) => {
			stdout += String(d);
		});
		const started = Date.now();
		const code = await new Promise<number | null>((resolve) =>
			child.on("exit", (c) => resolve(c)),
		);
		child.stdin.destroy();
		expect(code).toBe(0);
		expect(stdout).toBe("");
		expect(Date.now() - started).toBeLessThan(
			DEFAULT_HOOK_STDIN_TIMEOUT_MS + 5_000,
		);
	}, 15_000);
});
