// The relay server as a subprocess (`bun packages/server/src/main.ts` in a
// checkout of the server repository, see `serverDir`): built-in control plane on 127.0.0.1 and a free port, random admin key and
// signing secret. Reached over HTTP only; this package never imports the
// server (AGPL).

import { closeSync, openSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { trackPid, untrackPid } from "./cleanup.ts";
import type { Redactor } from "./redact.ts";
import { freePort, randomSecret, waitUntil } from "./util.ts";

export interface RunningServer {
	url: string;
	logFile: string;
	/** Creates an account with a random password; returns the password. */
	createAccount(loginName: string): Promise<string>;
	stop(): Promise<void>;
}

export interface StartServerOptions {
	/** Root of a server repository checkout (holds packages/server). */
	serverDir: string;
	workDir: string;
	redactor: Redactor;
	/** Base environment (the harness passes one without Claude/collab vars). */
	baseEnv: Record<string, string>;
}

export async function startRelayServer(
	options: StartServerOptions,
): Promise<RunningServer> {
	const adminKey = randomSecret(30);
	const signingSecret = randomSecret(32);
	options.redactor.add(adminKey);
	options.redactor.add(signingSecret);
	const logFile = join(options.workDir, "server.log");
	let lastError: unknown;
	for (let attempt = 0; attempt < 5; attempt++) {
		const port = await freePort();
		const url = `http://127.0.0.1:${port}`;
		const logStart = logSize(logFile);
		const fd = openSync(logFile, "a", 0o600);
		const proc = Bun.spawn(["bun", "packages/server/src/main.ts"], {
			cwd: options.serverDir,
			env: {
				...options.baseEnv,
				COLLAB_HOST: "127.0.0.1",
				COLLAB_PORT: String(port),
				COLLAB_PUBLIC_URL: url,
				COLLAB_DB_PATH: join(options.workDir, "server.sqlite"),
				COLLAB_ADMIN_API_KEY: adminKey,
				COLLAB_SIGNING_KEY_SECRET: signingSecret,
				COLLAB_LOG_LEVEL: "info",
				COLLAB_SHUTDOWN_GRACE_SECONDS: "1",
			},
			stdin: "ignore",
			stdout: fd,
			stderr: fd,
		});
		closeSync(fd);
		// Killed on exit even when no cleanup step for it exists yet.
		trackPid(proc.pid);
		try {
			await waitUntil(
				async () => {
					if (proc.exitCode !== null) {
						throw new Error(`server exited with ${proc.exitCode}`);
					}
					try {
						const res = await fetch(`${url}/health`, {
							signal: AbortSignal.timeout(2000),
						});
						return res.ok;
					} catch {
						return false;
					}
				},
				30_000,
				"the server to answer /health",
			);
			// Another process on the port could have answered: ours must run.
			if (proc.exitCode !== null) {
				throw new Error(`server exited with ${proc.exitCode}`);
			}
		} catch (error) {
			proc.kill("SIGKILL");
			await proc.exited;
			untrackPid(proc.pid);
			const tail = logTail(logFile, logStart);
			lastError = `${String(error)}; server log: ${options.redactor.redact(tail)}`;
			// Only a port taken in the meantime is worth another attempt.
			if (!/in use|EADDRINUSE/i.test(tail)) break;
			continue;
		}
		const admin = (method: string, path: string, body?: unknown) =>
			fetch(`${url}/admin/v1${path}`, {
				method,
				headers: {
					authorization: `Bearer ${adminKey}`,
					"content-type": "application/json",
				},
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
			});
		return {
			url,
			logFile,
			async createAccount(loginName) {
				const password = randomSecret(18);
				options.redactor.add(password);
				const res = await admin("POST", "/accounts", { loginName, password });
				if (res.status !== 201) {
					throw new Error(`creating account ${loginName}: HTTP ${res.status}`);
				}
				return password;
			},
			async stop() {
				if (proc.exitCode !== null) {
					untrackPid(proc.pid);
					return;
				}
				proc.kill("SIGTERM");
				const timer = setTimeout(() => proc.kill("SIGKILL"), 5000);
				await proc.exited;
				clearTimeout(timer);
				untrackPid(proc.pid);
			},
		};
	}
	throw new Error(`the server did not start: ${String(lastError)}`);
}

function logSize(file: string): number {
	try {
		return statSync(file).size;
	} catch {
		return 0;
	}
}

/** The end of what this attempt wrote to the log. */
function logTail(file: string, from: number): string {
	try {
		return readFileSync(file).subarray(from).toString("utf8").slice(-1500);
	} catch {
		return "(no log)";
	}
}
