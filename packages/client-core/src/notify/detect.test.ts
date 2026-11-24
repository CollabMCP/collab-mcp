import { describe, expect, test } from "bun:test";
import {
	createCommandNotifier,
	createNoopNotifier,
	detectBackend,
	detectNotifier,
	execFileRunner,
	findInPath,
	hasWslInterop,
	isWsl,
} from "./detect.ts";
import type { CommandRunner, CommandSpec } from "./types.ts";

const WSL_PS = "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";
const WIN_PS = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";

function files(...paths: string[]) {
	const set = new Set(paths);
	return (p: string) => set.has(p);
}
const noFile = () => undefined;
const INTEROP = "/proc/sys/fs/binfmt_misc/WSLInterop";
const INTEROP_LATE = "/proc/sys/fs/binfmt_misc/WSLInterop-late";
/** readFile stub: path -> contents. */
function contents(map: Record<string, string>) {
	return (p: string) => map[p];
}
const ENABLED = "enabled\ninterpreter /init\nflags: PF\n";
const item = { id: "1", senderName: "Ada", kind: "task" as const };

describe("detectBackend", () => {
	test("macOS uses osascript", () => {
		expect(
			detectBackend({
				platform: "darwin",
				env: {},
				fileExists: files("/usr/bin/osascript"),
			}),
		).toEqual({ backend: "macos", file: "/usr/bin/osascript" });
		expect(
			detectBackend({ platform: "darwin", env: {}, fileExists: files() })
				.backend,
		).toBe("none");
	});

	test("Linux uses notify-send from PATH when a session exists", () => {
		const env = { PATH: "relative:/usr/local/bin:/usr/bin", DISPLAY: ":0" };
		expect(
			detectBackend({
				platform: "linux",
				env,
				readFile: () => "Linux version 6.1 (gcc)",
				fileExists: files("/usr/bin/notify-send", "relative/notify-send"),
			}),
		).toEqual({ backend: "linux", file: "/usr/bin/notify-send" });
	});

	test("Linux without a desktop session is none", () => {
		const choice = detectBackend({
			platform: "linux",
			env: { PATH: "/usr/bin" },
			readFile: noFile,
			fileExists: files("/usr/bin/notify-send"),
		});
		expect(choice.backend).toBe("none");
		expect(choice.reason).toBeDefined();
	});

	test("WSL is detected from env and prefers the Windows toast", () => {
		const choice = detectBackend({
			platform: "linux",
			env: {
				WSL_DISTRO_NAME: "Ubuntu",
				PATH: "/usr/bin",
				DISPLAY: ":0",
			},
			readFile: contents({ [INTEROP]: ENABLED }),
			fileExists: files(WSL_PS, "/mnt/c/", "/usr/bin/notify-send"),
		});
		expect(choice).toEqual({ backend: "wsl", file: WSL_PS, cwd: "/mnt/c/" });
	});

	test("WSL is detected from /proc/version", () => {
		const choice = detectBackend({
			platform: "linux",
			env: { PATH: "/usr/bin:/mnt/c/WINDOWS/System32/WindowsPowerShell/v1.0/" },
			readFile: contents({
				"/proc/version": "Linux version 6.6.87.2-microsoft-standard-WSL2",
				[INTEROP_LATE]: ENABLED,
			}),
			fileExists: files(
				"/mnt/c/WINDOWS/System32/WindowsPowerShell/v1.0/powershell.exe",
				"powershell.exe",
			),
		});
		expect(choice.backend).toBe("wsl");
		expect(choice.file).toBe(
			"/mnt/c/WINDOWS/System32/WindowsPowerShell/v1.0/powershell.exe",
		);
		expect(choice.cwd).toBeUndefined();
	});

	test("WSL_INTEROP alone or a disabled binfmt entry is not interop", () => {
		for (const readFile of [
			noFile,
			contents({ [INTEROP]: "disabled\ninterpreter /init\n" }),
		]) {
			const choice = detectBackend({
				platform: "linux",
				env: { WSL_INTEROP: "/run/WSL/1_interop", PATH: "/usr/bin" },
				readFile,
				fileExists: files(WSL_PS, "/mnt/c/"),
			});
			expect(choice.backend).toBe("none");
		}
	});

	test("WSL PATH lookup only uses absolute directories", () => {
		const choice = detectBackend({
			platform: "linux",
			env: { WSL_DISTRO_NAME: "Ubuntu", PATH: ".:bin::/opt/ps" },
			readFile: contents({ [INTEROP]: ENABLED }),
			fileExists: files("./powershell.exe", "bin/powershell.exe"),
		});
		expect(choice.backend).toBe("none");
		expect(
			detectBackend({
				platform: "linux",
				env: { WSL_DISTRO_NAME: "Ubuntu", PATH: ".:/opt/ps" },
				readFile: contents({ [INTEROP]: ENABLED }),
				fileExists: files("./powershell.exe", "/opt/ps/powershell.exe"),
			}).file,
		).toBe("/opt/ps/powershell.exe");
	});

	test("WSL without interop falls back to notify-send, then none", () => {
		const base = {
			platform: "linux",
			readFile: () => "microsoft-standard-WSL2",
		};
		expect(
			detectBackend({
				...base,
				env: { PATH: "/usr/bin", WAYLAND_DISPLAY: "wayland-0" },
				fileExists: files(WSL_PS, "/usr/bin/notify-send"),
			}).backend,
		).toBe("linux");
		expect(
			detectBackend({
				...base,
				env: { PATH: "/usr/bin" },
				fileExists: files(WSL_PS),
			}).backend,
		).toBe("none");
	});

	test("Windows uses only the absolute PowerShell path", () => {
		expect(
			detectBackend({
				platform: "win32",
				env: { SystemRoot: "C:\\Windows\\" },
				fileExists: files(WIN_PS),
			}),
		).toEqual({ backend: "windows", file: WIN_PS, cwd: "C:\\Windows\\" });
		expect(
			detectBackend({
				platform: "win32",
				env: {},
				fileExists: files("powershell.exe"),
			}),
		).toEqual({ backend: "none", reason: "powershell.exe not found" });
		// A relative SystemRoot is not trusted either.
		expect(
			detectBackend({
				platform: "win32",
				env: { SystemRoot: "Windows" },
				fileExists: () => true,
			}).backend,
		).toBe("none");
	});

	test("other platforms are none", () => {
		expect(
			detectBackend({ platform: "freebsd", env: {}, fileExists: files() })
				.backend,
		).toBe("none");
	});
});

