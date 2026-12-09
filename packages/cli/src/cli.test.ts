import {
	afterAll,
	afterEach,
	beforeEach,
	describe,
	expect,
	test,
} from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	createDispatcher,
	createInbox,
	openStore,
	readAccount,
	writeDispatchSettings,
} from "@collabmcp/client-core";
import { newId } from "@collabmcp/protocol";
import type { StatusReport } from "./commands/status.ts";
import { run, tempDir } from "./fixtures/io.ts";
import { CLI_VERSION } from "./version.ts";

let tmp: { dir: string; done: () => void };
let env: Record<string, string>;

beforeEach(() => {
	tmp = tempDir();
	env = { COLLAB_DATA_DIR: join(tmp.dir, "data"), COLLAB_KEYSTORE: "file" };
});
afterEach(() => tmp.done());

describe("runCli basics", () => {
	test("no command prints root help on stderr with exit 2", async () => {
		const r = await run([]);
		expect(r.code).toBe(2);
		expect(r.stdout).toBe("");
		expect(r.stderr).toContain("Usage: collab <command>");
	});

	test("--help prints help on stdout with exit 0", async () => {
		const root = await run(["--help"]);
		expect(root.code).toBe(0);
		expect(root.stdout).toContain("login");
		expect(root.stdout).not.toContain("(not available yet)");
		const sub = await run(["policy", "show", "--help"]);
		expect(sub.code).toBe(0);
		expect(sub.stdout).toContain(
			"Usage: collab policy show [deviceId] [flags]",
		);
		expect(sub.stdout).toContain("deviceId  Device id of a contact");
	});

	test("a group without run prints its help with exit 2", async () => {
		const r = await run(["policy"]);
		expect(r.code).toBe(2);
		expect(r.stderr).toContain("Subcommands:");
	});

	test("usage errors exit 2, in JSON mode as an error document", async () => {
		const r = await run(["nope"]);
		expect(r.code).toBe(2);
		expect(r.stderr).toContain('collab: unknown command "nope"');
		const j = await run(["nope", "--json"]);
		expect(j.code).toBe(2);
		expect(JSON.parse(j.stdout).error.code).toBe("usage");
	});

	test("--json is consistent for help, groups and a missing command", async () => {
		const help = await run(["--json", "--help"]);
		expect(help.code).toBe(0);
		const doc = JSON.parse(help.stdout);
		expect(doc.usage).toBe("collab <command> [flags]");
		expect(doc.commands).toContainEqual({
			name: "login",
			summary: expect.any(String),
			available: true,
		});
		const sub = JSON.parse(
			(await run(["policy", "show", "-h", "--json"])).stdout,
		);
		expect(sub.command).toEqual(["policy", "show"]);
		expect(sub.args[0]).toMatchObject({ name: "deviceId", required: false });

		const group = await run(["--json", "policy"]);
		expect(group.code).toBe(2);
		expect(group.stderr).toBe("");
		expect(JSON.parse(group.stdout)).toEqual({
			error: { code: "usage", message: 'missing subcommand for "policy"' },
		});
		const none = await run(["--json"]);
		expect(none.code).toBe(2);
		expect(JSON.parse(none.stdout)).toEqual({
			error: { code: "usage", message: "missing command" },
		});
	});

	test("a --json after -- does not switch the error format", async () => {
		const r = await run(["nope", "--", "--json"]);
		expect(r.code).toBe(2);
		expect(r.stdout).toBe("");
		expect(r.stderr).toContain('collab: unknown command "nope"');
	});

	test("help wins over an unknown flag", async () => {
		const r = await run(["--bogus", "--help"]);
		expect(r.code).toBe(0);
		expect(r.stdout).toContain("Usage: collab <command>");
	});

	test("version and --version", async () => {
		const r = await run(["version"]);
		expect(r.code).toBe(0);
		expect(r.stdout).toStartWith(`collab ${CLI_VERSION} (`);
		const j = await run(["--version", "--json"]);
		expect(JSON.parse(j.stdout)).toMatchObject({
			name: "collab",
			version: CLI_VERSION,
		});
	});

	test("an unexpected exception is reported as internal_error (exit 1)", async () => {
		const { createDefaultRegistry } = await import("./cli.ts");
		const registry = createDefaultRegistry();
		registry.register({
			name: "boom",
			summary: "b",
			run() {
				throw new Error("kaput");
			},
		});
		const r = await run(["boom", "--json"], { registry });
		expect(r.code).toBe(1);
		expect(JSON.parse(r.stdout).error).toEqual({
			code: "internal_error",
			message: "unexpected error: kaput",
		});
	});
});

