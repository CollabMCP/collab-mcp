#!/usr/bin/env node
// Entry point of the `collab-opencode` binary (OpenCode connector):
//   collab-opencode mcp                     the MCP server on stdio
//   collab-opencode hook <event> --adapter opencode, collab-opencode watch
//                                           run by the OpenCode plugin
//   collab-opencode install [--no-dialogs]     add the plugin to OpenCode
//   collab-opencode <collab command>        the collab CLI commands
// Runs under Node (type stripping), Bun, and as a `bun build --compile` binary.
//
// Only the hook guard is imported statically, so a hook run is guarded
// before any other module loads. A run is a hook run when argv contains
// `hook` (argv only; the environment never makes a process a hook run);
// `mcp` never is.

import {
	installHookGuard,
	isHookProcess,
	logUncaughtHookError,
} from "@collab-mcp/cli/hook-guard";

const argv = process.argv.slice(2);
const mcpMode = argv[0] === "mcp";

if (mcpMode) {
	// Node 22 prints an ExperimentalWarning when node:sqlite loads: noise on
	// stderr only, but the harness shows MCP stderr in its logs.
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
	try {
		const { startOpencodeMcpServer } = await import("./server.ts");
		await startOpencodeMcpServer();
	} catch (error) {
		// stdout belongs to the protocol: report on stderr, by name only.
		process.stderr.write(
			`collab-opencode mcp: failed to start (${error instanceof Error ? error.name : "error"})\n`,
		);
		process.exit(1);
	}
} else {
	const hookMode = isHookProcess(argv);
	if (hookMode) installHookGuard();

	let code: number;
	try {
		const { createConnectorCli } = await import("./cli.ts");
		const { runCli } = await import("@collab-mcp/cli");
		const { registry, hooks } = createConnectorCli();
		code = await runCli(argv, { registry, hooks });
	} catch (error) {
		// runCli never throws; this is a module that failed to load.
		if (!hookMode) throw error;
		await logUncaughtHookError(error);
		code = 0;
	}
	process.exitCode = code;
	// Let stdout drain, then make sure nothing left (a stalled stdin, a pending
	// timer) keeps a short-lived process alive.
	process.stdout.write("", () => {
		setTimeout(() => process.exit(code), 100).unref();
	});
}