test("isWsl", () => {
	expect(isWsl({ WSL_INTEROP: "/run/WSL/1_interop" }, noFile)).toBe(true);
	expect(isWsl({}, () => "Linux version 4.4.0-19041-Microsoft")).toBe(true);
	expect(isWsl({}, () => "Linux version 6.1.0-generic")).toBe(false);
	expect(isWsl({}, noFile)).toBe(false);
});

test("hasWslInterop needs an enabled binfmt entry", () => {
	expect(hasWslInterop(contents({ [INTEROP]: ENABLED }))).toBe(true);
	expect(hasWslInterop(contents({ [INTEROP_LATE]: ENABLED }))).toBe(true);
	expect(hasWslInterop(contents({ [INTEROP]: "disabled\n" }))).toBe(false);
	expect(hasWslInterop(contents({ [INTEROP]: "" }))).toBe(false);
	expect(hasWslInterop(noFile)).toBe(false);
});

test("findInPath skips relative and empty entries", () => {
	const exists = files("/b/x", "rel/x");
	expect(findInPath("x", "rel::/a:/b/", exists)).toBe("/b/x");
	expect(findInPath("x", "rel:", exists)).toBeUndefined();
	expect(findInPath("x", undefined, exists)).toBeUndefined();
});

describe("command notifier", () => {
	function recorder(result: Awaited<ReturnType<CommandRunner>>) {
		const calls: { spec: CommandSpec; timeoutMs: number }[] = [];
		const run: CommandRunner = async (spec, timeoutMs) => {
			calls.push({ spec, timeoutMs });
			return result;
		};
		return { calls, run };
	}

	test("detectNotifier wires backend, runner and timeout", async () => {
		const { calls, run } = recorder({ ok: true, timedOut: false });
		const n = detectNotifier({
			platform: "darwin",
			env: {},
			fileExists: files("/usr/bin/osascript"),
			run,
		});
		expect(n.backend).toBe("macos");
		expect(await n.available()).toBe(true);
		const r = await n.notify(item);
		expect(r).toEqual({ status: "sent", backend: "macos" });
		expect(calls[0]?.timeoutMs).toBe(5000);
		expect(calls[0]?.spec.file).toBe("/usr/bin/osascript");
		expect(calls[0]?.spec.args.slice(-2)).toEqual([
			"collab",
			"New task from Ada",
		]);
	});

	test("rejects invalid requests without running anything", async () => {
		const { calls, run } = recorder({ ok: true, timedOut: false });
		const n = createCommandNotifier(
			{ backend: "linux", file: "/usr/bin/notify-send" },
			run,
		);
		const bad = [
			{ ...item, id: "" },
			{ ...item, kind: "body" },
			{ title: "free text", body: "free text", id: "1" },
			null,
		] as unknown as (typeof item)[];
		for (const input of bad) {
			expect((await n.notify(input)).status).toBe("invalid");
		}
		expect(calls.length).toBe(0);
	});

	test("Windows sends the script on stdin", async () => {
		const { calls, run } = recorder({ ok: true, timedOut: false });
		const n = detectNotifier({
			platform: "win32",
			env: { SystemRoot: "C:\\Windows" },
			fileExists: files(WIN_PS),
			run,
		});
		expect((await n.notify(item)).status).toBe("sent");
		expect(calls[0]?.spec.args).toEqual([
			"-NoProfile",
			"-NoLogo",
			"-NonInteractive",
			"-Command",
			"-",
		]);
		expect(calls[0]?.spec.cwd).toBe("C:\\Windows\\");
		expect(calls[0]?.spec.stdin).toContain("$PSModuleAutoLoadingPreference");
	});

	test("maps failures and timeouts to results", async () => {
		const choice = { backend: "linux" as const, file: "/usr/bin/notify-send" };
		const failed = createCommandNotifier(
			choice,
			recorder({ ok: false, timedOut: false, detail: "boom" }).run,
		);
		expect(await failed.notify(item)).toEqual({
			status: "failed",
			backend: "linux",
			detail: "boom",
		});
		const slow = createCommandNotifier(
			choice,
			recorder({ ok: false, timedOut: true }).run,
			10,
		);
		expect((await slow.notify(item)).status).toBe("timeout");
		const throwing = createCommandNotifier(choice, async () => {
			throw new Error("bad runner");
		});
		const r = await throwing.notify(item);
		expect(r.status).toBe("failed");
	});

	test("no-op notifier is unavailable and never runs anything", async () => {
		const n = createNoopNotifier();
		expect(n.backend).toBe("none");
		expect(await n.available()).toBe(false);
		expect((await n.notify(item)).status).toBe("unavailable");
		const { calls, run } = recorder({ ok: true, timedOut: false });
		const d = detectNotifier({ platform: "aix", env: {}, run });
		expect((await d.notify(item)).status).toBe("unavailable");
		expect(calls.length).toBe(0);
	});
});

