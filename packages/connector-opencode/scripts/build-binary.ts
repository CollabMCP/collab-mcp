// Builds the `collab-opencode` single binary (Bun runtime embedded), the same
// way as packages/cli/scripts/build-binary.ts:
//   bun run build:binary [--target bun-linux-x64] [--outfile dist/bin/collab-opencode]
//
// The binary always runs on Bun and uses bun:sqlite. The client-core Node
// driver loads node:sqlite lazily, so the bundle never resolves it.
//
// COLLAB_OFFICIAL_SERVER_URL=https://... at build time compiles in the default
// login server; unset, login needs an explicit server.

import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
	OFFICIAL_SERVER_URL_DEFINE,
	officialServerUrlDefine,
} from "@collab-mcp/client-core";

// Mirrors Bun.Build.CompileTarget.
const TARGET_PATTERN =
	/^bun-(darwin-(x64|arm64)|darwin-x64-(baseline|modern)|linux-(x64|arm64)(-(glibc|musl))?|linux-x64-(baseline|modern)-(glibc|musl)|windows-x64(-(baseline|modern))?)$/;

const root = fileURLToPath(new URL("..", import.meta.url));
const { values } = parseArgs({
	options: {
		target: { type: "string" },
		outfile: {
			type: "string",
			default: join(root, "dist/bin/collab-opencode"),
		},
	},
});

const target = values.target;
if (target !== undefined && !TARGET_PATTERN.test(target)) {
	console.error(
		`unknown --target "${target}"; expected e.g. bun-linux-x64, bun-linux-arm64-musl, bun-darwin-arm64, bun-windows-x64`,
	);
	process.exit(2);
}

// The default login server (empty: login needs an explicit server).
let define: Record<string, string>;
try {
	define = officialServerUrlDefine(process.env[OFFICIAL_SERVER_URL_DEFINE]);
} catch (error) {
	console.error(`${OFFICIAL_SERVER_URL_DEFINE}: ${(error as Error).message}`);
	process.exit(2);
}

const result = await Bun.build({
	entrypoints: [join(root, "src/main.ts")],
	compile: {
		outfile: values.outfile,
		...(target ? { target: target as Bun.Build.CompileTarget } : {}),
	},
	define,
	minify: true,
	sourcemap: "none",
});

if (!result.success) {
	for (const log of result.logs) console.error(log);
	process.exit(1);
}
console.log(`built ${values.outfile}`);
