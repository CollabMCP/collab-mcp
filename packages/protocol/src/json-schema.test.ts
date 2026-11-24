import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { buildJsonSchemaFiles } from "./json-schema.ts";

const schemaDir = fileURLToPath(
	new URL("../../../spec/schemas/", import.meta.url),
);

describe("spec/schemas", () => {
	const expected = buildJsonSchemaFiles();

	test("has exactly the exported schema files (run bun run export-schemas)", () => {
		const onDisk = readdirSync(schemaDir)
			.filter((f) => f.endsWith(".json"))
			.sort();
		expect(onDisk).toEqual(Object.keys(expected).sort());
	});

	test.each(Object.entries(expected))("%s is up to date", (name, content) => {
		expect(readFileSync(`${schemaDir}${name}`, "utf8")).toBe(content);
	});

	test("task_result: filePending only on completed, in the JSON Schema itself", () => {
		const json = expected["item-payload.json"] ?? "";
		const schema = JSON.parse(json) as {
			oneOf: { oneOf?: { properties: Record<string, unknown> }[] }[];
		};
		const result = schema.oneOf.find((o) => o.oneOf !== undefined)?.oneOf;
		expect(result).toBeDefined();
		const byStatus = Object.fromEntries(
			(result ?? []).map((v) => [
				(v.properties.status as { const: string }).const,
				Object.keys(v.properties),
			]),
		);
		expect(byStatus.completed).toContain("filePending");
		expect(byStatus.failed).not.toContain("filePending");
		expect(byStatus.failed).toContain("errorCode");
	});

	test("byte bounds are annotated", () => {
		expect(expected["task-hints.json"]).toContain('"x-maxUtf8Bytes": 1024');
	});
});
