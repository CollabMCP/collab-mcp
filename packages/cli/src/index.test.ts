import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { CLI_VERSION, packageName } from "./index.ts";

test("package is wired", () => {
	expect(packageName).toBe("@collab-mcp/cli");
});

test("CLI_VERSION matches package.json", () => {
	const pkg = JSON.parse(
		readFileSync(new URL("../package.json", import.meta.url), "utf8"),
	);
	expect(CLI_VERSION).toBe(pkg.version);
	expect(pkg.bin.collab).toBe("./src/main.ts");
});
