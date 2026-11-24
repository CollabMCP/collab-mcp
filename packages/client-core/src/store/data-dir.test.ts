import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureDataDir, INSECURE_DIR_ENV, resolveDataDir } from "./data-dir.ts";
import { StoreError } from "./errors.ts";

describe("resolveDataDir", () => {
	test("linux default and XDG_DATA_HOME", () => {
		expect(
			resolveDataDir({ platform: "linux", env: {}, homeDir: "/home/a" }),
		).toBe("/home/a/.local/share/collaboratormcp");
		expect(
			resolveDataDir({
				platform: "linux",
				env: { XDG_DATA_HOME: "/xdg" },
				homeDir: "/home/a",
			}),
		).toBe("/xdg/collaboratormcp");
	});

	test("relative XDG_DATA_HOME is ignored", () => {
		expect(
			resolveDataDir({
				platform: "linux",
				env: { XDG_DATA_HOME: "rel/dir" },
				homeDir: "/home/a",
			}),
		).toBe("/home/a/.local/share/collaboratormcp");
	});

	test("macOS", () => {
		expect(
			resolveDataDir({
				platform: "darwin",
				env: { XDG_DATA_HOME: "/ignored" },
				homeDir: "/Users/a",
			}),
		).toBe("/Users/a/Library/Application Support/collaboratormcp");
	});

	test("Windows APPDATA and fallback", () => {
		expect(
			resolveDataDir({
				platform: "win32",
				env: { APPDATA: "C:\\Users\\a\\AppData\\Roaming" },
				homeDir: "C:\\Users\\a",
			}),
		).toBe("C:\\Users\\a\\AppData\\Roaming\\collaboratormcp");
		expect(
			resolveDataDir({ platform: "win32", env: {}, homeDir: "C:\\Users\\b" }),
		).toBe("C:\\Users\\b\\AppData\\Roaming\\collaboratormcp");
	});

	test("COLLAB_DATA_DIR overrides the OS default, option overrides env", () => {
		const env = { COLLAB_DATA_DIR: "/custom/dir", XDG_DATA_HOME: "/xdg" };
		expect(resolveDataDir({ platform: "linux", env, homeDir: "/h" })).toBe(
			"/custom/dir",
		);
		expect(
			resolveDataDir({
				platform: "linux",
				env,
				homeDir: "/h",
				dataDir: "/explicit",
			}),
		).toBe("/explicit");
		expect(
			resolveDataDir({
				platform: "linux",
				env: { COLLAB_DATA_DIR: "" },
				homeDir: "/h",
			}),
		).toBe("/h/.local/share/collaboratormcp");
	});
});

describe("ensureDataDir (Windows ACL, fake icacls)", () => {
	let root: string;
	afterEach(() => rmSync(root, { recursive: true, force: true }));
	const env = {
		USERNAME: "alice",
		USERDOMAIN: "PC1",
		SystemRoot: "C:\\Windows",
	};

	function fakeIcacls(acl: (path: string) => string, setOk = true) {
		const calls: string[][] = [];
		return {
			calls,
			runner: (file: string, args: readonly string[]) => {
				calls.push([file, ...args]);
				if (args.length > 1) return { status: setOk ? 0 : 5, stdout: "" };
				return { status: 0, stdout: acl(args[0] ?? "") };
			},
		};
	}

	test("a new dir gets an owner-only ACL; an owner-only ACL passes", () => {
		root = mkdtempSync(join(tmpdir(), "collab-acl-"));
		const dir = join(root, "d");
		const f = fakeIcacls(
			(p) =>
				`${p} PC1\\alice:(OI)(CI)(F)\n\nSuccessfully processed 1 files; Failed processing 0 files\n`,
		);
		const r = ensureDataDir(dir, {
			platform: "win32",
			env,
			aclRunner: f.runner,
		});
		expect(r.warnings).toEqual([]);
		expect(f.calls[0]).toEqual([
			"C:\\Windows\\System32\\icacls.exe",
			r.path,
			"/inheritance:r",
			"/grant:r",
			"PC1\\alice:(OI)(CI)F",
		]);
		// An existing dir is checked, not changed.
		ensureDataDir(dir, { platform: "win32", env, aclRunner: f.runner });
		expect(f.calls.at(-1)).toEqual([
			"C:\\Windows\\System32\\icacls.exe",
			r.path,
		]);
		expect(f.calls.filter((c) => c.includes("/grant:r"))).toHaveLength(1);
	});

	test("broad groups fail closed unless COLLAB_ALLOW_INSECURE_DIR=1", () => {
		root = mkdtempSync(join(tmpdir(), "collab-acl-"));
		const dir = join(root, "d");
		mkdirSync(dir);
		const f = fakeIcacls(
			(p) =>
				`${p} BUILTIN\\Administrators:(I)(OI)(CI)(F)\n   NT AUTHORITY\\Authenticated Users:(I)(OI)(CI)(M)\n`,
		);
		expect(() =>
			ensureDataDir(dir, { platform: "win32", env, aclRunner: f.runner }),
		).toThrow(/Authenticated Users/);
		const r = ensureDataDir(dir, {
			platform: "win32",
			env: { ...env, [INSECURE_DIR_ENV]: "1" },
			aclRunner: f.runner,
		});
		expect(r.warnings[0]).toContain("NT AUTHORITY\\Authenticated Users");
	});

	test("a failed ACL change fails closed; a failed check is a warning", () => {
		root = mkdtempSync(join(tmpdir(), "collab-acl-"));
		const failing = fakeIcacls(() => "", false);
		expect(() =>
			ensureDataDir(join(root, "new"), {
				platform: "win32",
				env,
				aclRunner: failing.runner,
			}),
		).toThrow(/owner-only ACL/);
		mkdirSync(join(root, "old"));
		const r = ensureDataDir(join(root, "old"), {
			platform: "win32",
			env,
			aclRunner: failing.runner,
		});
		expect(r.warnings[0]).toContain("could not check the ACL");
	});
});

