import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import {
	emptyContactDirectory,
	requestTaskApproval,
} from "@collab-mcp/client-core";
import { scaled } from "@collab-mcp/client-core/testing";
import {
	type ConnectorRuntime,
	FAST_ACCEPT_MS,
	findHookInstance,
} from "@collab-mcp/connector-core";
import {
	type Harness,
	startHarness,
	type TestDevice,
	tempRoot,
	testDevice,
} from "@collab-mcp/connector-core/testing";
import { newId } from "@collab-mcp/protocol";
import type { ElicitResult } from "@modelcontextprotocol/sdk/types.js";
import { opencodeAdapter } from "./adapter.ts";
import { runConnectorCli } from "./cli.ts";
import { pluginSource } from "./install.ts";
import {
	DIALOGS_ENV,
	opencodePolicyOnlyProfile,
	opencodeProfile,
	profileFor,
	RESOLVE,
} from "./profile.ts";
import { createOpencodeMcpServer } from "./server.ts";
import { BUSY_MAX_MS, parseWatchLine, runWatch, wake } from "./watch.ts";

describe("profile", () => {
	test("default: dialogs (the elicitation capability decides), no unattended tasks", () => {
		for (const env of [{}, { [DIALOGS_ENV]: "1" }]) {
			const p = profileFor(env);
			expect(p).toBe(opencodeProfile);
			expect(p.readEnv(env).interactive).toBeUndefined();
			expect(p.readEnv(env).acceptsUnattendedTasks).toBe(false);
			expect(p.texts.decisionsElsewhere).toBeUndefined();
		}
	});

	test("--no-dialogs: policy only, policy-allowed tasks run here", () => {
		const env = { [DIALOGS_ENV]: "0" };
		const p = profileFor(env);
		expect(p).toBe(opencodePolicyOnlyProfile);
		expect(p.readEnv(env).interactive).toBe(false);
		expect(p.readEnv(env).acceptsUnattendedTasks).toBe(true);
		// Any value but "1" is the stricter mode.
		for (const v of ["false", "off", ""]) {
			expect(profileFor({ [DIALOGS_ENV]: v })).toBe(opencodePolicyOnlyProfile);
		}
		// COLLAB_INTERACTIVE=1 does not turn dialogs on.
		expect(p.readEnv({ ...env, COLLAB_INTERACTIVE: "1" }).interactive).toBe(
			false,
		);
	});
});

