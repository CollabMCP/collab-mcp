import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Buffer } from "node:buffer";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isKeyRef, newKeyRef } from "./encoding.ts";
import { KeystoreError } from "./errors.ts";
import { readSecretFile, wrappingKeyFileName } from "./file.ts";
import { createKeystore, type KeystoreOptions } from "./keystore.ts";
import { spawnSecretRunner } from "./runner.ts";
import type {
	SecretCommand,
	SecretRunOptions,
	SecretRunResult,
} from "./types.ts";
import { dpapiKeyFileName, windowsPowerShellPath } from "./windows.ts";

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "collab-ks-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const KEY = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const KEY_HEX = Buffer.from(KEY).toString("hex");
const KEY_B64 = Buffer.from(KEY).toString("base64");
const REF = "0123456789abcdef0123456789abcdef";
const KEY_FILE = wrappingKeyFileName(REF);

interface Call {
	command: SecretCommand;
	options: SecretRunOptions;
}

const ok = (stdout = ""): SecretRunResult => ({
	ok: true,
	code: 0,
	stdout,
	stderr: "",
	timedOut: false,
});
const fail = (code = 1): SecretRunResult => ({
	ok: false,
	code,
	stdout: "",
	stderr: "err",
	timedOut: false,
});

function fakeRunner(respond: (call: Call) => SecretRunResult) {
	const calls: Call[] = [];
	return {
		calls,
		run: async (command: SecretCommand, options: SecretRunOptions) => {
			const call = { command, options };
			calls.push(call);
			return respond(call);
		},
	};
}

/** No secret material may ever appear in argv. */
function expectNoSecretInArgs(calls: Call[]) {
	for (const c of calls) {
		const argv = [c.command.file, ...c.command.args].join("\n");
		expect(argv).not.toContain(KEY_HEX);
		expect(argv).not.toContain(KEY_B64);
	}
}

function keystore(extra: Partial<KeystoreOptions>) {
	return createKeystore({
		dataDir: dir,
		timeoutMs: 1234,
		retryDelayMs: 0,
		...extra,
	});
}

describe("macOS keychain", () => {
	const base = {
		platform: "darwin",
		env: {},
		fileExists: (p: string) => p === "/usr/bin/security",
	};

	test("stores via `security -i` stdin and loads with find-generic-password", async () => {
		let stored = "";
		const fake = fakeRunner(({ command, options }) => {
			if (command.args[0] === "-i") {
				stored = /-w ([0-9a-f]+)\n$/.exec(options.stdin ?? "")?.[1] ?? "";
				return ok();
			}
			return stored ? ok(`${stored}\n`) : fail(44);
		});
		const ks = keystore({ ...base, run: fake.run });
		expect(await ks.status()).toEqual({
			kind: "keychain",
			backend: "macos-keychain",
		});
		expect(await ks.saveWrappingKey(KEY, REF)).toEqual({ kind: "keychain" });
		expect(Array.from(await ks.loadWrappingKey("keychain", REF))).toEqual(
			Array.from(KEY),
		);

		const account = REF;
		const [store, verifyLoad] = fake.calls;
		expect(store?.command).toEqual({ file: "/usr/bin/security", args: ["-i"] });
		expect(store?.options.stdin).toBe(
			`add-generic-password -U -s collaboratormcp -a ${account} -w ${KEY_HEX}\n`,
		);
		expect(verifyLoad?.command.args).toEqual([
			"find-generic-password",
			"-s",
			"collaboratormcp",
			"-a",
			account,
			"-w",
		]);
		expect(verifyLoad?.options.stdin).toBeUndefined();
		for (const c of fake.calls) expect(c.options.timeoutMs).toBe(1234);
		expectNoSecretInArgs(fake.calls);
		expect(existsSync(join(dir, KEY_FILE))).toBe(false);
	});

	test("falls back to the file when the item was not really stored", async () => {
		const fake = fakeRunner(({ command }) =>
			command.args[0] === "-i" ? ok() : fail(44),
		);
		const ks = keystore({ ...base, run: fake.run });
		expect((await ks.saveWrappingKey(KEY, REF)).kind).toBe("file");
		expect(Array.from(await ks.loadWrappingKey("file", REF))).toEqual(
			Array.from(KEY),
		);
		const err = await ks.loadWrappingKey("keychain", REF).catch((e) => e);
		expect(err).toBeInstanceOf(KeystoreError);
		expect(err.code).toBe("key_missing");
	});

	test("rejects malformed tool output", async () => {
		const fake = fakeRunner(() => ok("not-hex\n"));
		const ks = keystore({ ...base, run: fake.run });
		const err = await ks.loadWrappingKey("keychain", REF).catch((e) => e);
		expect(err.code).toBe("key_invalid");
	});

	test("missing security binary means file storage", async () => {
		const fake = fakeRunner(() => ok());
		const ks = keystore({ ...base, fileExists: () => false, run: fake.run });
		expect((await ks.status()).kind).toBe("file");
		expect((await ks.saveWrappingKey(KEY, REF)).kind).toBe("file");
		expect(fake.calls).toHaveLength(0);
	});
});

