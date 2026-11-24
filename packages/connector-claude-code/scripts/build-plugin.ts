// Assembles the Claude Code plugin directory:
//   bun run build:plugin [--outdir dist] [--target bun-linux-x64] [--binary-from path]
//
// Writes <outdir>/plugin (plugin.json, .mcp.json, hooks/hooks.json,
// skills/, runtime/collab-claude) and <outdir>/.claude-plugin/marketplace.json,
// a local marketplace listing that plugin for testing:
//   claude --plugin-dir <outdir>/plugin
//   /plugin marketplace add <outdir>    then  /plugin install collab@collab-local
//
// The binary is built with scripts/build-binary.ts when the package has one
// (the MCP server work package), otherwise by compiling src/main.ts here.
// --binary-from copies an already built binary instead (tests, CI caches).
//
// The binary lives in runtime/, a folder Claude Code gives no meaning to:
// a plugin's bin/ is put on the Bash tool's PATH (a second way around the
// MCP tools' dialogs), and claude.ai / Cowork refuse plugins with bin/.
// For Windows targets the file is runtime/collab-claude.exe and the
// manifests (.mcp.json, hooks/hooks.json) are rewritten to that name, since
// exec-form hooks need a real .exe path. After the build the file is
// checked (executable format of the target; `version` must run when the
// target matches this host), so a broken compiler output never ships.

import { spawnSync } from "node:child_process";
import {
	chmodSync,
	closeSync,
	copyFileSync,
	cpSync,
	existsSync,
	mkdirSync,
	openSync,
	readFileSync,
	readSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

export const PLUGIN_NAME = "collab";
export const MARKETPLACE_NAME = "collab-local";
export const BINARY_NAME = "collab-claude";
/** Plugin folder of the binary (never bin/, see above). */
export const RUNTIME_DIR = "runtime";
/** How the manifests reference the binary (before the Windows rewrite). */
export const BINARY_REF = `\${CLAUDE_PLUGIN_ROOT}/${RUNTIME_DIR}/${BINARY_NAME}`;

// Mirrors Bun.Build.CompileTarget (same check as the CLI build script).
const TARGET_PATTERN =
	/^bun-(darwin-(x64|arm64)|darwin-x64-(baseline|modern)|linux-(x64|arm64)(-(glibc|musl))?|linux-x64-(baseline|modern)-(glibc|musl)|windows-x64(-(baseline|modern))?)$/;

const root = fileURLToPath(new URL("..", import.meta.url));
const { values } = parseArgs({
	options: {
		outdir: { type: "string", default: join(root, "dist") },
		target: { type: "string" },
		"binary-from": { type: "string" },
	},
});

const target = values.target;
if (target !== undefined && !TARGET_PATTERN.test(target)) {
	console.error(
		`unknown --target "${target}"; expected e.g. bun-linux-x64, bun-darwin-arm64, bun-windows-x64`,
	);
	process.exit(2);
}

const outdir = resolve(values.outdir);
const pluginDir = join(outdir, "plugin");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
	version: string;
};

rmSync(pluginDir, { recursive: true, force: true });
mkdirSync(outdir, { recursive: true });
cpSync(join(root, "plugin"), pluginDir, { recursive: true });

// The plugin version follows the package version.
const manifestPath = join(pluginDir, ".claude-plugin", "plugin.json");
const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<
	string,
	unknown
>;
manifest.version = pkg.version;
writeFileSync(manifestPath, `${JSON.stringify(manifest, null, "\t")}\n`);

// Platform and architecture the binary is built for (default: this host).
function targetPlatformOf(t: string | undefined): string {
	if (!t) return process.platform;
	if (t.startsWith("bun-windows")) return "win32";
	if (t.startsWith("bun-darwin")) return "darwin";
	return "linux";
}
const targetPlatform = targetPlatformOf(target);
const targetArch = !target
	? process.arch
	: target.includes("arm64")
		? "arm64"
		: "x64";
const exe = targetPlatform === "win32" ? ".exe" : "";

const runtimeDir = join(pluginDir, RUNTIME_DIR);
mkdirSync(runtimeDir, { recursive: true });
const binary = join(runtimeDir, `${BINARY_NAME}${exe}`);

function writeJson(path: string, value: unknown): void {
	writeFileSync(path, `${JSON.stringify(value, null, "\t")}\n`);
}