describe("MCP server", () => {
	let root: { dir: string; done(): void };
	let h: Harness | undefined;
	beforeEach(() => {
		root = tempRoot();
	});
	afterEach(async () => {
		await h?.close();
		h = undefined;
		root.done();
	});

	const start = async (
		env: Record<string, string>,
		elicit?: (params: { message: string }) => Promise<ElicitResult>,
	) => {
		h = await startHarness(root.dir, {
			profile: profileFor(env),
			envFor: () => ({}),
			env,
			createServer: createOpencodeMcpServer,
			...(elicit ? { elicit: elicit as never } : {}),
		});
		return h;
	};

	function insertTask(rt: ConnectorRuntime): string {
		const itemId = newId();
		rt.store.db.transaction((tx) => {
			rt.session.inbox.insert(
				tx,
				{
					senderDeviceId: "AAAAAAAAAAAAAAAAAAAAAA",
					itemId,
					payload: {
						kind: "task_request",
						taskId: newId(),
						threadId: newId(),
						title: "SECRET title",
						instructions: "SECRET",
						deliveryClass: "durable",
					} as never,
					deliveryClass: "durable",
					createdMs: Date.now(),
					policyEffect: "ask",
					policyResultCheck: false,
					needsDialog: true,
				},
				Date.now(),
			);
		});
		return itemId;
	}

	test("default: an opencode instance of its OpenCode server that shows dialogs", async () => {
		const harness = await start({ [DIALOGS_ENV]: "1" });
		const p = (await harness.rt()).profile;
		expect(p?.harness).toBe("opencode");
		expect(p?.harnessPid).toBe(process.ppid);
		expect(p?.canPrompt).toBe(true);
		expect(p?.acceptsUnattendedTasks).toBe(false);
		const status = await harness.call("account", { action: "status" });
		expect(status.text).toContain("Dialogs: available");
		// A waiting request is something to open with the approval dialog.
		insertTask(await harness.rt());
		const list = await harness.call("inbox", { action: "list" });
		expect(list.text).toContain("Call open_task");
		expect(list.text).not.toContain("waits for a Claude Code or Codex session");
		expect(list.text).not.toContain("SECRET");
	});

	test("default: the approval dialog shows the request with its review file", async () => {
		let reviewed = "";
		const harness = await start({}, async (params) => {
			// A person needs time to answer (fast accepts are dismissed).
			await new Promise((r) => setTimeout(r, scaled(FAST_ACCEPT_MS + 50)));
			const file = /^Full request: (.+)$/m.exec(params.message)?.[1] ?? "";
			const path = file.replace(/^~/, process.env.HOME ?? "");
			reviewed = readFileSync(path, "utf8");
			return {
				action: "accept",
				content: { choice: "allow_once", resultCheck: true },
			} as ElicitResult;
		});
		const rt = await harness.rt();
		const outcome = await requestTaskApproval(
			rt.store,
			emptyContactDirectory,
			harness.server.bridge,
			{
				deviceId: "AAAAAAAAAAAAAAAAAAAAAA",
				title: "Run the tests",
				instructions: "All of them.",
			},
		);
		expect(outcome.status).toBe("answered");
		expect(reviewed).toContain("All of them.");
		expect(harness.elicitations[0]?.message).toContain("collab: task from ");
	});

	test("--no-dialogs: no dialog items, waiting requests listed as waiting elsewhere", async () => {
		const harness = await start({ [DIALOGS_ENV]: "0" });
		const rt = await harness.rt();
		expect(rt.profile?.canPrompt).toBe(false);
		expect(rt.profile?.acceptsUnattendedTasks).toBe(true);
		const status = await harness.call("account", { action: "status" });
		expect(status.text).toContain(
			"Dialogs: not available (collab was installed",
		);
		const itemId = insertTask(rt);
		const list = await harness.call("inbox", { action: "list" });
		expect(list.text).toContain("waits for a Claude Code or Codex session");
		expect(list.text).not.toContain("Call open_task");
		expect(list.text).not.toContain("SECRET");
		const open = await harness.call("open_task", { task: itemId });
		expect(open.text).not.toContain("SECRET");
		expect(harness.elicitations).toHaveLength(0);
	});
});

describe("hook adapter", () => {
	test("maps the plugin's payload and prints the neutral JSON line", () => {
		expect(
			opencodeAdapter.normalize?.("stop", {
				session_id: "ses_1",
				cwd: "/p",
				stop_hook_active: true,
			}),
		).toEqual({
			harnessSessionId: "ses_1",
			workspace: "/p",
			alreadyContinued: true,
		});
		expect(
			opencodeAdapter.normalize?.("user-prompt-submit", { session_id: 5 }),
		).toEqual({ alreadyContinued: false });
		const input = {
			event: "stop" as const,
			payload: {},
			alreadyContinued: false,
		};
		expect(opencodeAdapter.format("stop", { continueReason: "x" }, input)).toBe(
			`${JSON.stringify({ event: "stop", continueReason: "x" })}\n`,
		);
		expect(opencodeAdapter.format("stop", {}, input)).toBeUndefined();
	});
});