describe("Linux secret-tool", () => {
	const tool = "/usr/bin/secret-tool";
	const env = { PATH: "relative:/usr/bin", DBUS_SESSION_BUS_ADDRESS: "unix:x" };

	test("store gets the key on stdin, lookup returns it", async () => {
		let stored = "";
		const fake = fakeRunner(({ command, options }) => {
			if (command.args[0] === "store") {
				stored = options.stdin ?? "";
				return ok();
			}
			return stored ? ok(stored) : fail(1);
		});
		const ks = keystore({
			platform: "linux",
			env,
			fileExists: (p) => p === tool,
			run: fake.run,
		});
		expect(await ks.status()).toEqual({
			kind: "keychain",
			backend: "linux-secret-service",
		});
		expect(await ks.saveWrappingKey(KEY, REF)).toEqual({ kind: "keychain" });
		const account = REF;
		expect(fake.calls[0]?.command).toEqual({
			file: tool,
			args: [
				"store",
				"--label=collaboratormcp wrapping key",
				"service",
				"collaboratormcp",
				"account",
				account,
			],
		});
		expect(fake.calls[0]?.options.stdin).toBe(KEY_HEX);
		expect(fake.calls[1]?.command.args).toEqual([
			"lookup",
			"service",
			"collaboratormcp",
			"account",
			account,
		]);
		expectNoSecretInArgs(fake.calls);
	});

	test("needs both secret-tool and a session bus (WSL usually has neither)", async () => {
		const run = fakeRunner(() => ok()).run;
		const noTool = keystore({
			platform: "linux",
			env,
			fileExists: () => false,
			run,
		});
		expect(await noTool.status()).toMatchObject({ kind: "file" });

		const noBus = keystore({
			platform: "linux",
			env: { PATH: "/usr/bin" },
			fileExists: (p) => p === tool,
			run,
		});
		expect(await noBus.status()).toMatchObject({ kind: "file" });

		const runtimeBus = keystore({
			platform: "linux",
			env: { PATH: "/usr/bin", XDG_RUNTIME_DIR: "/run/user/1" },
			fileExists: (p) => p === tool || p === "/run/user/1/bus",
			run,
		});
		expect(await runtimeBus.status()).toMatchObject({ kind: "keychain" });
	});

	test("a failing or hanging secret-tool falls back to the file", async () => {
		const fake = fakeRunner(() => ({
			ok: false,
			code: null,
			stdout: "",
			stderr: "",
			timedOut: true,
		}));
		const ks = keystore({
			platform: "linux",
			env,
			fileExists: (p) => p === tool,
			run: fake.run,
		});
		expect((await ks.saveWrappingKey(KEY, REF)).kind).toBe("file");
		const err = await ks.loadWrappingKey("keychain", REF).catch((e) => e);
		expect(err.code).toBe("keychain_unavailable");
	});
});

