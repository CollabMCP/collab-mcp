import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	chmodSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { runConnectorCli } from "./cli.ts";
import { statuslineLine } from "./hooks/launcher.ts";
import {
	applyStatusLine,
	isOurStatusLine,
	pluginDataId,
	statuslineTarget,
} from "./statusline-setup.ts";

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "collab-statusline-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

async function run(
	args: string[],
	options: {
		platform?: string;
		env?: Record<string, string>;
	} = {},
) {
	const out: string[] = [];
	const err: string[] = [];
	const sink = (into: string[]) => ({
		isTTY: false,
		write(chunk: string) {
			into.push(chunk);
			return true;
		},
	});
	const stdin = new PassThrough();
	stdin.end("");
	const code = await runConnectorCli(args, {
		env: { CLAUDE_CONFIG_DIR: dir, ...options.env },
		platform: options.platform ?? "linux",
		io: { stdin, stdout: sink(out), stderr: sink(err) },
	});
	return { code, stdout: out.join(""), stderr: err.join("") };
}

const file = () => join(dir, "settings.json");
const settings = () => JSON.parse(readFileSync(file(), "utf8"));
const ours = () =>
	`"${dir}/plugins/data/collab-collab-local/collab-claude" statusline`;

describe("statusline-setup", () => {
	test("plugin data id replaces every other character with a dash", () => {
		expect(pluginDataId("collab-local")).toBe("collab-collab-local");
		expect(pluginDataId("my.market_1")).toBe("collab-my-market_1");
	});

	test("computes the launcher under the config dir, or CLAUDE_PLUGIN_DATA", () => {
		expect(
			statuslineTarget({ CLAUDE_CONFIG_DIR: "/home/me/.claude" }, "linux"),
		).toEqual({
			launcher:
				"/home/me/.claude/plugins/data/collab-collab-local/collab-claude",
			command:
				'"/home/me/.claude/plugins/data/collab-collab-local/collab-claude" statusline',
		});
		expect(
			statuslineTarget(
				{ CLAUDE_CONFIG_DIR: "/c", CLAUDE_PLUGIN_DATA: "/data/collab-x" },
				"darwin",
			).launcher,
		).toBe("/data/collab-x/collab-claude");
		expect(
			statuslineTarget({ CLAUDE_CONFIG_DIR: "/c" }, "linux", "other").launcher,
		).toBe("/c/plugins/data/collab-other/collab-claude");
	});

	test("Windows uses the .cmd launcher with forward slashes", () => {
		const target = statuslineTarget(
			{ CLAUDE_CONFIG_DIR: "C:\\Users\\Me Too\\.claude" },
			"win32",
		);
		expect(target.launcher).toBe(
			"C:/Users/Me Too/.claude/plugins/data/collab-collab-local/collab-claude-statusline.cmd",
		);
		expect(target.command).toBe(
			'"C:/Users/Me Too/.claude/plugins/data/collab-collab-local/collab-claude-statusline.cmd" statusline',
		);
		expect(
			statuslineTarget(
				{
					CLAUDE_PLUGIN_DATA: "C:\\Users\\me\\.claude\\plugins\\data\\collab-x",
				},
				"win32",
			).launcher,
		).toBe(
			"C:/Users/me/.claude/plugins/data/collab-x/collab-claude-statusline.cmd",
		);
	});

	test("/collab:status shows the same command, forward slashes on Windows", () => {
		// Absolute on the test host too (launcher.ts joins natively).
		const data = "/c\\Users\\me\\.claude\\plugins\\data\\collab-collab-local";
		const line = statuslineLine(data, "win32");
		const { command } = statuslineTarget({ CLAUDE_PLUGIN_DATA: data }, "win32");
		expect(command).toBe(
			'"/c/Users/me/.claude/plugins/data/collab-collab-local/collab-claude-statusline.cmd" statusline',
		);
		expect(line).toContain(JSON.stringify(command));
		expect(line).not.toContain("\\\\");
	});

	test("refuses paths the shell would interpret and bad marketplace names", () => {
		for (const bad of [
			"/a/$HOME",
			"/a/`x`",
			'/a/"q',
			"/a/b%c",
			"/a\\b",
			"rel",
		]) {
			expect(() =>
				statuslineTarget({ CLAUDE_CONFIG_DIR: bad }, "linux"),
			).toThrow();
		}
		expect(() =>
			statuslineTarget({ CLAUDE_CONFIG_DIR: "/c" }, "linux", "../x"),
		).toThrow();
		expect(() =>
			statuslineTarget({ CLAUDE_CONFIG_DIR: "/c" }, "linux", "a b"),
		).toThrow();
	});

	test("recognizes only a plain command running our launcher with statusline", () => {
		const cmd = (command: unknown) => ({ type: "command", command });
		for (const c of [
			'"/h/.claude/plugins/data/collab-collab-local/collab-claude" statusline',
			'"$HOME/.claude/plugins/data/collab-collab-local/collab-claude" statusline',
			"/opt/collab/runtime/collab-claude statusline",
			'"C:/Users/me/.claude/plugins/data/collab-x/collab-claude-statusline.cmd" statusline',
			'"C:\\Users\\me\\collab-claude.exe" statusline',
		]) {
			expect(isOurStatusLine(cmd(c))).toBe(true);
		}
		for (const v of [
			cmd("~/bin/my-status.sh"),
			cmd('"/x/collab-claude" statusline; rm -rf ~'),
			cmd('"/x/collab-claude" statusline && echo hi'),
			cmd('"/x/collab-claude" inbox'),
			cmd('"/x/collab-claude-other" statusline'),
			cmd("echo $(/x/collab-claude statusline)"),
			cmd("/x/foo\\collab-claude statusline"),
			cmd(42),
			{ type: "other", command: '"/x/collab-claude" statusline' },
			"collab-claude statusline",
			null,
		]) {
			expect(isOurStatusLine(v)).toBe(false);
		}
	});

	test("installs once, keeps other settings, removes only its own", async () => {
		writeFileSync(file(), JSON.stringify({ theme: "dark", env: { A: "1" } }));
		const first = await run(["statusline-setup"]);
		expect(first.code).toBe(0);
		expect(settings()).toEqual({
			theme: "dark",
			env: { A: "1" },
			statusLine: { type: "command", command: ours() },
		});
		const again = await run(["statusline-setup"]);
		expect(again.code).toBe(0);
		expect(again.stdout).toContain("already present");
		const removed = await run(["statusline-setup", "--remove"]);
		expect(removed.code).toBe(0);
		expect(settings()).toEqual({ theme: "dark", env: { A: "1" } });
		const absent = await run(["statusline-setup", "--remove"]);
		expect(absent.stdout).toContain("already absent");
	});

	test("an existing collab status line with another path is left as is", async () => {
		const mine = {
			type: "command",
			command:
				'"$HOME/.claude/plugins/data/collab-collab-local/collab-claude" statusline',
			padding: 0,
		};
		writeFileSync(file(), JSON.stringify({ statusLine: mine }));
		const again = await run(["statusline-setup"]);
		expect(again.code).toBe(0);
		expect(again.stdout).toContain("already present");
		expect(settings().statusLine).toEqual(mine);
		expect((await run(["statusline-setup", "--remove"])).code).toBe(0);
		expect(settings()).toEqual({});
	});

	test("a different status line is never changed", async () => {
		const body = JSON.stringify({
			statusLine: { type: "command", command: "~/bin/my-status.sh" },
		});
		writeFileSync(file(), body);
		const install = await run(["statusline-setup"]);
		expect(install.code).not.toBe(0);
		expect(install.stderr).toContain("not changed");
		expect(install.stderr).toContain("statusline");
		expect(readFileSync(file(), "utf8")).toBe(body);
		const remove = await run(["statusline-setup", "--remove"]);
		expect(remove.code).toBe(0);
		expect(remove.stdout).toContain("not collab's");
		expect(readFileSync(file(), "utf8")).toBe(body);
		const json = await run(["statusline-setup", "--json"]);
		expect(json.code).not.toBe(0);
		expect(readFileSync(file(), "utf8")).toBe(body);
	});

	test("creates the file when missing; never rewrites one it cannot read", async () => {
		const remove = await run(["statusline-setup", "--remove"]);
		expect(remove.code).toBe(0);
		expect(() => statSync(file())).toThrow();
		expect((await run(["statusline-setup"])).code).toBe(0);
		expect(settings()).toEqual({
			statusLine: { type: "command", command: ours() },
		});
		expect(statSync(file()).mode & 0o777).toBe(0o600);
		for (const bad of ["{ not json", "[1]", "null"]) {
			writeFileSync(file(), bad);
			const install = await run(["statusline-setup"]);
			expect(install.code).not.toBe(0);
			expect(install.stderr).toContain("by hand");
			expect((await run(["statusline-setup", "--remove"])).code).not.toBe(0);
			expect(readFileSync(file(), "utf8")).toBe(bad);
		}
	});

	test("keeps the file mode and follows a symlinked settings file", async () => {
		const target = join(dir, "dotfiles-settings.json");
		writeFileSync(target, JSON.stringify({ theme: "dark" }));
		chmodSync(target, 0o640);
		symlinkSync(target, file());
		expect((await run(["statusline-setup"])).code).toBe(0);
		expect(lstatSync(file()).isSymbolicLink()).toBe(true);
		expect(statSync(target).mode & 0o777).toBe(0o640);
		expect(JSON.parse(readFileSync(target, "utf8")).statusLine.command).toBe(
			ours(),
		);
		expect((await run(["statusline-setup", "--remove"])).code).toBe(0);
		expect(lstatSync(file()).isSymbolicLink()).toBe(true);
		expect(JSON.parse(readFileSync(target, "utf8"))).toEqual({
			theme: "dark",
		});
	});

	test("Windows platform writes the .cmd launcher command", async () => {
		expect((await run(["statusline-setup"], { platform: "win32" })).code).toBe(
			0,
		);
		expect(settings().statusLine.command).toBe(
			`"${dir}/plugins/data/collab-collab-local/collab-claude-statusline.cmd" statusline`,
		);
		expect(
			(await run(["statusline-setup", "--remove"], { platform: "win32" })).code,
		).toBe(0);
		expect(settings()).toEqual({});
	});

	test("--marketplace selects the plugin data dir", async () => {
		expect(
			(await run(["statusline-setup", "--marketplace", "team"])).code,
		).toBe(0);
		expect(settings().statusLine.command).toBe(
			`"${dir}/plugins/data/collab-team/collab-claude" statusline`,
		);
		const bad = await run(["statusline-setup", "--marketplace", "a/b"]);
		expect(bad.code).not.toBe(0);
		const both = await run([
			"statusline-setup",
			"--remove",
			"--marketplace",
			"team",
		]);
		expect(both.code).not.toBe(0);
		expect(settings().statusLine).toBeDefined();
	});

	test("a settings path that cannot be read is reported and left alone", async () => {
		mkdirSync(file());
		const install = await run(["statusline-setup"]);
		expect(install.code).not.toBe(0);
		expect(install.stderr).toContain("cannot be read");
	});

	test("applyStatusLine never touches a foreign value", () => {
		for (const foreign of ["x", 1, [], { type: "command", command: "x" }]) {
			const s = { statusLine: foreign };
			expect(applyStatusLine(s, "c", false)).toEqual({
				settings: s,
				outcome: "foreign",
			});
			expect(applyStatusLine(s, "c", true)).toEqual({
				settings: s,
				outcome: "foreign",
			});
		}
	});
});
