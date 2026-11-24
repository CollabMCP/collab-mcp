#!/usr/bin/env node
// Entry point of the `collab-claude` binary (Claude Code plugin):
//   collab-claude mcp                               the MCP server on stdio
//   collab-claude hook <event> --adapter claude-code  hooks
//   collab-claude statusline | <collab command>     status line, CLI commands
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
// Codex installs Claude Code plugins too (it reads .claude-plugin
// marketplaces and sets CLAUDE_PLUGIN_ROOT for their hooks), but it also sets
// its own PLUGIN_ROOT, which Claude Code never does. This binary only speaks
// Claude Code: under Codex it does nothing (collab-codex is the connector).
// Claude Code always sets CLAUDE_CODE_SESSION_ID for MCP servers and hooks,
// so a stray PLUGIN_ROOT in a Claude Code session changes nothing.
const underCodex =
	(process.env.PLUGIN_ROOT ?? "") !== "" &&
	(process.env.CLAUDE_CODE_SESSION_ID ?? "") === "";

if (underCodex && (mcpMode || argv.includes("hook") || argv[0] === "watch")) {
	if (mcpMode) {
		process.stderr.write(
			"collab-claude: this is the Claude Code plugin; for Codex install collab with collab-codex install\n",
		);
	}
	process.exitCode = mcpMode ? 1 : 0;
} else if (mcpMode) {
	// Node 22 prints an ExperimentalWarning when node:sqlite loads: noise on
	// stderr only, but Claude Code shows MCP stderr in its logs.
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
		const { startMcpServer } = await import("./mcp/server.ts");
		await startMcpServer();
	} catch (error) {
		// stdout belongs to the protocol: report on stderr, by name only.
		process.stderr.write(
			`collab-claude mcp: failed to start (${error instanceof Error ? error.name : "error"})\n`,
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
