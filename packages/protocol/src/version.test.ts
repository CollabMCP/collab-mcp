import { describe, expect, test } from "bun:test";
import {
	negotiateVersion,
	PROTOCOL_VERSION,
	SUPPORTED_PROTOCOL_VERSIONS,
	VersionHello,
} from "./version.ts";

describe("negotiateVersion", () => {
	test.each([
		[[1], [1], 1],
		[[1, 2, 3], [2, 3, 4], 3],
		[[3, 1, 2], [1, 2], 2],
		[[1], [2], null],
		[[], [1], null],
		[[1], [], null],
		[[0, -1, 1.5], [0, -1, 1.5], null],
	] as const)("%p x %p -> %p", (local, remote, expected) => {
		const r = negotiateVersion(local, remote);
		expect(r).toEqual(
			expected === null
				? { ok: false, error: "unsupported_version" }
				: { ok: true, version: expected },
		);
		// Symmetric.
		expect(negotiateVersion(remote, local)).toEqual(r);
	});

	test("current version is supported", () => {
		expect(SUPPORTED_PROTOCOL_VERSIONS).toContain(PROTOCOL_VERSION);
		expect(PROTOCOL_VERSION).toBe(1);
	});
});

describe("VersionHello", () => {
	test.each([
		[{ versions: [1] }, true],
		[{ versions: [1, 2] }, true],
		[{ versions: [] }, false],
		[{ versions: [0] }, false],
		[{ versions: [1.5] }, false],
		[{ versions: [65536] }, false],
		[{ versions: Array.from({ length: 33 }, (_, i) => i + 1) }, false],
		[{ versions: [1], extra: true }, false],
		[{}, false],
	])("%p -> %p", (value, ok) => {
		expect(VersionHello.safeParse(value).success).toBe(ok);
	});
});
