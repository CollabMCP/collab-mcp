// Shape of the plugin sources in ../plugin (assembled by scripts/build-plugin.ts).

import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const pluginDir = fileURLToPath(new URL("../plugin/", import.meta.url));
const json = (path: string) =>
	JSON.parse(readFileSync(`${pluginDir}${path}`, "utf8")) as Record<
		string,
		unknown
	>;

const SKILLS = [
	"connect",
	"contacts",
	"inbox",
	"login",
	"pause",
	"policy",
	"resume",
	"status",
];
const NON_ASCII = /[^\t\n\r -~]/;

function frontmatter(text: string): Record<string, string> {
	const m = /^---\n([\s\S]*?)\n---\n/.exec(text);
	if (!m?.[1]) throw new Error("no frontmatter");
	const out: Record<string, string> = {};
	for (const line of m[1].split("\n")) {
		const i = line.indexOf(":");
		if (i > 0) out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
	}
	return out;
}

describe("plugin sources", () => {
	test("plugin.json: kebab-case name collab, metadata, channel bound to the server", () => {
		const m = json(".claude-plugin/plugin.json");
		expect(m.name).toBe("collab");
		expect(m.name).toMatch(/^[a-z][a-z0-9-]*$/);
		expect(typeof m.version).toBe("string");
		expect(typeof m.description).toBe("string");
		expect((m.author as { name?: unknown }).name).toBeString();
		expect(m.license).toBe("Apache-2.0");
		expect(m.channels).toEqual([
			{ server: "collab", displayName: "collab live mode" },
		]);
	});

	test(".mcp.json: one stdio server started from the plugin binary", () => {
		const servers = json(".mcp.json").mcpServers as Record<
			string,
			{ command: string; args: string[] }
		>;
		expect(Object.keys(servers)).toEqual(["collab"]);
		expect(servers.collab?.command).toBe(
			`\${CLAUDE_PLUGIN_ROOT}/runtime/collab-claude`,
		);
		expect(servers.collab?.args).toEqual(["mcp"]);
	});

	test("hooks.json: three events in exec form, adapter selected by argument", () => {
		const hooks = json("hooks/hooks.json").hooks as Record<
			string,
			{
				matcher?: string;
				hooks: {
					type: string;
					command: string;
					args?: string[];
					timeout: number;
				}[];
			}[]
		>;
		const expected: Record<string, string> = {
			SessionStart: "session-start",
			UserPromptSubmit: "user-prompt-submit",
			Stop: "stop",
		};
		expect(Object.keys(hooks).sort()).toEqual(Object.keys(expected).sort());
		for (const [event, neutral] of Object.entries(expected)) {
			const entries = hooks[event] ?? [];
			expect(entries).toHaveLength(1);
			const h = entries[0]?.hooks[0];
			expect(h?.type).toBe("command");
			// Exec form: no shell, no env prefix, works without Git Bash.
			expect(h?.command).toBe(`\${CLAUDE_PLUGIN_ROOT}/runtime/collab-claude`);
			expect(h?.args).toEqual(["hook", neutral, "--adapter", "claude-code"]);
			expect(h?.timeout).toBeGreaterThan(0);
			expect(h?.timeout).toBeLessThanOrEqual(15);
		}
	});

	test("no bin/ folder (it would be on the Bash tool's PATH)", () => {
		expect(readdirSync(pluginDir)).not.toContain("bin");
		for (const path of [".mcp.json", "hooks/hooks.json"]) {
			expect(readFileSync(`${pluginDir}${path}`, "utf8")).not.toContain(
				"/bin/",
			);
		}
	});

	test("the slash commands are user-invoked skills", () => {
		expect(readdirSync(`${pluginDir}skills`).sort()).toEqual(SKILLS);
		for (const name of SKILLS) {
			const text = readFileSync(`${pluginDir}skills/${name}/SKILL.md`, "utf8");
			const fm = frontmatter(text);
			expect(fm.name).toBe(name);
			expect(fm.description?.length).toBeGreaterThan(10);
			expect(fm["disable-model-invocation"]).toBe("true");
			expect(text).not.toMatch(NON_ASCII);
			expect(text.length).toBeLessThan(2000);
		}
		const connect = readFileSync(`${pluginDir}skills/connect/SKILL.md`, "utf8");
		expect(connect).toContain("$ARGUMENTS");
		expect(connect).toContain("dialog");
	});

	test("all plugin JSON is ASCII", () => {
		for (const path of [
			".claude-plugin/plugin.json",
			".mcp.json",
			"hooks/hooks.json",
		]) {
			expect(readFileSync(`${pluginDir}${path}`, "utf8")).not.toMatch(
				NON_ASCII,
			);
		}
	});
});
