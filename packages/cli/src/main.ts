#!/usr/bin/env node
// Entry point of the `collab` binary. Runs under Node (type stripping), Bun,
// and as a `bun build --compile` single binary.
//
// Only the hook guard (Node builtins only) is imported statically, so it is
// in place before any other module of the CLI loads.

import {
	installHookGuard,
	isHookProcess,
	logUncaughtHookError,
} from "./hook/guard.ts";

const argv = process.argv.slice(2);
// Same rule as isHookInvocation in cli.ts.
const hookMode = isHookProcess(argv);

// Node 22 prints an ExperimentalWarning on stderr when node:sqlite loads.
// It is noise for users and harnesses, so only that warning is dropped.
const emitWarning = process.emitWarning.bind(process);
process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
	const text = typeof warning === "string" ? warning : warning.message;
	const type =
		typeof rest[0] === "string"
			? rest[0]
			: (rest[0] as { type?: unknown } | undefined)?.type;
	const name = typeof warning === "string" ? type : warning.name;
	if (name === "ExperimentalWarning" && /SQLite/i.test(text)) return;
	(emitWarning as (...args: unknown[]) => void)(warning, ...rest);
}) as typeof process.emitWarning;

if (hookMode) installHookGuard();

let code: number;
try {
	const { runCli } = await import("./cli.ts");
	code = await runCli(argv);
} catch (error) {
	// runCli never throws; this is a module that failed to load.
	if (!hookMode) throw error;
	await logUncaughtHookError(error);
	code = 0;
}
process.exitCode = code;
// Let stdout drain, then make sure nothing left (a stalled stdin, a pending
// timer) keeps the process alive. The timer is unref'd: it only fires when
// something else still holds the event loop open.
process.stdout.write("", () => {
	setTimeout(() => process.exit(code), 100).unref();
});