describe("hooks and watcher against a device", () => {
	let dev: TestDevice;
	beforeEach(async () => {
		dev = await testDevice({ harnessId: "opencode", sessionId: "ses_1" });
	});
	afterEach(() => dev.close());

	async function hook(event: string, payload: Record<string, unknown>) {
		const out: string[] = [];
		const stdin = new PassThrough();
		stdin.end(JSON.stringify(payload));
		const code = await runConnectorCli(
			["hook", event, "--adapter", "opencode"],
			{
				env: { ...dev.env },
				io: {
					stdin,
					stdout: { write: (c: string) => out.push(c) },
					stderr: { write: () => {} },
				},
			},
		);
		expect(code).toBe(0);
		return out.join("");
	}

	test("a prompt hook reports new items once, metadata only", async () => {
		const bob = dev.addContact("bob");
		dev.deliver(bob, "message");
		const out = await hook("user-prompt-submit", { session_id: "ses_1" });
		const line = JSON.parse(out) as { event: string; context: string };
		expect(line.event).toBe("user-prompt-submit");
		expect(line.context).toContain("collab: new for this session");
		expect(out).not.toContain("SECRET");
		expect(await hook("user-prompt-submit", { session_id: "ses_1" })).toBe("");
	});

	test("the watcher wakes an idle session once, never a busy one", () => {
		const bob = dev.addContact("bob");
		dev.deliver(bob, "message");
		const t = dev.clock.t;
		const busy = {
			sessionId: "ses_1",
			busy: true,
			busySince: t,
			cwd: undefined,
		};
		expect(wake(dev.view, busy, t)).toBeUndefined();
		const idle = { ...busy, busy: false };
		const w = wake(dev.view, idle, t);
		expect(w?.text).toContain("collab: new for this session: 1 message");
		expect(w?.text).not.toContain("SECRET");
		expect(w?.keys).toHaveLength(1);
		expect(wake(dev.view, idle, t)).toBeUndefined();
	});

	test("a turn that never went idle (interrupted) stops blocking wakes", () => {
		const bob = dev.addContact("bob");
		dev.deliver(bob, "message");
		const t = dev.clock.t;
		const stuck = {
			sessionId: "ses_1",
			busy: true,
			busySince: t,
			cwd: undefined,
		};
		expect(wake(dev.view, stuck, t + BUSY_MAX_MS - 1)).toBeUndefined();
		expect(wake(dev.view, stuck, t + BUSY_MAX_MS + 1)?.text).toContain(
			"1 message",
		);
	});

	test("hooks of one OpenCode server find the instance of their own folder", () => {
		// Two folders of one OpenCode server: same harness pid, two instances.
		const other = newId();
		const here = dev.view.dispatcher.listInstances()[0];
		dev.view.dispatcher.register({
			instanceId: dev.instanceId,
			canPrompt: false,
			harness: "opencode",
			harnessPid: process.ppid,
			workspace: { folders: [join(dev.root, "a")] },
		});
		dev.view.dispatcher.register({
			instanceId: other,
			canPrompt: false,
			harness: "opencode",
			harnessPid: process.ppid,
			workspace: { folders: [join(dev.root, "b")] },
		});
		expect(here).toBeDefined();
		const find = (cwd: string) =>
			findHookInstance(
				dev.view,
				{ harnessSessionId: "ses_new", workspace: cwd },
				{ ...RESOLVE, ancestors: () => [process.ppid] },
			)?.instanceId;
		expect(find(join(dev.root, "a"))).toBe(dev.instanceId);
		expect(find(join(dev.root, "b"))).toBe(other);
		expect(find(join(dev.root, "c"))).toBeUndefined();
	});

	test("the watcher logs how it ended (not the budget), without content", async () => {
		const log = () => {
			try {
				return readFileSync(join(dev.dataDir, "hook-errors.log"), "utf8");
			} catch {
				return "";
			}
		};
		const stdin = new PassThrough();
		const run = runWatch({
			env: dev.env,
			platform: process.platform,
			stdin,
			write: () => {},
			openView: async () => ({ ...dev.view, close() {} }),
			pollMs: 1,
		});
		stdin.write('{"session_id":"ses_1234567890","busy":true}\n');
		await new Promise((r) => setTimeout(r, 20));
		stdin.end();
		expect(await run).toBe("harness_gone");
		expect(log()).toMatch(/watch harness_gone session=ses_1234 ran=\d+s\n$/);
		const budget = await runWatch({
			env: dev.env,
			platform: process.platform,
			stdin: new PassThrough(),
			write: () => {},
			openView: async () => ({ ...dev.view, close() {} }),
			pollMs: 1,
			budgetMs: 1,
		});
		expect(budget).toBe("budget");
		expect(log().match(/watch /g)).toHaveLength(1);
	});

	test("lines from the plugin are checked", () => {
		expect(parseWatchLine('{"session_id":"ses_1","busy":false}')).toEqual({
			type: "state",
			sessionId: "ses_1",
			busy: false,
			cwd: undefined,
		});
		expect(parseWatchLine('{"release":["a/b",7]}')).toEqual({
			type: "release",
			keys: ["a/b"],
		});
		expect(parseWatchLine('{"session_id":"a\\nb"}')).toBeUndefined();
		expect(parseWatchLine("nope")).toBeUndefined();
	});
});

