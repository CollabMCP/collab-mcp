// Process-level guard for hook runs. Imports only Node builtins statically,
// so it can be installed before any other module of the CLI loads.

/**
 * True when this process is a harness hook run: the command is `hook`, i.e.
 * the first token that is not a flag is exactly `hook`. Only flags may come
 * before it (global flags take no values; an unknown flag there still
 * counts, so `collab --bogus hook stop` stays silent). The word anywhere
 * else (message text such as `collab send bob hello hook`, a flag value, a
 * subcommand argument or anything after `--`) never counts. Decided by argv
 * only: the environment (COLLAB_HOOK_ADAPTER included) never makes a
 * process a hook run, so a long-running server or an ordinary command that
 * inherits it still fails visibly. A hook run never fails towards the
 * harness: errors print nothing and exit 0.
 */
export function isHookProcess(argv: readonly string[]): boolean {
	for (const token of argv) {
		if (token === "--") return false;
		if (token.startsWith("-")) continue;
		return token === "hook";
	}
	return false;
}

/** Logs an error by name and code (never its message); never throws. */
export async function logUncaughtHookError(error: unknown): Promise<void> {
	try {
		const { appendHookLog, describeError } = await import("./log.ts");
		const { code, detail } = describeError(error);
		appendHookLog({ event: "hook", code: `uncaught_${code}`, detail });
	} catch {
		// Logging is best effort.
	}
}

/**
 * A hook must never fail towards the harness, not even from a stray timer
 * or a rejected promise: such errors are logged and the process exits 0
 * without output.
 */
export function installHookGuard(): void {
	const fail = (error: unknown) => {
		void logUncaughtHookError(error).finally(() => process.exit(0));
	};
	process.on("uncaughtException", fail);
	process.on("unhandledRejection", fail);
}