describe("prompts inside an agent harness", () => {
	test("commands that need a confirmation refuse and say to use your own terminal", async () => {
		for (const name of ["CLAUDECODE", "AI_AGENT", "CLAUDE_CODE_ENTRYPOINT"]) {
			const r = await run(["connect", "--json"], {
				env: { ...env, [name]: "1" },
			});
			expect(r.code).toBe(1);
			const error = JSON.parse(r.stdout).error;
			expect(error.code).toBe("connect_needs_interactive");
			expect(error.message).toContain(`${name} is set`);
			expect(error.message).toContain("run this in your own terminal");
		}
		const vouches = await run(["contacts", "trust-vouches", "on", "--json"], {
			env: { ...env, CLAUDECODE: "1" },
		});
		expect(JSON.parse(vouches.stdout).error.code).toBe("needs_interactive");
		// Turning trust off only tightens it: no confirmation needed.
		const off = await run(["contacts", "trust-vouches", "off", "--json"], {
			env: { ...env, CLAUDECODE: "1" },
		});
		expect(off.code).toBe(0);
	});

	test("COLLAB_TRUST_CONTROL_PLANE_VOUCHES pins trust-vouches; status and contacts report it", async () => {
		const pinned = { ...env, COLLAB_TRUST_CONTROL_PLANE_VOUCHES: "1" };
		const show = await run(["contacts", "trust-vouches", "--json"], {
			env: pinned,
		});
		expect(JSON.parse(show.stdout)).toEqual({
			trustControlPlaneVouches: true,
			pinned: true,
			changed: false,
		});
		const off = await run(["contacts", "trust-vouches", "off", "--json"], {
			env: pinned,
		});
		expect(off.code).toBe(1);
		expect(JSON.parse(off.stdout).error.code).toBe("pinned");
		const status = await run(["status", "--json"], { env: pinned });
		expect(JSON.parse(status.stdout).trustControlPlaneVouches).toEqual({
			on: true,
			pinned: true,
		});
		const list = await run(["contacts", "--offline", "--json"], {
			env: pinned,
		});
		expect(JSON.parse(list.stdout)).toMatchObject({
			trustControlPlaneVouches: true,
			trustControlPlaneVouchesPinned: true,
		});
		// Nothing was stored: without the variable the stored setting (off) applies.
		const plain = await run(["status", "--json"], { env });
		expect(JSON.parse(plain.stdout).trustControlPlaneVouches).toEqual({
			on: false,
			pinned: false,
		});
	});

	test("tasks open --unattended is refused in an agent harness, whatever else is given", async () => {
		for (const name of ["CLAUDECODE", "AI_AGENT", "CLAUDE_CODE_ENTRYPOINT"]) {
			const r = await run(
				[
					"tasks",
					"open",
					"01900000-0000-7000-8000-000000000000",
					"--unattended",
					"--output",
					"x",
					"--json",
				],
				{ env: { ...env, [name]: "1" } },
			);
			expect(r.code).toBe(1);
			const error = JSON.parse(r.stdout).error;
			expect(error.code).toBe("unattended_refused");
			expect(error.message).toContain(`${name} is set`);
		}
	});

	test("tasks open without a result source on a pipe is a usage error before connecting", async () => {
		const r = await run(
			["tasks", "open", "01900000-0000-7000-8000-000000000000", "--json"],
			{ env },
		);
		expect(r.code).toBe(2);
		expect(JSON.parse(r.stdout).error.message).toContain("--output-file -");
	});
});

