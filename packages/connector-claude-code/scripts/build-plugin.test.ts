import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./build-plugin.ts", import.meta.url));
const pkg = JSON.parse(
	readFileSync(
		fileURLToPath(new URL("../package.json", import.meta.url)),
		"utf8",
	),
) as { version: string };

let dir: string;
let out: string;
beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), "collab-cc-build-"));
	out = join(dir, "dist");
	const fake = join(dir, "fake-binary");
	writeFileSync(fake, "#!/bin/sh\necho fake\n");
	const r = spawnSync(
		process.execPath,
		[script, "--outdir", out, "--binary-from", fake],
		{ encoding: "utf8", timeout: 30_000 },
	);
	if (r.status !== 0) throw new Error(`build failed: ${r.stderr}`);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function tree(root: string): string[] {
	const files: string[] = [];
	const walk = (d: string) => {
		for (const e of readdirSync(d, { withFileTypes: true })) {
			const p = join(d, e.name);
			if (e.isDirectory()) walk(p);
			else files.push(relative(root, p));
		}
	};
	walk(root);
	return files.sort();
}

test("writes the complete plugin tree and a local marketplace", () => {
	expect(tree(out)).toEqual([
		".claude-plugin/marketplace.json",
		"plugin/.claude-plugin/plugin.json",
		"plugin/.mcp.json",
		"plugin/hooks/hooks.json",
		"plugin/runtime/collab-claude",
		"plugin/skills/connect/SKILL.md",
		"plugin/skills/contacts/SKILL.md",
		"plugin/skills/inbox/SKILL.md",
		"plugin/skills/login/SKILL.md",
		"plugin/skills/pause/SKILL.md",
		"plugin/skills/policy/SKILL.md",
		"plugin/skills/resume/SKILL.md",
		"plugin/skills/status/SKILL.md",
	]);
	if (process.platform !== "win32") {
		expect(
			statSync(join(out, "plugin/runtime/collab-claude")).mode & 0o111,
		).toBe(0o111);
	}
});

test("plugin.json carries the package version; marketplace lists the plugin", () => {
	const manifest = JSON.parse(
		readFileSync(join(out, "plugin/.claude-plugin/plugin.json"), "utf8"),
	);
	expect(manifest.name).toBe("collab");
	expect(manifest.version).toBe(pkg.version);
	const market = JSON.parse(
		readFileSync(join(out, ".claude-plugin/marketplace.json"), "utf8"),
	);
	expect(market).toEqual({
		name: "collab-local",
		description: "Local marketplace for testing the collab plugin",
		owner: { name: "collab-mcp" },
		plugins: [
			{
				name: "collab",
				source: "./plugin",
				description: manifest.description,
			},
		],
	});
});

test("an unknown compile target is refused", () => {
	const r = spawnSync(
		process.execPath,
		[script, "--outdir", join(dir, "x"), "--target", "bun-plan9"],
		{ encoding: "utf8" },
	);
	expect(r.status).toBe(2);
});

function build(args: string[]) {
	return spawnSync(process.execPath, [script, ...args], {
		encoding: "utf8",
		timeout: 30_000,
	});
}

test("a broken binary (empty, all zero bytes, not runnable) fails the build", () => {
	const cases: [string, Buffer | string][] = [
		["empty", ""],
		["zeros", Buffer.alloc(4096)],
		["fails", "#!/bin/sh\nexit 3\n"],
	];
	for (const [name, content] of cases) {
		if (name === "fails" && process.platform === "win32") continue;
		const bad = join(dir, `bad-${name}`);
		writeFileSync(bad, content);
		const o = join(dir, `out-${name}`);
		const r = build(["--outdir", o, "--binary-from", bad]);
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("build-plugin:");
		expect(tree(o)).not.toContain("plugin/.mcp.json");
	}
});

test("Windows targets ship collab-claude.exe and the manifests name it", () => {
	const fake = join(dir, "fake.exe");
	writeFileSync(fake, Buffer.concat([Buffer.from("MZ"), Buffer.alloc(62)]));
	const o = join(dir, "out-win");
	const r = build([
		"--outdir",
		o,
		"--target",
		"bun-windows-x64",
		"--binary-from",
		fake,
	]);
	expect(r.status).toBe(0);
	expect(tree(o)).toContain("plugin/runtime/collab-claude.exe");
	expect(tree(o)).not.toContain("plugin/runtime/collab-claude");
	const exe = `\${CLAUDE_PLUGIN_ROOT}/runtime/collab-claude.exe`;
	const mcp = JSON.parse(readFileSync(join(o, "plugin/.mcp.json"), "utf8"));
	expect(mcp.mcpServers.collab.command).toBe(exe);
	const hooks = JSON.parse(
		readFileSync(join(o, "plugin/hooks/hooks.json"), "utf8"),
	);
	for (const groups of Object.values(hooks.hooks) as {
		hooks: { command: string }[];
	}[][]) {
		expect(groups[0]?.hooks[0]?.command).toBe(exe);
	}
	// An ELF file is not a Windows binary.
	const elf = join(dir, "fake.elf");
	writeFileSync(elf, Buffer.from("7f454c46020101", "hex"));
	expect(
		build([
			"--outdir",
			join(dir, "out-win2"),
			"--target",
			"bun-windows-x64",
			"--binary-from",
			elf,
		]).status,
	).toBe(1);
});