describe("Windows DPAPI", () => {
	const env = { SystemRoot: "C:\\Windows" };
	const ps = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
	const decode = (args: string[]) =>
		Buffer.from(args[args.length - 1] ?? "", "base64").toString("utf16le");

	test("protects via stdin and stores the blob file", async () => {
		const fake = fakeRunner(({ command, options }) => {
			expect(decode(command.args)).toMatch(/::(Un)?[Pp]rotect\(/);
			// Fake "DPAPI": reversing the bytes is its own inverse.
			const input = Buffer.from((options.stdin ?? "").trim(), "base64");
			return ok(Buffer.from(input.reverse()).toString("base64"));
		});
		const ks = keystore({
			platform: "win32",
			env,
			fileExists: (p) => p === ps,
			run: fake.run,
		});
		expect(await ks.status()).toEqual({
			kind: "keychain",
			backend: "windows-dpapi",
		});
		expect(await ks.saveWrappingKey(KEY, REF)).toEqual({ kind: "keychain" });
		const blob = readFileSync(join(dir, dpapiKeyFileName(REF)), "ascii");
		expect(blob).toBe(
			Buffer.from(Buffer.from(KEY).reverse()).toString("base64"),
		);
		expect(Array.from(await ks.loadWrappingKey("keychain", REF))).toEqual(
			Array.from(KEY),
		);

		const [protect, unprotect] = fake.calls;
		expect(protect?.command.file).toBe(ps);
		expect(protect?.command.args.slice(0, 6)).toEqual([
			"-NoProfile",
			"-NoLogo",
			"-NonInteractive",
			"-ExecutionPolicy",
			"Bypass",
			"-EncodedCommand",
		]);
		expect(decode(protect?.command.args ?? [])).toContain(
			"DataProtectionScope]::CurrentUser",
		);
		expect(protect?.options.stdin).toBe(KEY_B64);
		expect(unprotect?.options.stdin).toBe(blob);
		expectNoSecretInArgs(fake.calls);
		for (const c of fake.calls) {
			expect(decode(c.command.args)).not.toContain(KEY_B64);
		}
	});

	test("DPAPI failure falls back to the file", async () => {
		const fake = fakeRunner(() => fail());
		const ks = keystore({
			platform: "win32",
			env,
			fileExists: (p) => p === ps,
			run: fake.run,
		});
		expect((await ks.saveWrappingKey(KEY, REF)).kind).toBe("file");
	});
});

describe("file storage", () => {
	test("fileOnly never runs a command", async () => {
		const fake = fakeRunner(() => ok());
		const ks = keystore({ platform: "darwin", fileOnly: true, run: fake.run });
		expect(await ks.status()).toMatchObject({ kind: "file", backend: "file" });
		expect((await ks.saveWrappingKey(KEY, REF)).kind).toBe("file");
		expect(fake.calls).toHaveLength(0);
	});

	test("rejects bad keys and missing files", async () => {
		const ks = keystore({ fileOnly: true });
		await expect(ks.saveWrappingKey(new Uint8Array(31), REF)).rejects.toThrow(
			KeystoreError,
		);
		const err = await ks.loadWrappingKey("file", REF).catch((e) => e);
		expect(err.code).toBe("key_missing");
		writeFileSync(join(dir, KEY_FILE), new Uint8Array(5), {
			mode: 0o600,
		});
		const short = await ks.loadWrappingKey("file", REF).catch((e) => e);
		expect(short.code).toBe("key_invalid");
	});

	test("no keychain on an unknown platform", async () => {
		const ks = keystore({ platform: "aix" });
		expect((await ks.status()).kind).toBe("file");
		const err = await ks.loadWrappingKey("keychain", REF).catch((e) => e);
		expect(err.code).toBe("keychain_unavailable");
	});

	test.skipIf(process.platform === "win32")(
		"is 0600 and refuses group/other access",
		async () => {
			const ks = keystore({ fileOnly: true });
			await ks.saveWrappingKey(KEY, REF);
			const path = join(dir, KEY_FILE);
			expect(statSync(path).mode & 0o777).toBe(0o600);
			chmodSync(path, 0o644);
			const err = await ks.loadWrappingKey("file", REF).catch((e) => e);
			expect(err.code).toBe("insecure_permissions");
			// Saving again replaces it with a fresh 0600 file.
			await ks.saveWrappingKey(KEY, REF);
			expect(statSync(path).mode & 0o777).toBe(0o600);
		},
	);

	test("key references are random 32-char hex", () => {
		const a = newKeyRef();
		expect(isKeyRef(a)).toBe(true);
		expect(a).not.toBe(newKeyRef());
		expect(isKeyRef("../../etc/passwd")).toBe(false);
		expect(isKeyRef(a.toUpperCase())).toBe(false);
		expect(() => wrappingKeyFileName("x; rm -rf /")).toThrow(KeystoreError);
	});

	test("each key reference gets its own file; discard removes it", async () => {
		const ks = keystore({ fileOnly: true });
		const other = newKeyRef();
		await ks.saveWrappingKey(KEY, REF);
		await ks.saveWrappingKey(new Uint8Array(32).fill(9), other);
		expect(Array.from(await ks.loadWrappingKey("file", REF))).toEqual(
			Array.from(KEY),
		);
		await ks.discardWrappingKey("file", other);
		expect(existsSync(join(dir, wrappingKeyFileName(other)))).toBe(false);
		expect(existsSync(join(dir, KEY_FILE))).toBe(true);
		// No temp files are left behind.
		expect(readdirSync(dir)).toEqual([KEY_FILE]);
	});

	test("fallback to the file reports why", async () => {
		const ks = keystore({ fileOnly: true });
		expect(await ks.saveWrappingKey(KEY, REF)).toEqual({
			kind: "file",
			fallbackReason: "keychain disabled",
		});
	});

	test.skipIf(process.platform === "win32")(
		"refuses a symlinked or non-regular key file",
		async () => {
			const ks = keystore({ fileOnly: true });
			const target = join(dir, "elsewhere");
			writeFileSync(target, KEY, { mode: 0o600 });
			symlinkSync(target, join(dir, KEY_FILE));
			const link = await ks.loadWrappingKey("file", REF).catch((e) => e);
			expect(link.code).toBe("key_invalid");
			expect(link.message).toContain("symlink");
			rmSync(join(dir, KEY_FILE));

			// A FIFO must not block the read.
			const fifo = join(dir, "fifo");
			if (spawnSync("mkfifo", ["-m", "600", fifo]).status === 0) {
				const err = (() => {
					try {
						readSecretFile(fifo);
					} catch (e) {
						return e as KeystoreError;
					}
				})();
				expect(err?.code).toBe("key_invalid");
			}
		},
	);
});

describe("keychain retries", () => {
	function flakyKeychain(failures: number) {
		const state = {
			stores: 0,
			removes: 0,
			value: undefined as Uint8Array | undefined,
		};
		const kc = {
			name: "macos-keychain" as const,
			kind: "keychain" as const,
			available: async () => true,
			store: async (key: Uint8Array) => {
				state.stores++;
				if (state.stores <= failures) {
					throw new KeystoreError("keychain_unavailable", "locked");
				}
				state.value = new Uint8Array(key);
			},
			load: async () => {
				if (!state.value) throw new KeystoreError("key_missing", "none");
				return new Uint8Array(state.value);
			},
			remove: async () => {
				state.removes++;
				state.value = undefined;
			},
		};
		return { kc, state };
	}

	test("a transient failure is retried", async () => {
		const { kc, state } = flakyKeychain(2);
		const ks = keystore({ keychain: kc });
		expect(await ks.saveWrappingKey(KEY, REF)).toEqual({ kind: "keychain" });
		expect(state.stores).toBe(3);
		expect(existsSync(join(dir, KEY_FILE))).toBe(false);
	});

	test("persistent failure falls back to the file with a reason", async () => {
		const { kc, state } = flakyKeychain(99);
		const ks = keystore({ keychain: kc, keychainAttempts: 3 });
		const saved = await ks.saveWrappingKey(KEY, REF);
		expect(saved.kind).toBe("file");
		expect(saved.fallbackReason).toBe(
			"macos-keychain failed 3 time(s) (keychain_unavailable)",
		);
		expect(state.stores).toBe(3);
		expect(state.removes).toBe(1);
		expect(Array.from(await ks.loadWrappingKey("file", REF))).toEqual(
			Array.from(KEY),
		);
	});
});

describe("helper tool lookup", () => {
	test("secret-tool is only taken from trusted system dirs, never PATH", async () => {
		const planted = "/home/u/project/node_modules/.bin/secret-tool";
		const fake = fakeRunner(() => ok());
		const ks = keystore({
			platform: "linux",
			env: {
				PATH: "/home/u/project/node_modules/.bin:/usr/bin",
				DBUS_SESSION_BUS_ADDRESS: "unix:x",
			},
			fileExists: (p) => p === planted,
			run: fake.run,
		});
		expect((await ks.status()).kind).toBe("file");
		await ks.saveWrappingKey(KEY, REF);
		expect(fake.calls).toHaveLength(0);

		const local = keystore({
			platform: "linux",
			env: { DBUS_SESSION_BUS_ADDRESS: "unix:x" },
			fileExists: (p) => p === "/usr/local/bin/secret-tool",
			run: fake.run,
		});
		expect((await local.status()).kind).toBe("keychain");
	});

	test("powershell is never run by bare name", async () => {
		expect(windowsPowerShellPath({})).toBeUndefined();
		expect(windowsPowerShellPath({ SystemRoot: "Windows" })).toBeUndefined();
		expect(
			windowsPowerShellPath({ SystemRoot: "\\\\evil\\share" }),
		).toBeUndefined();
		expect(
			windowsPowerShellPath({ SystemRoot: "C:\\x\\..\\y" }),
		).toBeUndefined();
		expect(windowsPowerShellPath({ SYSTEMROOT: "D:\\Windows" })).toBe(
			"D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
		);
		const fake = fakeRunner(() => ok());
		const ks = keystore({
			platform: "win32",
			env: {},
			fileExists: () => true,
			run: fake.run,
		});
		expect((await ks.status()).kind).toBe("file");
		await ks.saveWrappingKey(KEY, REF);
		expect(fake.calls).toHaveLength(0);
	});
});

describe.skipIf(process.platform === "win32")("spawnSecretRunner", () => {
	test("passes stdin, captures stdout, uses argv without a shell", async () => {
		const r = await spawnSecretRunner(
			{ file: "/bin/sh", args: ["-c", 'cat; printf "%s" "$1"', "sh", "$(id)"] },
			{ stdin: "secret-in", timeoutMs: 5000 },
		);
		expect(r.ok).toBe(true);
		// "$(id)" arrives as a literal argument, not expanded by a shell.
		expect(r.stdout).toBe("secret-in$(id)");
	});

	test("times out and kills", async () => {
		const r = await spawnSecretRunner(
			{ file: "/bin/sleep", args: ["5"] },
			{ timeoutMs: 100 },
		);
		expect(r.ok).toBe(false);
		expect(r.timedOut).toBe(true);
	});

	test("reports a missing binary without throwing", async () => {
		const r = await spawnSecretRunner(
			{ file: "/nonexistent/tool", args: [] },
			{ timeoutMs: 1000 },
		);
		expect(r.ok).toBe(false);
		expect(r.error).toBeDefined();
	});
});
