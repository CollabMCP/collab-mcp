import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import {
	buildLinuxCommand,
	buildMacCommand,
	buildWindowsToastCommand,
	OSASCRIPT_PATH,
} from "./commands.ts";
import {
	type ComposedNotification,
	checkNotifyInput,
	composeNotification,
} from "./compose.ts";
import { sanitizeText } from "./sanitize.ts";
import type {
	CommandRunner,
	CommandSpec,
	Notifier,
	NotifierBackend,
	NotifyInput,
	NotifyResult,
	RunResult,
} from "./types.ts";

export const DEFAULT_NOTIFY_TIMEOUT_MS = 5000;

/** Everything detection reads from the outside world; injectable for tests. */
export interface NotifyEnvironment {
	platform?: string;
	env?: Record<string, string | undefined>;
	/** Returns file contents, or undefined if unreadable. */
	readFile?: (path: string) => string | undefined;
	fileExists?: (path: string) => boolean;
	run?: CommandRunner;
	timeoutMs?: number;
}

export interface BackendChoice {
	backend: NotifierBackend;
	/** Executable to run (absolute path when known). */
	file?: string;
	/** Working directory for the child (WSL: a Windows drive, to avoid UNC cwd issues). */
	cwd?: string;
	/** Why nothing usable was found (backend "none"). */
	reason?: string;
}

const WSL_POWERSHELL = "Windows/System32/WindowsPowerShell/v1.0/powershell.exe";
const WSL_INTEROP_FILES = [
	"/proc/sys/fs/binfmt_misc/WSLInterop",
	"/proc/sys/fs/binfmt_misc/WSLInterop-late",
];

function defaultReadFile(path: string): string | undefined {
	try {
		return readFileSync(path, "utf8");
	} catch {
		return undefined;
	}
}

function defaultFileExists(path: string): boolean {
	try {
		return existsSync(path);
	} catch {
		return false;
	}
}

/** Look up `name` in a POSIX PATH, using absolute directories only. */
export function findInPath(
	name: string,
	pathValue: string | undefined,
	fileExists: (path: string) => boolean,
): string | undefined {
	if (!pathValue) return undefined;
	for (const dir of pathValue.split(":")) {
		// Relative and empty PATH entries depend on the cwd; skip them.
		if (!dir.startsWith("/")) continue;
		const candidate = dir.endsWith("/") ? `${dir}${name}` : `${dir}/${name}`;
		if (fileExists(candidate)) return candidate;
	}
	return undefined;
}

export function isWsl(
	env: Record<string, string | undefined>,
	readFile: (path: string) => string | undefined,
): boolean {
	if (env.WSL_DISTRO_NAME || env.WSL_INTEROP) return true;
	const version = readFile("/proc/version") ?? "";
	return /microsoft|wsl/i.test(version);
}

function chooseLinux(
	env: Record<string, string | undefined>,
	fileExists: (path: string) => boolean,
): BackendChoice | undefined {
	const hasSession = Boolean(
		env.DBUS_SESSION_BUS_ADDRESS || env.WAYLAND_DISPLAY || env.DISPLAY,
	);
	if (!hasSession) return undefined;
	const file = findInPath("notify-send", env.PATH, fileExists);
	return file ? { backend: "linux", file } : undefined;
}

/**
 * Windows interop is usable only if its binfmt_misc entry exists and is enabled.
 * WSL_INTEROP alone is not enough: it stays set when interop is disabled.
 */
export function hasWslInterop(
	readFile: (path: string) => string | undefined,
): boolean {
	return WSL_INTEROP_FILES.some(
		(f) => readFile(f)?.split("\n", 1)[0]?.trim() === "enabled",
	);
}

function chooseWsl(
	env: Record<string, string | undefined>,
	readFile: (path: string) => string | undefined,
	fileExists: (path: string) => boolean,
): BackendChoice | undefined {
	if (!hasWslInterop(readFile)) return undefined;
	const fixed = `/mnt/c/${WSL_POWERSHELL}`;
	const file = fileExists(fixed)
		? fixed
		: findInPath("powershell.exe", env.PATH, fileExists);
	if (!file) return undefined;
	// Starting a Windows process from a Linux cwd makes it run in a \\wsl$ UNC
	// directory; a Windows drive is the safe choice when mounted.
	const choice: BackendChoice = { backend: "wsl", file };
	if (fileExists("/mnt/c/")) choice.cwd = "/mnt/c/";
	return choice;
}