describe("pause and resume", () => {
	test("global and per session, shown by status; refused inside an agent harness", async () => {
		await run(["status"], { env });
		const store = await openStore({ env });
		const d = createDispatcher({ store, defaultMode: "routed" });
		const id = newId();
		d.register({ instanceId: id, canPrompt: true, displayName: "web" });
		store.close();

		const list = await run(["pause"], { env });
		expect(list.code).toBe(2);
		expect(list.stderr).toContain(`web (${id.slice(0, 8)})`);

		expect((await run(["pause", "global"], { env })).stdout).toContain(
			"collab is paused on this device",
		);
		const session = await run(["pause", "WEB"], { env });
		expect(session.stdout).toContain("collab is paused for session web");
		const st = await run(["status", "--json"], { env });
		const report = JSON.parse(st.stdout) as StatusReport;
		expect(report.paused.device).not.toBeNull();
		expect(report.paused.sessions.map((s) => s.name)).toEqual(["web"]);
		expect((await run(["status"], { env })).stdout).toMatch(
			/Paused: {6}whole device since .+; session web \(/,
		);

		const resumed = await run(["resume", id], { env });
		expect(resumed.stdout).toContain("still paused on the whole device");
		expect((await run(["resume", "global"], { env })).stdout).toContain(
			"collab is resumed on this device",
		);
		expect((await run(["status"], { env })).stdout).toContain(
			"Paused:      no",
		);

		const agent = await run(["pause", "global"], {
			env: { ...env, CLAUDECODE: "1" },
		});
		expect(agent.code).not.toBe(0);
		expect(agent.stderr).toContain("refused inside an agent harness");
		expect((await run(["pause", "nobody"], { env })).code).toBe(2);
	});
});

describe("focus", () => {
	test("lists, sets, locks and clears a session's focus; refused inside an agent harness", async () => {
		await run(["status"], { env });
		const store = await openStore({ env });
		const d = createDispatcher({ store, defaultMode: "routed" });
		const id = newId();
		d.register({ instanceId: id, canPrompt: true, displayName: "api" });
		store.close();

		expect((await run(["focus"], { env })).stdout).toContain(
			`api (${id.slice(0, 8)}): none`,
		);
		const set = await run(["focus", "api", "billing", "export", "--lock"], {
			env,
		});
		expect(set.stderr).toBe("");
		expect(set.stdout).toContain('"billing export" (locked), set by the user');
		const json = await run(["focus", "--json"], { env });
		expect(JSON.parse(json.stdout)[0].focus).toMatchObject({
			text: "billing export",
			locked: true,
			setBy: "user",
		});
		const unlocked = await run(["focus", "api", "--unlock"], { env });
		expect(unlocked.stdout).toContain('"billing export", set by the user');
		expect((await run(["focus", "api", "--clear"], { env })).stdout).toContain(
			": none",
		);
		expect((await run(["focus", "api"], { env })).code).toBe(2);
		expect(
			(await run(["focus", "api", "x", "--lock", "--unlock"], { env })).code,
		).toBe(2);
		const agent = await run(["focus", "api", "x"], {
			env: { ...env, CLAUDECODE: "1" },
		});
		expect(agent.code).not.toBe(0);
		expect(agent.stderr).toContain("refused inside an agent harness");
	});
});

describe("status", () => {
	test("creates the device on first run, then reuses it", async () => {
		const first = await run(["status", "--json"], { env });
		expect(first.code).toBe(0);
		const report = JSON.parse(first.stdout) as StatusReport;
		expect(report.version).toBe(CLI_VERSION);
		expect(report.device.created).toBe(true);
		expect(report.device.id).toMatch(/^[A-Za-z0-9_-]{22}$/);
		expect(report.device.keyStorage).toBe("file");
		expect(report.keystore).toEqual({
			kind: "file",
			backend: "file",
			reason: "keychain disabled",
		});
		expect(report.store.dataDir).toEndWith("data");
		expect(report.store.schemaVersion).toBe(report.store.codeSchemaVersion);
		expect(report.dispatch).toEqual({ mode: null });
		expect(report.warnings).toEqual([
			"wrapping key is in a file, not the OS keychain: keychain disabled",
		]);

		const second = await run(["status", "--json"], { env });
		const again = JSON.parse(second.stdout) as StatusReport;
		expect(again.device.created).toBe(false);
		expect(again.device.id).toBe(report.device.id);
		expect(again.device.createdAt).toBe(report.device.createdAt);
	});

	test("text mode says when the device was created and shows the dispatch mode", async () => {
		const first = await run(["status"], { env });
		expect(first.stdout).toContain("Created a new device identity");
		const store = await openStore({ env });
		writeDispatchSettings(store.db, { mode: "routed" });
		store.close();
		const second = await run(["status"], { env });
		expect(second.stdout).not.toContain("Created a new device identity");
		expect(second.stdout).toContain("Dispatch:    routed");
		expect(second.stdout).toContain("Warnings:");
	});

	test("an unusable data dir is a clear error with exit 1", async () => {
		if (process.platform === "win32") return;
		const bad = join(tmp.dir, "file-not-dir");
		writeFileSync(bad, "x");
		const r = await run(["status", "--json"], {
			env: { COLLAB_DATA_DIR: bad, COLLAB_KEYSTORE: "file" },
		});
		expect(r.code).toBe(1);
		const error = JSON.parse(r.stdout).error;
		expect(error.code).toBe("data_dir_invalid");
		expect(error.message).toContain("COLLAB_DATA_DIR");
	});

	test("an unknown COLLAB_KEYSTORE value is a usage error", async () => {
		const r = await run(["status", "--json"], {
			env: { ...env, COLLAB_KEYSTORE: "File" },
		});
		expect(r.code).toBe(2);
		expect(JSON.parse(r.stdout).error.message).toBe(
			"COLLAB_KEYSTORE must be file or keychain",
		);
	});

	test("a group-writable data dir is refused", async () => {
		if (process.platform === "win32" || process.getuid?.() === 0) return;
		const dir = join(tmp.dir, "loose");
		mkdirSync(dir);
		chmodSync(dir, 0o777);
		const r = await run(["status"], {
			env: { COLLAB_DATA_DIR: dir, COLLAB_KEYSTORE: "file" },
		});
		expect(r.code).toBe(1);
		expect(r.stderr).toContain("collab: the data directory is not usable");
	});
});

describe("policy show", () => {
	test("lists defaults and stored rules", async () => {
		const r = await run(["policy", "show", "--json"], { env });
		expect(r.code).toBe(0);
		const data = JSON.parse(r.stdout);
		expect(data.defaults.map((d: { action: string }) => d.action)).toEqual([
			"message",
			"task",
		]);
		expect(data.defaults[1]).toMatchObject({
			effect: "ask",
			resultCheck: true,
		});
		const text = await run(["policy", "show"], { env });
		expect(text.stdout).toContain(
			"Defaults (contacts without their own rule):",
		);
	});

	test("effective policy for a device id (stranger until contacts land)", async () => {
		const id = "AAAAAAAAAAAAAAAAAAAAAA";
		// An own-devices rule that would allow tasks must not apply: the empty
		// contact directory never marks a device as own.
		const store = await openStore({ env });
		store.db
			.prepare(
				"INSERT INTO policy_rules (scope_kind, scope_value, action, effect, result_check, created_at, created_by) VALUES ('group', 'own_devices', 'task', 'allow', 0, 1, 'user')",
			)
			.run();
		store.close();
		const r = await run(["policy", "show", id, "--json"], { env });
		expect(r.code).toBe(0);
		const data = JSON.parse(r.stdout);
		expect(data.deviceId).toBe(id);
		expect(data.entries[1].source).toBe("default");
		const text = await run(["policy", "show", id], { env });
		expect(text.stdout).toContain("task     ask, result check on");
		expect(
			data.entries.map((e: { action: string; effect: string }) => [
				e.action,
				e.effect,
			]),
		).toEqual([
			["message", "allow"],
			["task", "ask"],
		]);
	});

	test("an invalid device id is a usage error", async () => {
		const r = await run(["policy", "show", "not-an-id"], { env });
		expect(r.code).toBe(2);
		expect(r.stderr).toContain("is not a device id");
	});
});

describe("login server", () => {
	/** Runs `login` (discovery fails at once) and returns the saved server. */
	async function loginServer(
		args: string[],
		extra: Record<string, string>,
	): Promise<string | undefined> {
		await run(["login", "--no-browser", "--json", ...args], {
			env: { ...env, ...extra },
		});
		const store = await openStore({ env });
		try {
			return readAccount(store.db)?.serverUrl;
		} finally {
			store.close();
		}
	}

	const server = Bun.serve({
		port: 0,
		fetch: () => new Response("", { status: 404 }),
	});
	const base = `http://127.0.0.1:${server.port}`;
	afterAll(() => server.stop(true));

	test("without --server, env or a compiled default it asks for a server", async () => {
		const r = await run(["login", "--json"], { env });
		expect(r.code).toBe(2);
		expect(JSON.parse(r.stdout).error.message).toBe(
			'no server configured yet: use "collab login --server <url>" or set COLLAB_SERVER_URL',
		);
	});

	test("COLLAB_SERVER_URL is used when --server is missing", async () => {
		expect(await loginServer([], { COLLAB_SERVER_URL: `${base}/env/` })).toBe(
			`${base}/env`,
		);
	});

	test("--server wins over COLLAB_SERVER_URL", async () => {
		expect(
			await loginServer(["--server", `${base}/arg`], {
				COLLAB_SERVER_URL: `${base}/env`,
			}),
		).toBe(`${base}/arg`);
	});

	test("an invalid COLLAB_SERVER_URL is rejected like --server", async () => {
		const r = await run(["login", "--json"], {
			env: { ...env, COLLAB_SERVER_URL: "http://relay.example" },
		});
		expect(r.code).not.toBe(0);
		expect(JSON.parse(r.stdout).error.code).toBe("auth_invalid_server_url");
	});
});

describe("inbox delete", () => {
	const SENDER = "AAAAAAAAAAAAAAAAAAAAAA";

	/** Stores received items directly in the device store. */
	async function seed(
		items: Array<{ kind: "message" | "task_request"; threadId: string }>,
	): Promise<string[]> {
		const store = await openStore({ dataDir: env.COLLAB_DATA_DIR as string });
		try {
			const inbox = createInbox(store);
			return items.map(({ kind, threadId }) => {
				const itemId = newId();
				const payload =
					kind === "message"
						? { kind, threadId, text: "hello" }
						: {
								kind,
								taskId: newId(),
								threadId,
								title: "t",
								instructions: "i",
								deliveryClass: "durable",
							};
				store.db.transaction((tx) =>
					inbox.insert(
						tx,
						{
							senderDeviceId: SENDER,
							itemId,
							payload: payload as never,
							deliveryClass: "durable",
							createdMs: 1,
							policyEffect: "allow",
							policyResultCheck: false,
							needsDialog: false,
						},
						1,
					),
				);
				return itemId;
			});
		} finally {
			store.close();
		}
	}

	async function stored(itemId: string): Promise<boolean> {
		const store = await openStore({ dataDir: env.COLLAB_DATA_DIR as string });
		try {
			return createInbox(store).get(SENDER, itemId) !== undefined;
		} finally {
			store.close();
		}
	}

	test("deletes one message and refuses task items", async () => {
		const thread = newId();
		const [msg, task] = await seed([
			{ kind: "message", threadId: thread },
			{ kind: "task_request", threadId: thread },
		]);
		const r = await run(["inbox", "delete", msg as string, "--json"], { env });
		expect(r.code).toBe(0);
		expect(JSON.parse(r.stdout)).toEqual({ deleted: { received: 1, sent: 0 } });
		expect(await stored(msg as string)).toBe(false);
		const t = await run(["inbox", "delete", task as string], { env });
		expect(t.code).not.toBe(0);
		expect(t.stderr).toContain("only messages can be deleted");
		expect(await stored(task as string)).toBe(true);
		const missing = await run(["inbox", "delete", msg as string], { env });
		expect(missing.stderr).toContain("no received item");
	});

	test("deletes the messages of a thread with --thread and --from", async () => {
		const thread = newId();
		const other = newId();
		const [a, b, c] = await seed([
			{ kind: "message", threadId: thread },
			{ kind: "message", threadId: thread },
			{ kind: "message", threadId: other },
		]);
		const usage = await run(["inbox", "delete", "--thread", thread], { env });
		expect(usage.code).toBe(2);
		const r = await run(
			["inbox", "delete", "--thread", thread, "--from", SENDER],
			{ env },
		);
		expect(r.code).toBe(0);
		expect(r.stdout).toContain("Deleted 2 received and 0 sent message(s)");
		expect(await stored(a as string)).toBe(false);
		expect(await stored(b as string)).toBe(false);
		expect(await stored(c as string)).toBe(true);
	});

	test("needs an item id or --thread, not both", async () => {
		expect((await run(["inbox", "delete"], { env })).code).toBe(2);
		const both = await run(
			["inbox", "delete", newId(), "--thread", newId(), "--from", SENDER],
			{ env },
		);
		expect(both.code).toBe(2);
	});
});

describe("policy style", () => {
	test("shows direct by default, stores interpreted, rejects other values", async () => {
		const show = await run(["policy", "style", "--json"], { env });
		expect(show.code).toBe(0);
		expect(JSON.parse(show.stdout)).toEqual({ style: "direct" });
		const set = await run(["policy", "style", "interpreted"], { env });
		expect(set.code).toBe(0);
		expect(set.stdout).toContain("now passed on: interpreted");
		const again = await run(["policy", "style", "--json"], { env });
		expect(JSON.parse(again.stdout)).toEqual({ style: "interpreted" });
		expect((await run(["policy", "style", "loud"], { env })).code).toBe(2);
	});
});