describe("install", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "collab-oc-install-"));
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	async function run(argv: string[], env: Record<string, string> = {}) {
		const out: string[] = [];
		const err: string[] = [];
		const stdin = new PassThrough();
		stdin.end("");
		const code = await runConnectorCli(argv, {
			env: {
				OPENCODE_CONFIG_DIR: dir,
				COLLAB_DATA_DIR: join(dir, "data"),
				...env,
			},
			io: {
				stdin,
				stdout: { write: (c: string) => out.push(c) },
				stderr: { write: (c: string) => err.push(c) },
			},
		});
		return { code, stdout: out.join(""), stderr: err.join("") };
	}

	test("the plugin file loads and carries this install's options", async () => {
		const file = join(dir, "plugin.js");
		writeFileSync(
			file,
			pluginSource({
				command: ["/x/collab-opencode"],
				environment: { A: "1" },
			}),
		);
		const mod = (await import(file)) as { default: { id: string } };
		expect(mod.default.id).toBe("collab");
		expect(readFileSync(file, "utf8")).toContain('"/x/collab-opencode"');
	});

	test("install: plugin with dialogs and the warning, global policies; remove undoes both", async () => {
		writeFileSync(
			join(dir, "opencode.json"),
			JSON.stringify({
				model: "x/y",
				policies: [{ action: "provider.use", resource: "z", effect: "deny" }],
			}),
		);
		const r = await run(["install"]);
		expect(r.code).toBe(0);
		expect(r.stdout).toContain(
			"Dialogs are on. WARNING: In OpenCode the agent runs an unsandboxed shell",
		);
		expect(r.stdout).toContain("not against a deliberately misbehaving agent");
		const text = readFileSync(join(dir, "plugins", "collab.js"), "utf8");
		expect(text).toContain(JSON.stringify(join(dir, "data")));
		expect(text).toContain(`"${DIALOGS_ENV}":"1"`);
		const config = JSON.parse(readFileSync(join(dir, "opencode.json"), "utf8"));
		expect(config.model).toBe("x/y");
		const resources = config.policies.map(
			(p: { resource: string }) => p.resource,
		);
		expect(resources).toContain("z");
		expect(resources).toContain(
			`read:${join(dir, "data").replaceAll("\\", "/")}*`,
		);
		expect(resources).toContain("shell:collab*");
		// Again: no duplicates.
		await run(["install"]);
		const again = JSON.parse(readFileSync(join(dir, "opencode.json"), "utf8"));
		expect(again.policies).toHaveLength(config.policies.length);
		expect((await run(["install", "--remove"])).code).toBe(0);
		const back = JSON.parse(readFileSync(join(dir, "opencode.json"), "utf8"));
		expect(back).toEqual({
			model: "x/y",
			policies: [{ action: "provider.use", resource: "z", effect: "deny" }],
		});
		expect((await run(["install", "--remove"])).stdout).toContain(
			"Nothing to remove",
		);
	});

	test("install --no-dialogs: policy only, same policies", async () => {
		const r = await run(["install", "--no-dialogs"]);
		expect(r.code).toBe(0);
		expect(r.stdout).toContain("Dialogs are off (--no-dialogs)");
		expect(r.stdout).not.toContain("WARNING");
		expect(readFileSync(join(dir, "plugins", "collab.js"), "utf8")).toContain(
			`"${DIALOGS_ENV}":"0"`,
		);
		const config = JSON.parse(readFileSync(join(dir, "opencode.json"), "utf8"));
		expect(config.policies.length).toBeGreaterThan(0);
	});

	test("only the rules install added are removed; a new data dir replaces the old rules", async () => {
		const mine = {
			action: "tool.use",
			resource: "shell:collab*",
			effect: "deny",
		};
		writeFileSync(
			join(dir, "opencode.json"),
			JSON.stringify({ policies: [mine] }),
		);
		await run(["install"]);
		await run(["install"], { COLLAB_DATA_DIR: join(dir, "other") });
		const config = JSON.parse(readFileSync(join(dir, "opencode.json"), "utf8"));
		const resources: string[] = config.policies.map(
			(x: { resource: string }) => x.resource,
		);
		expect(resources.filter((r) => r === "shell:collab*")).toHaveLength(1);
		expect(
			resources.some((r) => r.includes(`${dir}/data`.replaceAll("\\", "/"))),
		).toBe(false);
		expect(
			resources.some((r) => r.includes(`${dir}/other`.replaceAll("\\", "/"))),
		).toBe(true);
		await run(["install", "--remove"]);
		expect(
			JSON.parse(readFileSync(join(dir, "opencode.json"), "utf8")),
		).toEqual({
			policies: [mine],
		});
	});

	test("a policies value that is not a list stops the install", async () => {
		writeFileSync(join(dir, "opencode.json"), JSON.stringify({ policies: {} }));
		const r = await run(["install"]);
		expect(r.code).not.toBe(0);
		expect(r.stderr).toContain("not a list");
		expect(existsSync(join(dir, "plugins", "collab.js"))).toBe(false);
	});

	test("a JSONC config is never rewritten: the rules are printed", async () => {
		writeFileSync(join(dir, "opencode.jsonc"), "{ // mine\n}\n");
		const r = await run(["install"]);
		expect(r.code).toBe(1);
		expect(r.stdout).toContain("was not changed (it is JSONC");
		expect(r.stdout).toContain("shell:collab*");
		expect(readFileSync(join(dir, "opencode.jsonc"), "utf8")).toBe(
			"{ // mine\n}\n",
		);
		// Remove reminds the user of the rules added by hand.
		const back = await run(["install", "--remove"]);
		expect(back.code).toBe(1);
		expect(back.stdout).toContain("remove them by hand");
		expect(existsSync(join(dir, "plugins", "collab.js"))).toBe(false);
	});

	test("a plugin file of someone else is never replaced; agents are refused", async () => {
		const plugins = join(dir, "plugins");
		await run(["install"]);
		writeFileSync(join(plugins, "collab.js"), "export default {}\n");
		const r = await run(["install"]);
		expect(r.code).not.toBe(0);
		expect(readFileSync(join(plugins, "collab.js"), "utf8")).toBe(
			"export default {}\n",
		);
		for (const v of ["OPENCODE", "CLAUDECODE", "CODEX_THREAD_ID"]) {
			const a = await run(["install"], { [v]: "1" });
			expect(a.code).not.toBe(0);
			expect(a.stderr).toContain("own terminal");
		}
	});
});
