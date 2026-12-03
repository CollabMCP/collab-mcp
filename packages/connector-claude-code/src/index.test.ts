import { expect, test } from "bun:test";
import { packageName } from "./index.ts";

test("package is wired", () => {
	expect(packageName).toBe("@collabmcp/connector-claude-code");
});
