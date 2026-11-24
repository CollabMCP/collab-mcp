import { expect, test } from "bun:test";
import { ancestorPids, folderContains, parentPidOf } from "./instance.ts";

const posix = process.platform === "linux" || process.platform === "darwin";

test.skipIf(!posix)("ancestors start at the parent and walk up", () => {
	const chain = ancestorPids();
	expect(chain[0]).toBe(process.ppid);
	expect(chain.length).toBeGreaterThan(0);
	expect(new Set(chain).size).toBe(chain.length);
	expect(parentPidOf(process.pid)).toBe(process.ppid);
});

test("no ancestry where the platform has no cheap lookup", () => {
	expect(ancestorPids({ platform: "win32" })).toEqual([]);
	expect(parentPidOf(process.pid, "win32")).toBeUndefined();
	expect(parentPidOf(2 ** 31 - 2, process.platform)).toBeUndefined();
});

test("ancestry is bounded", () => {
	if (!posix) return;
	expect(ancestorPids({ maxDepth: 1 })).toEqual([process.ppid]);
});

test("folderContains matches the folder and below, not siblings", () => {
	expect(folderContains("/w/app", "/w/app")).toBe(true);
	expect(folderContains("/w/app", "/w/app/src")).toBe(true);
	expect(folderContains("/w/app/", "/w/app/src")).toBe(true);
	expect(folderContains("/w/app", "/w/application")).toBe(false);
	expect(folderContains("/w/app", "/w")).toBe(false);
	expect(folderContains("C:\\w\\app", "C:\\w\\app\\src")).toBe(true);
	expect(folderContains("C:\\w\\app", "C:\\w\\apple")).toBe(false);
});