describe("execFileRunner", () => {
	test("reports a missing executable without throwing", async () => {
		const r = await execFileRunner(
			{ file: "/nonexistent/notify-tool", args: [] },
			1000,
		);
		expect(r.ok).toBe(false);
		expect(r.timedOut).toBe(false);
	});

	test("kills a process that exceeds the timeout", async () => {
		const r = await execFileRunner(
			{ file: process.execPath, args: ["-e", "setTimeout(() => {}, 10000)"] },
			200,
		);
		expect(r.ok).toBe(false);
		expect(r.timedOut).toBe(true);
	});

	test("writes stdin to the child", async () => {
		const ok = await execFileRunner(
			{
				file: process.execPath,
				args: [
					"-e",
					"let s='';process.stdin.on('data',d=>s+=d).on('end',()=>process.exit(s==='hello'?0:3))",
				],
				stdin: "hello",
			},
			5000,
		);
		expect(ok).toEqual({ ok: true, timedOut: false });
	});

	test("reports output overflow distinctly from a timeout", async () => {
		const r = await execFileRunner(
			{
				file: process.execPath,
				args: ["-e", "process.stdout.write('x'.repeat(1e6))"],
			},
			5000,
		);
		expect(r).toEqual({
			ok: false,
			timedOut: false,
			detail: "output too large",
		});
	});

	test("succeeds for a process that exits 0", async () => {
		const r = await execFileRunner(
			{ file: process.execPath, args: ["-e", "0"] },
			5000,
		);
		expect(r).toEqual({ ok: true, timedOut: false });
	});
});
