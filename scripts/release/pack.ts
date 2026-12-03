// Builds the npm tarballs of the published packages, at one version.
//
//   bun scripts/release/pack.ts --version 0.1.0 [--out out/release]
//
// The packages in the repository export their TypeScript source (Bun and the
// workspace run it as it is). Node does not strip types from files under
// node_modules, so what is published is compiled: each package is compiled to
// JavaScript with declarations in a staging folder, gets a manifest written
// for npm (exports and bin pointing at dist, workspace dependencies at the
// same version, no scripts), and is packed there. The repository's own
// manifests are not changed. Run `bun install` first; it runs `tsc -b`
// itself, which the per-package builds need for the declarations of the
// packages they depend on.

import { spawnSync } from "node:child_process";
import {
	copyFileSync,
	cpSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";

/** In dependency order: each one only depends on those before it. */
export const PUBLISHED = [
	"crypto",
	"protocol",
	"client-core",
	"cli",
	"connector-core",
] as const;

/** Version constants set to the published version in the compiled output. */
const STAMPED: Partial<Record<string, [file: string, constant: string][]>> = {
	cli: [["version.js", "CLI_VERSION"]],
	"connector-core": [["mcp/server.js", "SERVER_VERSION"]],
};

const REPOSITORY = "https://github.com/CollabMCP/collab-mcp";
const SEMVER =
	/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$/;

type Manifest = Record<string, unknown> & {
	name: string;
	exports?: Record<string, string>;
	bin?: Record<string, string>;
	dependencies?: Record<string, string>;
};

/** `./src/a/b.ts` -> `./dist/a/b` (no extension), or throws. */
function distBase(path: string): string {
	const m = /^\.\/src\/(.+)\.ts$/.exec(path);
	if (!m) throw new Error(`not a ./src/*.ts entry: ${path}`);
	return `./dist/${m[1]}`;
}

/** The manifest published for `source`, at `version`. */
export function publishedManifest(
	source: Manifest,
	version: string,
	dir: string,
): Record<string, unknown> {
	const exports: Record<string, { types: string; default: string }> = {};
	for (const [key, path] of Object.entries(source.exports ?? {})) {
		const base = distBase(path);
		exports[key] = { types: `${base}.d.ts`, default: `${base}.js` };
	}
	const bin: Record<string, string> = {};
	for (const [name, path] of Object.entries(source.bin ?? {})) {
		bin[name] = `${distBase(path)}.js`;
	}
	const dependencies: Record<string, string> = {};
	for (const [name, range] of Object.entries(source.dependencies ?? {})) {
		dependencies[name] = range.startsWith("workspace:") ? version : range;
	}
	const out: Record<string, unknown> = {
		name: source.name,
		version,
		description: source.description,
		license: source.license,
		type: source.type,
		repository: { type: "git", url: `git+${REPOSITORY}.git`, directory: dir },
		homepage: `${REPOSITORY}/tree/main/${dir}#readme`,
		bugs: `${REPOSITORY}/issues`,
		engines: source.engines,
		bin: Object.keys(bin).length > 0 ? bin : undefined,
		exports,
		files: ["dist", "README.md", "LICENSE"],
		dependencies:
			Object.keys(dependencies).length > 0 ? dependencies : undefined,
		publishConfig: { access: "public" },
	};
	for (const key of Object.keys(out)) {
		if (out[key] === undefined) delete out[key];
	}
	return out;
}

function run(cmd: string[], cwd: string): string {
	const r = spawnSync(cmd[0] as string, cmd.slice(1), {
		cwd,
		encoding: "utf8",
	});
	if (r.status !== 0) {
		throw new Error(
			`${cmd.join(" ")} failed (${r.status}):\n${r.stdout}${r.stderr}`,
		);
	}
	return r.stdout;
}

function walk(dir: string): string[] {
	const files: string[] = [];
	for (const e of readdirSync(dir, { withFileTypes: true })) {
		const p = join(dir, e.name);
		if (e.isDirectory()) files.push(...walk(p));
		else files.push(p);
	}
	return files;
}

/** Stages and packs one package; returns the tarball path. */
function pack(root: string, name: string, version: string, out: string) {
	const dir = `packages/${name}`;
	const pkg = join(root, dir);
	const stage = join(out, "stage", name);
	rmSync(stage, { recursive: true, force: true });
	mkdirSync(stage, { recursive: true });

	// JavaScript and declarations, `.ts` imports rewritten to `.js`.
	run(
		[
			"bunx",
			"tsc",
			"-p",
			join(pkg, "tsconfig.json"),
			"--outDir",
			join(stage, "dist"),
			"--emitDeclarationOnly",
			"false",
			"--composite",
			"false",
			"--incremental",
			"false",
			"--declarationMap",
			"false",
		],
		root,
	);
	// JavaScript that is source already (the generated WebAssembly glue): copy.
	const src = join(pkg, "src");
	for (const file of walk(src)) {
		if (!/\.(?:m?js|d\.ts)$/.test(file)) continue;
		const to = join(stage, "dist", relative(src, file));
		if (file.endsWith(".d.ts") && existsSync(to)) continue;
		mkdirSync(dirname(to), { recursive: true });
		copyFileSync(file, to);
	}
	// Tests are not published.
	for (const file of walk(join(stage, "dist"))) {
		if (/\.test\.(?:js|d\.ts)$/.test(file)) rmSync(file);
	}
	// The version the package reports is the one it is published at.
	for (const [file, constant] of STAMPED[name] ?? []) {
		const path = join(stage, "dist", file);
		const before = readFileSync(path, "utf8");
		const pattern = new RegExp(`(export const ${constant} = )"0\\.0\\.0";`);
		if (!pattern.test(before))
			throw new Error(`${dir}: ${constant} = "0.0.0" not found in ${file}`);
		writeFileSync(
			path,
			before.replace(pattern, `$1${JSON.stringify(version)};`),
		);
	}

	const source = JSON.parse(
		readFileSync(join(pkg, "package.json"), "utf8"),
	) as Manifest;
	const manifest = publishedManifest(source, version, dir);
	writeFileSync(
		join(stage, "package.json"),
		`${JSON.stringify(manifest, null, 2)}\n`,
	);
	for (const extra of ["README.md", "LICENSE"]) {
		if (existsSync(join(pkg, extra)))
			cpSync(join(pkg, extra), join(stage, extra));
	}
	if (!existsSync(join(stage, "LICENSE")))
		throw new Error(`${dir} has no LICENSE`);
	// Every entry the manifest names must exist.
	const entries = [
		...Object.values(
			manifest.exports as Record<string, Record<string, string>>,
		).flatMap((e) => Object.values(e)),
		...Object.values((manifest.bin ?? {}) as Record<string, string>),
	];
	for (const entry of entries) {
		if (!existsSync(join(stage, entry)))
			throw new Error(`${source.name}: ${entry} was not built`);
	}

	const tarballs = join(out, "tarballs");
	mkdirSync(tarballs, { recursive: true });
	run(["bun", "pm", "pack", "--destination", tarballs, "--quiet"], stage);
	const file = readdirSync(tarballs).find((f) =>
		f.startsWith(
			`${source.name.replace("@", "").replace("/", "-")}-${version}.tgz`,
		),
	);
	if (!file) throw new Error(`${source.name}: no tarball in ${tarballs}`);
	return join(tarballs, file);
}

if (import.meta.main) {
	const { values } = parseArgs({
		options: {
			version: { type: "string" },
			out: { type: "string", default: "out/release" },
		},
	});
	const version = values.version?.replace(/^v/, "") ?? "";
	if (!SEMVER.test(version)) {
		console.error("usage: bun scripts/release/pack.ts --version <semver>");
		process.exit(2);
	}
	const root = resolve(import.meta.dir, "../..");
	const out = resolve(root, values.out as string);
	rmSync(join(out, "tarballs"), { recursive: true, force: true });
	run(["bunx", "tsc", "-b"], root);
	for (const name of PUBLISHED) {
		console.log(relative(root, pack(root, name, version, out)));
	}
}
