// connector-core must never name a specific harness: everything harness
// specific comes in through a HarnessProfile from a connector package.

import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SRC = fileURLToPath(new URL(".", import.meta.url));
const NAMES = /claude|codex|opencode/i;

function files(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
		e.isDirectory()
			? files(join(dir, e.name))
			: e.name.endsWith(".ts")
				? [join(dir, e.name)]
				: [],
	);
}

test("no source or test file names a harness", () => {
	const self = join(SRC, "neutral.test.ts");
	const hits = files(SRC)
		.filter((f) => f !== self)
		.flatMap((f) =>
			readFileSync(f, "utf8")
				.split("\n")
				.map((line, i) => ({ f, i, line }))
				.filter((l) => NAMES.test(l.line))
				.map((l) => `${l.f.slice(SRC.length)}:${l.i + 1}: ${l.line.trim()}`),
		);
	expect(hits).toEqual([]);
});