describe.skipIf(process.platform === "win32")("ensureDataDir (POSIX)", () => {
	let root: string;
	afterEach(() => rmSync(root, { recursive: true, force: true }));

	const env = {};

	test("creates 0700 and tightens an existing dir", () => {
		root = mkdtempSync(join(tmpdir(), "collab-dd-"));
		const dir = join(root, "a", "b");
		expect(ensureDataDir(dir, { env })).toEqual({
			path: join(realpathSync(root), "a", "b"),
			warnings: [],
		});
		expect(statSync(dir).mode & 0o777).toBe(0o700);
		chmodSync(dir, 0o755);
		ensureDataDir(dir, { env });
		expect(statSync(dir).mode & 0o777).toBe(0o700);
	});

	test("rejects a file", () => {
		root = mkdtempSync(join(tmpdir(), "collab-dd-"));
		const file = join(root, "f");
		writeFileSync(file, "x");
		expect(() => ensureDataDir(file, { env })).toThrow(StoreError);
	});

	test("refuses a symlinked data dir, resolves symlinked parents", () => {
		root = mkdtempSync(join(tmpdir(), "collab-dd-"));
		const real = join(root, "real");
		mkdirSync(real, { mode: 0o700 });
		symlinkSync(real, join(root, "link"));
		const err = (() => {
			try {
				ensureDataDir(join(root, "link"), { env });
			} catch (e) {
				return e as StoreError;
			}
		})();
		expect(err?.code).toBe("data_dir_invalid");
		expect(err?.message).toContain("symlink");
		expect(ensureDataDir(join(root, "link", "d"), { env }).path).toBe(
			join(realpathSync(real), "d"),
		);
	});

	test("refuses a parent writable by others", () => {
		root = mkdtempSync(join(tmpdir(), "collab-dd-"));
		const shared = join(root, "shared");
		mkdirSync(shared);
		chmodSync(shared, 0o777);
		const err = (() => {
			try {
				ensureDataDir(join(shared, "d"), { env });
			} catch (e) {
				return e as StoreError;
			}
		})();
		expect(err?.code).toBe("data_dir_invalid");
		expect(err?.message).toContain("writable by other users");
		expect(err?.message).toContain(INSECURE_DIR_ENV);

		// Sticky (like /tmp) is fine. Bun's chmodSync drops the sticky bit.
		expect(spawnSync("chmod", ["1777", shared]).status).toBe(0);
		expect(ensureDataDir(join(shared, "d"), { env }).warnings).toEqual([]);
	});

	test("an existing group-writable data dir is refused, not chmodded", () => {
		root = mkdtempSync(join(tmpdir(), "collab-dd-"));
		const dir = join(root, "d");
		mkdirSync(dir);
		chmodSync(dir, 0o770);
		expect(() => ensureDataDir(dir, { env })).toThrow(StoreError);
		expect(statSync(dir).mode & 0o777).toBe(0o770);
	});

	test("COLLAB_ALLOW_INSECURE_DIR=1 turns refusals into warnings", () => {
		root = mkdtempSync(join(tmpdir(), "collab-dd-"));
		const shared = join(root, "shared");
		mkdirSync(shared);
		chmodSync(shared, 0o777);
		const info = ensureDataDir(join(shared, "d"), {
			env: { [INSECURE_DIR_ENV]: "1" },
		});
		expect(info.warnings).toHaveLength(1);
		expect(info.warnings[0]).toContain("writable by other users");
	});

	test("stops checking parents at the home dir", () => {
		root = mkdtempSync(join(tmpdir(), "collab-dd-"));
		const home = join(root, "home");
		mkdirSync(home);
		// A loose parent above the home dir is not our business.
		chmodSync(root, 0o777);
		expect(
			ensureDataDir(join(home, "d"), { env, homeDir: home }).warnings,
		).toEqual([]);
		chmodSync(root, 0o700);
	});
});
