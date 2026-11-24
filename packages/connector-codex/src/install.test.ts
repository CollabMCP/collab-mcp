import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { parse } from "smol-toml";
import { runConnectorCli } from "./cli.ts";
import { planConfig, planHooks, stripBlocks } from "./install.ts";

// biome-ignore lint/suspicious/noExplicitAny: parsed TOML in assertions
type Toml = Record<string, any>;
/** A Codex placeholder such as $ {session_id} (without the space). */
const P = (name: string) => `$${"{"}${name}}`;

const CMD = ["/opt/collab/collab-codex"];
const DATA = "/home/u/.local/share/collab";

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "collab-codex-install-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

async function run(argv: string[], env: Record<string, string> = {}) {
	const out: string[] = [];
	const err: string[] = [];
	const stdin = new PassThrough();
	stdin.end("");
	const code = await runConnectorCli(argv, {
		env: {
			CODEX_HOME: dir,
			COLLAB_DATA_DIR: join(dir, "data"),
			PATH: process.env.PATH ?? "",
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

test("an empty config gets the profile, its selection and the server", () => {
	const plan = planConfig("", CMD, DATA);
	const toml = parse(plan.text) as Toml;
	expect(toml.default_permissions).toBe("collab");
	expect(toml.permissions.collab.extends).toBe(":workspace");
	expect(toml.permissions.collab.filesystem[DATA]).toBe("deny");
	expect(toml.mcp_servers.collab.command).toBe(CMD[0]);
	expect(toml.mcp_servers.collab.args).toEqual(["mcp"]);
	expect(toml.mcp_servers.collab.default_tools_approval_mode).toBe("prompt");
	expect(toml.mcp_servers.collab.env).toEqual({ COLLAB_DATA_DIR: DATA });
	expect(toml.mcp_servers.collab.tools.inbox.approval_mode).toBe("approve");
	expect(toml.mcp_servers.collab.tools.session_hook.approval_mode).toBe(
		"approve",
	);
	expect(toml.mcp_servers.collab.tools.send_message).toBeUndefined();
	expect(plan.warnings).toEqual([]);
	expect(stripBlocks(plan.text).trim()).toBe("");
});

test("the user's config stays as it was; running twice changes nothing", () => {
	const mine = 'model = "gpt-x"\n\n[mcp_servers.other]\ncommand = "x"\n';
	const once = planConfig(mine, CMD, DATA).text;
	const twice = planConfig(once, CMD, DATA).text;
	expect(twice).toBe(once);
	const toml = parse(once) as Toml;
	expect(toml.model).toBe("gpt-x");
	expect(toml.mcp_servers.other.command).toBe("x");
	expect(stripBlocks(once).trim()).toBe(mine.trim());
});

test("a different profile, sandbox_mode or auto_review is a warning", () => {
	const plan = planConfig(
		'default_permissions = "mine"\nsandbox_mode = "workspace-write"\napprovals_reviewer = "auto_review"\n',
		CMD,
		DATA,
	);
	const toml = parse(plan.text) as Toml;
	expect(toml.default_permissions).toBe("mine");
	expect(plan.warnings.join("\n")).toContain(`"${DATA}" = "deny"`);
	expect(plan.warnings.join("\n")).toContain("sandbox_mode");
	expect(plan.warnings.join("\n")).toContain("auto_review");
});

test("the user's own collab server or profile stops the install", () => {
	expect(() =>
		planConfig('[mcp_servers.collab]\ncommand = "x"\n', CMD, DATA),
	).toThrow("already has");
	expect(() =>
		planConfig('[permissions.collab]\nextends = ":workspace"\n', CMD, DATA),
	).toThrow("already has");
	expect(() => planConfig("not = = toml", CMD, DATA)).toThrow("not valid");
});

test("hooks: ours added for four events, others kept, remove takes only ours", () => {
	const other = { type: "command", command: "echo hi" };
	const current = { hooks: { Stop: [{ hooks: [other] }] }, description: "x" };
	const added = planHooks(current, false) as { hooks: Record<string, Toml[]> };
	expect(Object.keys(added.hooks).sort()).toEqual([
		"Interrupt",
		"SessionStart",
		"Stop",
		"UserPromptSubmit",
	]);
	expect(added.hooks.Stop?.[0]?.hooks[0]).toEqual(other);
	const ours = added.hooks.Stop?.[1]?.hooks[0];
	expect(ours?.type).toBe("mcp_tool");
	expect(ours?.input).toEqual({
		event: "Stop",
		session_id: P("session_id"),
		cwd: P("cwd"),
		stop_hook_active: P("stop_hook_active"),
	});
	expect(planHooks(added, false)).toEqual(added);
	expect(planHooks(added, true)).toEqual(current);
});

test("install and remove through the CLI", async () => {
	writeFileSync(join(dir, "config.toml"), 'model = "gpt-x"\n');
	const r = await run(["install"]);
	expect(r.code).toBe(0);
	expect(r.stdout).toContain("/hooks");
	const config = readFileSync(join(dir, "config.toml"), "utf8");
	expect(config).toContain("[mcp_servers.collab]");
	expect(config).toContain(JSON.stringify(join(dir, "data")));
	const hooks = JSON.parse(readFileSync(join(dir, "hooks.json"), "utf8"));
	expect(hooks.hooks.SessionStart).toHaveLength(1);
	const back = await run(["install", "--remove"]);
	expect(back.code).toBe(0);
	expect(readFileSync(join(dir, "config.toml"), "utf8")).toBe(
		'model = "gpt-x"\n',
	);
	expect(
		JSON.parse(readFileSync(join(dir, "hooks.json"), "utf8")).hooks,
	).toEqual({});
});

test("refused inside an agent harness", async () => {
	for (const v of ["CODEX_THREAD_ID", "CLAUDECODE", "OPENCODE"]) {
		const r = await run(["install"], { [v]: "1" });
		expect(r.code).not.toBe(0);
		expect(r.stderr).toContain("own terminal");
	}
});
