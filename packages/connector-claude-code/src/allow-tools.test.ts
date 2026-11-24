import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	lstatSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { ALLOW_RULES, applyAllowRules } from "./allow-tools.ts";
import { runConnectorCli } from "./cli.ts";

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "collab-allow-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

async function run(args: string[]) {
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
		env: { CLAUDE_CONFIG_DIR: dir },
		io: { stdin, stdout: sink(out), stderr: sink(err) },
	});
	return { code, stdout: out.join(""), stderr: err.join("") };
}

const settings = () =>
	JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"));

describe("allow-tools", () => {
	test("only read and dialog tools are allowed, never sending ones", () => {
		expect(ALLOW_RULES).toEqual([
			"mcp__plugin_collab_collab__inbox",
			"mcp__plugin_collab_collab__open_task",
			"mcp__plugin_collab_collab__account",
		]);
		expect(ALLOW_RULES.some((r) => /send|task_update/.test(r))).toBe(false);
	});

	test("adds the rules once, keeps other settings, removes only its own", async () => {
		writeFileSync(
			join(dir, "settings.json"),
			JSON.stringify({
				theme: "dark",
				permissions: { allow: ["Bash(ls)"], deny: ["Bash(rm)"] },
			}),
		);
		expect((await run(["allow-tools"])).code).toBe(0);
		expect(settings()).toEqual({
			theme: "dark",
			permissions: { allow: ["Bash(ls)", ...ALLOW_RULES], deny: ["Bash(rm)"] },
		});
		const again = await run(["allow-tools"]);
		expect(again.stdout).toContain("already present");
		expect(settings().permissions.allow).toHaveLength(1 + ALLOW_RULES.length);
		expect((await run(["allow-tools", "--remove"])).code).toBe(0);
		expect(settings().permissions).toEqual({
			allow: ["Bash(ls)"],
			deny: ["Bash(rm)"],
		});
	});

	test("creates the file when missing; never rewrites one it cannot read", async () => {
		expect((await run(["allow-tools"])).code).toBe(0);
		expect(settings()).toEqual({ permissions: { allow: [...ALLOW_RULES] } });
		writeFileSync(join(dir, "settings.json"), "{ not json");
		const bad = await run(["allow-tools"]);
		expect(bad.code).not.toBe(0);
		expect(bad.stderr).toContain("by hand");
		expect(readFileSync(join(dir, "settings.json"), "utf8")).toBe("{ not json");
	});

	test("a symlinked settings file is edited at its target and stays a link", async () => {
		const target = join(dir, "dotfiles-settings.json");
		writeFileSync(target, JSON.stringify({ theme: "dark" }));
		symlinkSync(target, join(dir, "settings.json"));
		expect((await run(["allow-tools"])).code).toBe(0);
		expect(lstatSync(join(dir, "settings.json")).isSymbolicLink()).toBe(true);
		expect(JSON.parse(readFileSync(target, "utf8")).permissions.allow).toEqual([
			...ALLOW_RULES,
		]);
	});

	test("an unexpected permissions shape is refused", () => {
		expect(() =>
			applyAllowRules({ permissions: { allow: "everything" } }, false),
		).toThrow();
		expect(() => applyAllowRules({ permissions: [] }, false)).toThrow();
	});
});
