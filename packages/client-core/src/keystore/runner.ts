import { spawn } from "node:child_process";
import type { SecretRunner, SecretRunResult } from "./types.ts";

export const DEFAULT_KEYSTORE_TIMEOUT_MS = 5000;
/** Output cap: keychain tools print at most a short key or blob. */
const MAX_OUTPUT = 64 * 1024;

/**
 * Default runner: spawns with an argument array (no shell), writes `stdin`
 * and closes it, captures bounded stdout/stderr and kills on timeout.
 */
export const spawnSecretRunner: SecretRunner = (command, options) =>
	new Promise<SecretRunResult>((resolve) => {
		let stdout = "";
		let stderr = "";
		let timedOut = false;
		let settled = false;
		const finish = (result: SecretRunResult) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve(result);
		};
		let child: ReturnType<typeof spawn>;
		try {
			child = spawn(command.file, command.args, {
				shell: false,
				windowsHide: true,
				stdio: ["pipe", "pipe", "pipe"],
				env: command.env ? { ...process.env, ...command.env } : process.env,
			});
		} catch (error) {
			resolve({
				ok: false,
				code: null,
				stdout: "",
				stderr: "",
				timedOut: false,
				error: String(error),
			});
			return;
		}
		const timer = setTimeout(() => {
			timedOut = true;
			child.kill("SIGKILL");
			finish({ ok: false, code: null, stdout, stderr, timedOut });
		}, options.timeoutMs);
		child.stdout?.setEncoding("utf8");
		child.stderr?.setEncoding("utf8");
		child.stdout?.on("data", (chunk: string) => {
			if (stdout.length < MAX_OUTPUT) stdout += chunk;
		});
		child.stderr?.on("data", (chunk: string) => {
			if (stderr.length < MAX_OUTPUT) stderr += chunk;
		});
		child.on("error", (error) => {
			finish({
				ok: false,
				code: null,
				stdout,
				stderr,
				timedOut,
				error: String(error),
			});
		});
		child.on("close", (code) => {
			finish({ ok: code === 0 && !timedOut, code, stdout, stderr, timedOut });
		});
		// Ignore EPIPE when the child exits without reading stdin.
		child.stdin?.on("error", () => undefined);
		child.stdin?.end(options.stdin ?? "");
	});
