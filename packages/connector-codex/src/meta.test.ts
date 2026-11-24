import { expect, test } from "bun:test";
import { join } from "node:path";
import {
	callSessionOf,
	codexExecutableOf,
	dataDirProtection,
	isModelCall,
} from "./meta.ts";

const DATA = "/home/u/.local/share/collab";
const CWD = "/home/u/project";

function state(
	entries: unknown[],
	options: { autoReview?: boolean | null; cwd?: string } = {},
) {
	const meta: Record<string, unknown> = {
		"codex/sandbox-state": {
			permissionProfile: {
				type: "managed",
				file_system: { type: "restricted", entries },
				network: { type: "restricted" },
			},
			sandboxCwd: `file://${options.cwd ?? CWD}`,
		},
	};
	if (options.autoReview !== null) {
		meta["x-codex-turn-metadata"] = {
			auto_review_enabled: options.autoReview ?? false,
		};
	}
	return meta;
}

const special = (kind: string, extra: Record<string, unknown> = {}) => ({
	type: "special",
	value: { kind, ...extra },
});
/** The built-in :workspace profile, roughly. */
const workspace = [
	{ path: special("root"), access: "read" },
	{ path: special("minimal"), access: "read" },
	{ path: special("project_roots"), access: "write" },
	{ path: special("tmpdir"), access: "write" },
	{ path: special("slash_tmp"), access: "write" },
	{ path: special("project_roots", { subpath: ".git" }), access: "read" },
];
const deny = (path: string) => ({
	path: { type: "path", path },
	access: "deny",
});
const read = (path: string) => ({
	path: { type: "path", path },
	access: "read",
});
const LINUX = "linux";
const protects = (
	meta: Record<string, unknown> | undefined,
	platform = LINUX,
) => dataDirProtection(meta, DATA, platform);

test("the session is the root session id; a different thread is a helper", () => {
	expect(callSessionOf({ sessionId: "s1", threadId: "s1" })).toEqual({
		sessionId: "s1",
		primary: true,
	});
	expect(callSessionOf({ sessionId: "s1", threadId: "t2" })).toEqual({
		sessionId: "s1",
		primary: false,
	});
	expect(callSessionOf({ sessionId: "s1" })?.primary).toBe(true);
	expect(callSessionOf(undefined)).toBeUndefined();
	expect(callSessionOf({ sessionId: "a\nb" })).toBeUndefined();
	expect(callSessionOf({ sessionId: 7 })).toBeUndefined();
	expect(callSessionOf({ sessionId: "x".repeat(300) })).toBeUndefined();
});

test("model calls carry session and call ids; hook calls only the thread", () => {
	expect(isModelCall({ sessionId: "s", threadId: "s", callId: "c" })).toBe(
		true,
	);
	expect(isModelCall({ threadId: "s" })).toBe(false);
	expect(isModelCall(undefined)).toBe(false);
});

test("the Codex executable comes only as an absolute path", () => {
	expect(
		codexExecutableOf({
			"codex/sandbox-launcher": { codexExecutable: "/usr/bin/codex" },
		}),
	).toBe("/usr/bin/codex");
	expect(
		codexExecutableOf({
			"codex/sandbox-launcher": { codexExecutable: "codex" },
		}),
	).toBeUndefined();
	expect(codexExecutableOf({})).toBeUndefined();
});

test("a plain path deny rule for the data dir or a parent protects it", () => {
	expect(protects(state([...workspace, deny(DATA)]))).toBeUndefined();
	expect(
		protects(state([...workspace, deny("/home/u/.local/share")])),
	).toBeUndefined();
	expect(
		protects(state([...workspace, deny(`file://${DATA}`)])),
	).toBeUndefined();
	// A read rule on exactly the data dir loses against the deny (tie).
	expect(
		protects(state([...workspace, deny(DATA), read(DATA)])),
	).toBeUndefined();
	// Case-insensitive file systems.
	expect(
		protects(state([...workspace, deny(DATA.toUpperCase())]), "darwin"),
	).toBeUndefined();
});

test("anything else keeps dialogs off (fails closed)", () => {
	const off = (meta: Record<string, unknown> | undefined, platform = LINUX) =>
		expect(protects(meta, platform)).toBeString();
	off(undefined);
	off({});
	off(state(workspace));
	off(state([...workspace, deny("/home/u/other")]));
	off(state([...workspace, deny(join(DATA, "sub"))]));
	// Deny globs are matched once when a command starts: not a protection.
	off(
		state([
			...workspace,
			{ path: { type: "glob_pattern", pattern: `${DATA}/**` }, access: "deny" },
		]),
	);
	// A read rule inside the denied folder reaches into it.
	off(state([...workspace, deny(DATA), read(join(DATA, "x"))]));
	// A more specific read rule below the deny wins.
	off(state([deny("/home/u"), read("/home/u/.local")]));
	// A read glob or an unknown special path could reach into it.
	off(
		state([
			...workspace,
			deny(DATA),
			{ path: { type: "glob_pattern", pattern: "/home/**" }, access: "read" },
		]),
	);
	off(
		state([
			...workspace,
			deny(DATA),
			{ path: special("something_new"), access: "read" },
		]),
	);
	// The project (writable) is inside the data dir.
	off(state([...workspace, deny(DATA)], { cwd: join(DATA, "proj") }));
	// Case-sensitive here: a differently cased deny is another folder.
	off(state([...workspace, deny(DATA.toUpperCase())]));
	off({ "codex/sandbox-state": { permissionProfile: { type: "disabled" } } });
	off({ "codex/sandbox-state": { permissionProfile: { type: "external" } } });
	off(
		state([
			{ path: { type: "glob_pattern", pattern: "**/*.env" }, access: "deny" },
		]),
	);
	off(state([deny("relative/path")]));
	off(state([{ path: { type: "path", path: DATA }, access: "maybe" }]));
});

test("a reviewer model, unknown reviewer settings or Windows keep dialogs off", () => {
	const ok = [...workspace, deny(DATA)];
	expect(protects(state(ok, { autoReview: true }))).toContain("auto_review");
	expect(protects(state(ok, { autoReview: null }))).toContain(
		"who reviews approvals",
	);
	expect(protects(state(ok), "win32")).toContain("Windows");
});
