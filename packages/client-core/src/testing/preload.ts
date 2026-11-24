// Test support, preloaded by `bun test` (see bunfig.toml): a default per-test
// timeout generous enough for a loaded machine, scaled by
// COLLAB_TEST_TIMEOUT_SCALE. Tests that need more set their own (scaled) one.
//
// `setDefaultTimeout` applies to the test file being loaded only: called here
// once, it reached the first file of a run and every other file kept bun's 5 s.
// So the call is added to the start of every test file as it is loaded (on its
// first line, so line numbers in errors stay the same).

import { setDefaultTimeout } from "bun:test";
import { readFile } from "node:fs/promises";
import { plugin } from "bun";
import { scaled } from "./workers.ts";

const DEFAULT_TIMEOUT_MS = scaled(15_000);

setDefaultTimeout(DEFAULT_TIMEOUT_MS);

plugin({
	name: "collab-test-timeout",
	setup(build) {
		build.onLoad({ filter: /\.test\.tsx?$/ }, async ({ path }) => ({
			contents: `import { setDefaultTimeout as __collabSetDefaultTimeout } from "bun:test"; __collabSetDefaultTimeout(${DEFAULT_TIMEOUT_MS});${await readFile(path, "utf8")}`,
			loader: path.endsWith("x") ? "tsx" : "ts",
		}));
	},
});