/** Points the manifests at the .exe name (Windows targets). */
function rewriteManifests(): void {
	if (!exe) return;
	const fix = (value: unknown) =>
		value === BINARY_REF ? `${BINARY_REF}${exe}` : value;
	const mcpPath = join(pluginDir, ".mcp.json");
	const mcp = JSON.parse(readFileSync(mcpPath, "utf8")) as {
		mcpServers: Record<string, { command: unknown }>;
	};
	for (const server of Object.values(mcp.mcpServers)) {
		server.command = fix(server.command);
	}
	writeJson(mcpPath, mcp);
	const hooksPath = join(pluginDir, "hooks", "hooks.json");
	const hooks = JSON.parse(readFileSync(hooksPath, "utf8")) as {
		hooks: Record<string, { hooks: { command: unknown }[] }[]>;
	};
	for (const groups of Object.values(hooks.hooks)) {
		for (const group of groups) {
			for (const h of group.hooks) h.command = fix(h.command);
		}
	}
	writeJson(hooksPath, hooks);
}

async function buildBinary(): Promise<void> {
	const from = values["binary-from"];
	if (from !== undefined) {
		copyFileSync(resolve(from), binary);
		return;
	}
	const shared = join(root, "scripts", "build-binary.ts");
	if (existsSync(shared)) {
		const args = [shared, "--outfile", binary];
		if (target) args.push("--target", target);
		const r = spawnSync(process.execPath, args, { stdio: "inherit" });
		if (r.status !== 0) process.exit(r.status ?? 1);
		return;
	}
	const result = await Bun.build({
		entrypoints: [join(root, "src", "main.ts")],
		compile: {
			outfile: binary,
			...(target ? { target: target as Bun.Build.CompileTarget } : {}),
		},
		minify: true,
		sourcemap: "none",
	});
	if (!result.success) {
		for (const log of result.logs) console.error(log);
		process.exit(1);
	}
}

function fail(message: string): never {
	console.error(`build-plugin: ${message}`);
	rmSync(pluginDir, { recursive: true, force: true });
	process.exit(1);
}

/** The first `n` bytes of a file (fewer when it is shorter). */
function head(path: string, n: number): Buffer {
	const fd = openSync(path, "r");
	try {
		const buf = Buffer.alloc(n);
		return buf.subarray(0, readSync(fd, buf, 0, n, 0));
	} finally {
		closeSync(fd);
	}
}

/** Executable formats per platform (first bytes, hex). */
const MAGIC: Readonly<Record<string, readonly string[]>> = {
	linux: ["7f454c46"],
	darwin: ["cffaedfe", "cefaedfe", "cafebabe"],
	win32: ["4d5a"],
};

/**
 * Fails the build unless the binary is a non-empty executable of the target
 * format and, when it can run on this host, answers `version`. Compiler
 * flakes (an all-zero output was seen) would otherwise ship a binary that
 * breaks every hook and the MCP server.
 */
function verifyBinary(): void {
	if (!existsSync(binary)) fail(`missing ${binary}`);
	const size = statSync(binary).size;
	if (size === 0) fail(`empty binary ${binary}`);
	const magic = head(binary, 4).toString("hex");
	// A prebuilt test stand-in may be a script ("#!").
	const script =
		values["binary-from"] !== undefined && magic.startsWith("2321");
	const formats = MAGIC[targetPlatform] ?? [];
	if (!script && !formats.some((m) => magic.startsWith(m))) {
		fail(`${binary} is not a ${targetPlatform} executable`);
	}
	if (process.platform !== "win32") chmodSync(binary, 0o755);
	if (targetPlatform !== process.platform || targetArch !== process.arch) {
		console.log(`binary: ${size} bytes (cross target, not run)`);
		return;
	}
	const r = spawnSync(binary, ["version"], {
		encoding: "utf8",
		timeout: 30_000,
		stdio: ["ignore", "pipe", "pipe"],
	});
	if (r.status !== 0 || !/\S/.test(r.stdout ?? "")) {
		fail(`${binary} does not run ("version" gave ${r.status ?? r.signal})`);
	}
	console.log(`binary: ${size} bytes, ${(r.stdout ?? "").trim()}`);
}

await buildBinary();
verifyBinary();
rewriteManifests();

const marketplace = {
	name: MARKETPLACE_NAME,
	description: "Local marketplace for testing the collab plugin",
	owner: { name: "collab-mcp" },
	plugins: [
		{
			name: PLUGIN_NAME,
			source: "./plugin",
			description: manifest.description,
		},
	],
};
const marketDir = join(outdir, ".claude-plugin");
mkdirSync(marketDir, { recursive: true });
writeJson(join(marketDir, "marketplace.json"), marketplace);

console.log(`plugin: ${pluginDir}`);
console.log(`marketplace: ${outdir} (${PLUGIN_NAME}@${MARKETPLACE_NAME})`);
