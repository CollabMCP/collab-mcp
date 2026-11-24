// Test support (not part of the public API): multi-process tests with an
// explicit start barrier instead of a wall-clock start time, and timeouts that
// scale with COLLAB_TEST_TIMEOUT_SCALE (default 1; a slow or loaded CI machine
// may set more).
//
// Protocol between the test and a worker: the worker writes `ready\n` on
// stdout once it is set up, then waits for a line on stdin; the test sends
// `go\n` to all workers once every one of them is ready. The worker's last
// stdout line is its JSON result.

import { type ChildProcess, spawn } from "node:child_process";

/** Multiplier for test timeouts and waiting deadlines (>= 1). */
export function timeoutScale(
	env: Readonly<Record<string, string | undefined>> = process.env,
): number {
	const n = Number(env.COLLAB_TEST_TIMEOUT_SCALE);
	return Number.isFinite(n) && n >= 1 ? n : 1;
}

/** `ms` scaled by COLLAB_TEST_TIMEOUT_SCALE. */
export const scaled = (ms: number): number => Math.ceil(ms * timeoutScale());

const READY = "ready";

/** Worker side: signal readiness, then wait until the test says go. */
export function startBarrier(): Promise<void> {
	process.stdout.write(`${READY}\n`);
	return new Promise((resolve, reject) => {
		const onData = () => {
			cleanup();
			resolve();
		};
		const onEnd = () => {
			cleanup();
			reject(new Error("stdin closed before go"));
		};
		const cleanup = () => {
			process.stdin.off("data", onData);
			process.stdin.off("end", onEnd);
			process.stdin.pause();
		};
		process.stdin.on("data", onData);
		process.stdin.on("end", onEnd);
	});
}

export interface WorkerSpec {
	/** Runtime (default: the one running the test). */
	runtime?: string;
	/** Worker entry point. */
	script: string;
	args: string[];
}

interface Running {
	child: ChildProcess;
	out: string;
	err: string;
	ready: Promise<void>;
	exited: Promise<number | null>;
}

const live = new Set<ChildProcess>();

/** Kills every worker still running (call from afterEach). */
export function killWorkers(): void {
	for (const child of live) child.kill("SIGKILL");
	live.clear();
}

function start(spec: WorkerSpec, barrier: boolean): Running {
	const child = spawn(
		spec.runtime ?? process.execPath,
		[spec.script, ...spec.args],
		{
			stdio: ["pipe", "pipe", "pipe"],
			env: process.env,
		},
	);
	live.add(child);
	const r = { child, out: "", err: "" } as Running;
	child.stdout?.setEncoding("utf8");
	child.stderr?.setEncoding("utf8");
	child.stderr?.on("data", (d: string) => {
		r.err += d;
	});
	r.exited = new Promise((resolve, reject) => {
		child.on("error", reject);
		child.on("close", (code) => {
			live.delete(child);
			resolve(code);
		});
	});
	r.ready = new Promise((resolve, reject) => {
		if (!barrier) resolve();
		child.stdout?.on("data", (d: string) => {
			r.out += d;
			if (r.out.startsWith(`${READY}\n`)) resolve();
		});
		r.exited.then(
			(code) =>
				reject(new Error(`worker exited (${code}) before ready: ${r.err}`)),
			reject,
		);
	});
	// The exit path above may reject `ready` after it already resolved, or
	// when nobody waits for it any more.
	r.ready.catch(() => {});
	if (!barrier) child.stdin?.end();
	return r;
}

/**
 * Runs workers to completion and returns each one's JSON result. With
 * `barrier`, every worker must call `startBarrier()` once; none of them goes
 * past it before all are ready. A failing worker kills the others.
 */
export async function runWorkers<T = unknown>(
	specs: readonly WorkerSpec[],
	options: { barrier?: boolean } = {},
): Promise<T[]> {
	const barrier = options.barrier ?? false;
	const running = specs.map((s) => start(s, barrier));
	try {
		if (barrier) {
			await Promise.all(running.map((r) => r.ready));
			for (const r of running) r.child.stdin?.end("go\n");
		}
		return await Promise.all(
			running.map(async (r) => {
				const code = await r.exited;
				if (code !== 0) throw new Error(`worker failed (${code}): ${r.err}`);
				const lines = r.out.trim().split("\n");
				return JSON.parse(lines.at(-1) ?? "") as T;
			}),
		);
	} catch (error) {
		for (const r of running) r.child.kill("SIGKILL");
		throw error;
	}
}
