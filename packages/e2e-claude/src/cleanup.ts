// Teardown registry: every process and resource the harness starts is
// registered here and released in reverse order, also on Ctrl-C, SIGTERM or
// an uncaught error. Child pids are killed synchronously on exit as a last
// resort so nothing outlives the runner.

type Step = { what: string; run: () => Promise<void> | void };

const steps: Step[] = [];
const pids = new Set<number>();
let running: Promise<string[]> | undefined;

export function onCleanup(what: string, run: Step["run"]): void {
	steps.push({ what, run });
}

export function trackPid(pid: number): void {
	pids.add(pid);
}

export function untrackPid(pid: number): void {
	pids.delete(pid);
}

/** Runs all steps (newest first); returns the failures, never throws. */
export function cleanupAll(): Promise<string[]> {
	running ??= (async () => {
		const failures: string[] = [];
		while (steps.length > 0) {
			const step = steps.pop();
			if (!step) break;
			try {
				await step.run();
			} catch (error) {
				failures.push(`${step.what}: ${String(error)}`);
			}
		}
		killTracked();
		return failures;
	})();
	return running;
}

function killTracked(): void {
	for (const pid of pids) {
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			// already gone
		}
	}
	pids.clear();
}

let installed = false;

export function installSignalHandlers(): void {
	if (installed) return;
	installed = true;
	const onSignal = (signal: string, code: number) => {
		process.stderr.write(`\ne2e-claude: ${signal}, cleaning up\n`);
		void cleanupAll().finally(() => process.exit(code));
	};
	process.on("SIGINT", () => onSignal("SIGINT", 130));
	process.on("SIGTERM", () => onSignal("SIGTERM", 143));
	// Only the error's name: its message may quote subprocess output.
	const onCrash = (kind: string) => (error: unknown) => {
		const name = error instanceof Error ? error.name : typeof error;
		process.stderr.write(`\ne2e-claude: ${kind} (${name}), cleaning up\n`);
		void cleanupAll().finally(() => process.exit(1));
	};
	process.on("uncaughtException", onCrash("uncaught exception"));
	process.on("unhandledRejection", onCrash("unhandled rejection"));
	process.on("exit", killTracked);
}