function chooseWindows(
	env: Record<string, string | undefined>,
	fileExists: (path: string) => boolean,
): BackendChoice {
	const root = (
		env.SystemRoot ??
		env.SYSTEMROOT ??
		env.windir ??
		"C:\\Windows"
	).replace(/\\+$/, "");
	const fixed = `${root}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
	// Only the absolute path: a bare name would be looked up in the cwd (possibly
	// an untrusted repository) before PATH.
	if (!/^[A-Za-z]:\\/.test(fixed) || !fileExists(fixed)) {
		return { backend: "none", reason: "powershell.exe not found" };
	}
	// The system root as cwd avoids cwd-relative DLL and module lookups.
	return { backend: "windows", file: fixed, cwd: `${root}\\` };
}

/** Pick the notification mechanism for this machine. Pure given its inputs. */
export function detectBackend(
	environment: NotifyEnvironment = {},
): BackendChoice {
	const platform = environment.platform ?? process.platform;
	const env = environment.env ?? process.env;
	const readFile = environment.readFile ?? defaultReadFile;
	const fileExists = environment.fileExists ?? defaultFileExists;

	switch (platform) {
		case "darwin":
			return fileExists(OSASCRIPT_PATH)
				? { backend: "macos", file: OSASCRIPT_PATH }
				: { backend: "none", reason: "osascript not found" };
		case "win32":
			return chooseWindows(env, fileExists);
		case "linux": {
			if (isWsl(env, readFile)) {
				// notify-send under WSLg does not reach the Windows desktop reliably;
				// use it only if Windows interop is unavailable.
				const wsl = chooseWsl(env, readFile, fileExists);
				if (wsl) return wsl;
			}
			return (
				chooseLinux(env, fileExists) ?? {
					backend: "none",
					reason: "notify-send or desktop session not found",
				}
			);
		}
		default:
			return { backend: "none", reason: `unsupported platform ${platform}` };
	}
}

/** Default runner: execFile (no shell), hard timeout, stdin closed, never throws. */
export const execFileRunner: CommandRunner = (spec, timeoutMs) =>
	new Promise<RunResult>((resolve) => {
		try {
			const options = {
				timeout: timeoutMs,
				killSignal: "SIGKILL" as const,
				windowsHide: true,
				shell: false,
				maxBuffer: 64 * 1024,
				env: { ...process.env, ...(spec.env ?? {}) },
				...(spec.cwd !== undefined ? { cwd: spec.cwd } : {}),
			};
			const child = execFile(
				spec.file,
				spec.args,
				options,
				(error, _stdout, stderr) => {
					if (!error) {
						resolve({ ok: true, timedOut: false });
						return;
					}
					const code = (error as NodeJS.ErrnoException).code;
					// Node also sets `killed` when it kills the child for maxBuffer.
					if (code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
						resolve({ ok: false, timedOut: false, detail: "output too large" });
						return;
					}
					const timedOut = error.killed === true || code === "ETIMEDOUT";
					let message = String(stderr || error.message || "error");
					// PowerShell serializes streams as CLIXML when redirected: unreadable.
					if (message.startsWith("#< CLIXML")) {
						message = `exit code ${String(code ?? "unknown")}`;
					}
					resolve({ ok: false, timedOut, detail: sanitizeText(message, 200) });
				},
			);
			// A child that exits without reading stdin must not crash the process.
			child.stdin?.on("error", () => {});
			child.stdin?.end(spec.stdin ?? "");
		} catch (error) {
			resolve({
				ok: false,
				timedOut: false,
				detail: sanitizeText(String(error), 200),
			});
		}
	});

function buildCommand(
	choice: BackendChoice,
	n: ComposedNotification,
): CommandSpec {
	const file = choice.file ?? "";
	switch (choice.backend) {
		case "macos":
			return buildMacCommand(n, file);
		case "linux":
			return buildLinuxCommand(n, file);
		default:
			return buildWindowsToastCommand(n, file, choice.cwd);
	}
}

export function createCommandNotifier(
	choice: BackendChoice,
	run: CommandRunner = execFileRunner,
	timeoutMs: number = DEFAULT_NOTIFY_TIMEOUT_MS,
): Notifier {
	const backend = choice.backend;
	const usable = backend !== "none" && Boolean(choice.file);
	return {
		backend,
		available: async () => usable,
		notify: async (input: NotifyInput): Promise<NotifyResult> => {
			if (!usable) {
				return {
					status: "unavailable",
					backend,
					detail: choice.reason ?? "no notifier",
				};
			}
			const invalid = checkNotifyInput(input);
			if (invalid !== undefined) {
				return { status: "invalid", backend, detail: invalid };
			}
			try {
				const composed = composeNotification(input);
				if (composed === undefined) {
					return { status: "invalid", backend, detail: "bad request" };
				}
				const result = await run(buildCommand(choice, composed), timeoutMs);
				if (result.ok) return { status: "sent", backend };
				const out: NotifyResult = {
					status: result.timedOut ? "timeout" : "failed",
					backend,
				};
				if (result.detail) out.detail = result.detail;
				return out;
			} catch (error) {
				return {
					status: "failed",
					backend,
					detail: sanitizeText(String(error), 200),
				};
			}
		},
	};
}

/** A notifier that never shows anything and reports itself unavailable. */
export function createNoopNotifier(
	reason = "notifications disabled",
): Notifier {
	return createCommandNotifier({ backend: "none", reason });
}

/** Detect the platform mechanism and return a notifier for it (no-op if none). */
export function detectNotifier(environment: NotifyEnvironment = {}): Notifier {
	return createCommandNotifier(
		detectBackend(environment),
		environment.run ?? execFileRunner,
		environment.timeoutMs ?? DEFAULT_NOTIFY_TIMEOUT_MS,
	);
}
