import { afterEach, beforeEach, expect, test } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	CONNECTION_MARKER_MAX_AGE_MS,
	claimKeys,
	deferReported,
	hookStateDir,
	markReported,
	REPORTED_RETENTION_MS,
	readHookState,
	sessionConnected,
	writeConnectionMarker,
	writeHookState,
} from "./state.ts";

const ID = "0190f3a2-7c1d-7000-8000-000000000001";
const DAY = 24 * 60 * 60 * 1000;
let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "collab-cc-state-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("a large backlog is kept (pruned by age, not by count)", () => {
	const t = Date.now();
	const keys = Array.from({ length: 3000 }, (_, i) => `dev/item-${i}`);
	writeHookState(dir, ID, markReported({ reported: {} }, keys, t), t);
	const back = readHookState(dir, ID, t + DAY);
	expect(Object.keys(back.reported)).toHaveLength(3000);
	expect(back.reported["dev/item-0"]).toBe(t);
});

test("keys older than the retention are forgotten", () => {
	const t = Date.now();
	let state = markReported({ reported: {} }, ["dev/old"], t);
	state = markReported(state, ["dev/new"], t + REPORTED_RETENTION_MS);
	writeHookState(dir, ID, state, t + REPORTED_RETENTION_MS);
	const back = readHookState(dir, ID, t + REPORTED_RETENTION_MS + 1);
	expect(Object.keys(back.reported)).toEqual(["dev/new"]);
});

test("marking keeps the first report time", () => {
	const s = markReported({ reported: { "dev/a": 1 } }, ["dev/a", "dev/b"], 5);
	expect(s.reported).toEqual({ "dev/a": 1, "dev/b": 5 });
});

test("the older list format reads as reported now; damage is an empty state", () => {
	const stateDir = dir;
	mkdirSync(stateDir, { recursive: true });
	writeFileSync(
		join(stateDir, `${ID}.json`),
		JSON.stringify({ reported: ["dev/a", 7, "dev/b"] }),
	);
	expect(readHookState(dir, ID, 42).reported).toEqual({
		"dev/a": 42,
		"dev/b": 42,
	});
	writeFileSync(join(stateDir, `${ID}.json`), "{not json");
	expect(readHookState(dir, ID).reported).toEqual({});
});

test("writes are atomic, owner-only and leave no temp files", () => {
	writeHookState(dir, ID, { reported: { "dev/a": Date.now() } });
	writeHookState(dir, ID, { reported: { "dev/b": Date.now() } });
	const stateDir = dir;
	expect(readdirSync(stateDir)).toEqual([`${ID}.json`]);
	if (process.platform !== "win32") {
		expect(statSync(join(stateDir, `${ID}.json`)).mode & 0o777).toBe(0o600);
		expect(statSync(stateDir).mode & 0o777).toBe(0o700);
	}
});

test("an instance id that is not id-shaped is never a path", () => {
	writeHookState(dir, "../escape", { reported: { "dev/a": 1 } });
	expect(readdirSync(dir)).toEqual([]);
	expect(readHookState(dir, "../escape").reported).toEqual({});
});

test("deferred keys stay reported for the delay, then count as new again", () => {
	const t = Date.now();
	const state = deferReported(
		markReported({ reported: {} }, ["a/1"], t),
		["a/1"],
		t,
		5 * 60_000,
	);
	writeHookState(dir, ID, state, t);
	expect(readHookState(dir, ID, t + 4 * 60_000).reported).toHaveProperty("a/1");
	expect(readHookState(dir, ID, t + 6 * 60_000).reported).not.toHaveProperty(
		"a/1",
	);
});

test("the connection marker holds back only while fresh and offline", () => {
	const t = Date.now();
	expect(sessionConnected(dir, ID, t)).toBe(true);
	writeConnectionMarker(dir, ID, false, t);
	expect(sessionConnected(dir, ID, t + 1000)).toBe(false);
	// Stale: the session stopped refreshing it, so it no longer holds anything.
	expect(sessionConnected(dir, ID, t + CONNECTION_MARKER_MAX_AGE_MS + 1)).toBe(
		true,
	);
	writeConnectionMarker(dir, ID, true, t);
	expect(sessionConnected(dir, ID, t)).toBe(true);
	writeFileSync(join(dir, `${ID}.conn.json`), "{ damaged");
	expect(sessionConnected(dir, ID, t)).toBe(true);
	expect(sessionConnected(dir, "../escape", t)).toBe(true);
});

test("claims are exclusive: what one caller claimed is never returned again", () => {
	const t = Date.now();
	expect(claimKeys(dir, ID, ["a/1", "a/2"], t)).toEqual(["a/1", "a/2"]);
	expect(claimKeys(dir, ID, ["a/2", "a/3"], t)).toEqual(["a/3"]);
	expect(claimKeys(dir, ID, ["a/1"], t)).toEqual([]);
	// No lock file is left behind.
	expect(readdirSync(dir).some((f) => f.endsWith(".lock"))).toBe(false);
});

test("a stale lock left by a crash does not block a claim", () => {
	const t = Date.now();
	mkdirSync(dir, { recursive: true });
	const lock = join(dir, `${ID}.lock`);
	writeFileSync(lock, "1");
	const old = new Date(t - 60_000);
	utimesSync(lock, old, old);
	expect(claimKeys(dir, ID, ["a/1"], t)).toEqual(["a/1"]);
});

test("each harness has its own hook state folder under the data dir", () => {
	expect(hookStateDir("/data", "example")).toBe(
		join("/data", "example", "hook-state"),
	);
	expect(() => hookStateDir("/data", "../x")).toThrow();
	expect(() => hookStateDir("/data", "")).toThrow();
});
