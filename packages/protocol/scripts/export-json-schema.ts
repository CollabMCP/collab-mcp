// Writes JSON Schema (draft 2020-12) files for the public protocol schemas to
// spec/schemas and removes stale ones. Run with: bun run export-schemas (from
// packages/protocol).
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildJsonSchemaFiles } from "../src/json-schema.ts";

const outDir = join(
	dirname(fileURLToPath(import.meta.url)),
	"../../../spec/schemas",
);
mkdirSync(outDir, { recursive: true });

const files = buildJsonSchemaFiles();
for (const existing of readdirSync(outDir)) {
	if (existing.endsWith(".json") && !(existing in files)) {
		rmSync(join(outDir, existing));
		console.log(`removed ${existing}`);
	}
}
for (const [name, content] of Object.entries(files)) {
	writeFileSync(join(outDir, name), content);
	console.log(`wrote ${name}`);
}
