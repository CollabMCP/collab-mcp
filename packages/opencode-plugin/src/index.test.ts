import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	type CollabPlugin,
	type CollabPluginContext,
	type CollabPluginOptions,
	collabPlugin,
} from "./index.ts";

const FAKE = fileURLToPath(
	new URL("./fixtures/fake-connector.ts", import.meta.url),
);

let dir: string;
let log: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "collab-oc-plugin-"));
	log = join(dir, "runs.jsonl");
	process.env.FAKE_LOG = log;
});
afterEach(() => {
	delete process.env.FAKE_LOG;
	rmSync(dir, { recursive: true, force: true });
});

type Hook = (input: {
	sessionID: string;
	system?: Array<{ type: "text"; text: string }>;
}) => Promise<void> | void;

function fakeContext(parents: Record<string, string> = {}) {
	const hooks: Record<string, Hook> = {};
	const servers: Record<string, Record<string, unknown>> = {};
	let evaluate: ((e: { action: string; effect: string }) => void) | undefined;
	const synthetic: Array<{
		sessionID: string;
		text: string;
		resume?: boolean;
	}> = [];
	const ctx: CollabPluginContext = {
		location: { directory: dir },
		mcp: {
			async transform(cb) {
				cb({
					set: (name, config) => {
						servers[name] = config;
					},
				});
			},
		},
		permission: {
			async hook(_name, cb) {
				evaluate = cb;
			},
		},
		session: {
			async get({ sessionID }) {
				return { parentID: parents[sessionID] ?? null };
			},
			async synthetic(input) {
				synthetic.push(input);
			},
			async hook(name, cb) {
				hooks[name] = cb;
			},
		},
	};
	return {
		ctx,
		hooks,
		servers,
		synthetic,
		evaluate: (action: string, effect: string) => {
			const e = { action, effect };
			evaluate?.(e);
			return e.effect;
		},
	};
}

const OPTIONS: CollabPluginOptions = {
	command: [process.execPath, FAKE],
	environment: { COLLAB_DATA_DIR: "/data" },
};

function runs(): Array<{ args: string[]; payload?: Record<string, unknown> }> {
	try {
		return readFileSync(log, "utf8")
			.trim()
			.split("\n")
			.filter(Boolean)
			.map((l) => JSON.parse(l));
	} catch {
		return [];
	}
}

async function until(check: () => boolean, ms = 5_000) {
	const end = Date.now() + ms;
	while (!check()) {
		if (Date.now() > end) throw new Error("timeout");
		await new Promise((r) => setTimeout(r, 20));
	}
}

async function withPlugin(
	plugin: CollabPlugin,
	fn: (f: ReturnType<typeof fakeContext>) => Promise<void>,
	parents: Record<string, string> = {},
) {
	const f = fakeContext(parents);
	const dispose = await plugin.setup(f.ctx);
	try {
		await fn(f);
	} finally {
		await dispose();
	}
}

test("the plugin is self-contained: its source runs on its own", () => {
	const make = new Function(`return (${collabPlugin.toString()});`)() as (
		o: CollabPluginOptions,
	) => CollabPlugin;
	expect(make(OPTIONS).id).toBe("collab");
});

test("registers the MCP server and the permission rules", async () => {
	await withPlugin(collabPlugin(OPTIONS), async (f) => {
		expect(f.servers.collab).toEqual({
			type: "local",
			command: [process.execPath, FAKE, "mcp"],
			environment: { COLLAB_DATA_DIR: "/data" },
			codemode: false,
			protocol: "legacy",
			pool: false,
		});
		expect(f.evaluate("collab_send_message", "allow")).toBe("ask");
		expect(f.evaluate("collab_policy", "allow")).toBe("ask");
		expect(f.evaluate("collab_inbox", "ask")).toBe("allow");
		expect(f.evaluate("collab_open_task", "ask")).toBe("allow");
		expect(f.evaluate("collab_send_message", "deny")).toBe("deny");
		expect(f.evaluate("collab_inbox", "deny")).toBe("deny");
		expect(f.evaluate("shell", "allow")).toBe("allow");
	});
});

test("prompt: context for the turn; idle: one continuation, then the watcher", async () => {
	await withPlugin(collabPlugin(OPTIONS), async (f) => {
		await f.hooks.prompt?.({ sessionID: "ses_1" });
		const promptRun = runs().find((r) => r.args[1] === "user-prompt-submit");
		expect(promptRun?.args).toEqual([
			"hook",
			"user-prompt-submit",
			"--adapter",
			"opencode",
		]);
		expect(promptRun?.payload).toEqual({ session_id: "ses_1", cwd: dir });
		// The install's environment reaches the hook process.
		expect((promptRun as { dataDir?: string }).dataDir).toBe("/data");
		const system: Array<{ type: "text"; text: string }> = [];
		await f.hooks.context?.({ sessionID: "ses_1", system });
		expect(system).toEqual([{ type: "text", text: "CTX" }]);
		const other: Array<{ type: "text"; text: string }> = [];
		await f.hooks.context?.({ sessionID: "ses_2", system: other });
		expect(other).toEqual([]);
		// About to go idle: continue once.
		await f.hooks["experimental.idle"]?.({ sessionID: "ses_1" });
		expect(f.synthetic).toHaveLength(1);
		expect(f.synthetic[0]).toMatchObject({ sessionID: "ses_1", text: "MORE" });
		await f.hooks["experimental.idle"]?.({ sessionID: "ses_1" });
		expect(f.synthetic).toHaveLength(1);
		const stops = runs().filter((r) => r.args[1] === "stop");
		expect(stops.map((r) => r.payload?.stop_hook_active)).toEqual([
			false,
			true,
		]);
		// Idle now: the turn's context is gone and the watcher may wake it.
		const after: Array<{ type: "text"; text: string }> = [];
		await f.hooks.context?.({ sessionID: "ses_1", system: after });
		expect(after).toEqual([]);
		await until(() => f.synthetic.length === 2);
		expect(f.synthetic[1]).toMatchObject({
			sessionID: "ses_1",
			text: "WAKE",
			resume: true,
		});
	});
});

test("subagent sessions are left alone", async () => {
	await withPlugin(
		collabPlugin(OPTIONS),
		async (f) => {
			await f.hooks.prompt?.({ sessionID: "ses_child" });
			await f.hooks["experimental.idle"]?.({ sessionID: "ses_child" });
			expect(runs().filter((r) => r.args[0] === "hook")).toEqual([]);
			expect(f.synthetic).toEqual([]);
		},
		{ ses_child: "ses_root" },
	);
});
