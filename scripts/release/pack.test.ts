import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PUBLISHED, publishedManifest } from "./pack.ts";

const root = join(import.meta.dir, "../..");
const manifest = (name: string) =>
	JSON.parse(
		readFileSync(join(root, "packages", name, "package.json"), "utf8"),
	);

describe("publishedManifest", () => {
	test("points exports and bin at the compiled files", () => {
		const out = publishedManifest(manifest("cli"), "1.2.3", "packages/cli");
		expect(out.exports).toEqual({
			".": { types: "./dist/index.d.ts", default: "./dist/index.js" },
			"./hook-guard": {
				types: "./dist/hook/guard.d.ts",
				default: "./dist/hook/guard.js",
			},
		});
		expect(out.bin).toEqual({ collab: "./dist/main.js" });
		expect(out.files).toEqual(["dist", "README.md", "LICENSE"]);
	});

	test("pins workspace dependencies to the same version and keeps the others", () => {
		const out = publishedManifest(
			manifest("connector-core"),
			"1.2.3",
			"packages/connector-core",
		);
		const deps = out.dependencies as Record<string, string>;
		expect(deps["@collab-mcp/client-core"]).toBe("1.2.3");
		expect(deps["@collab-mcp/crypto"]).toBe("1.2.3");
		expect(deps["@modelcontextprotocol/sdk"]).toBe(
			manifest("connector-core").dependencies["@modelcontextprotocol/sdk"],
		);
	});

	test("is public, versioned, and has no private flag or scripts", () => {
		const out = publishedManifest(
			manifest("crypto"),
			"1.2.3-rc.1",
			"packages/crypto",
		);
		expect(out.version).toBe("1.2.3-rc.1");
		expect(out.private).toBeUndefined();
		expect(out.scripts).toBeUndefined();
		expect(out.publishConfig).toEqual({ access: "public" });
		expect(out.repository).toEqual({
			type: "git",
			url: "git+https://github.com/CollabMCP/collab-mcp.git",
			directory: "packages/crypto",
		});
	});

	test("refuses an entry that is not TypeScript source", () => {
		expect(() =>
			publishedManifest(
				{ name: "x", exports: { ".": "./lib/index.js" } },
				"1.0.0",
				"packages/x",
			),
		).toThrow("not a ./src/*.ts entry");
	});

	test("only depends on packages published before it", () => {
		const seen = new Set<string>();
		for (const name of PUBLISHED) {
			const deps = Object.entries(manifest(name).dependencies ?? {})
				.filter(([, range]) => String(range).startsWith("workspace:"))
				.map(([dep]) => dep);
			for (const dep of deps) expect(seen).toContain(dep);
			seen.add(manifest(name).name);
		}
	});
});
