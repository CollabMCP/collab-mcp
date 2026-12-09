import { closeSync, openSync } from "node:fs";
import { isatty, ReadStream } from "node:tty";
import { CommandLineError, parseCommandLine } from "./args.ts";
import { openBrowser } from "./browser.ts";
import type { CliContext, CliIo, Command, InputStream } from "./command.ts";
import { connectCommand } from "./commands/connect.ts";
import { contactsCommand } from "./commands/contacts.ts";
import { focusCommand } from "./commands/focus.ts";
import { createHookCommand } from "./commands/hook.ts";
import { inboxCommand } from "./commands/inbox.ts";
import { listenCommand } from "./commands/listen.ts";
import { loginCommand, logoutCommand } from "./commands/login.ts";
import { pauseCommand, resumeCommand } from "./commands/pause.ts";
import { policyCommand } from "./commands/policy.ts";
import { receiptsCommand } from "./commands/receipts.ts";
import { sendCommand, signalCommand } from "./commands/send.ts";
import { statusCommand } from "./commands/status.ts";
import { tasksCommand } from "./commands/tasks.ts";
import { versionCommand } from "./commands/version.ts";
import { CliError, EXIT } from "./errors.ts";
import { helpJson, renderHelp } from "./help.ts";
import { isHookProcess } from "./hook/guard.ts";
import { appendHookLog, describeError } from "./hook/log.ts";
import { createHookRegistry, type HookRegistry } from "./hook/registry.ts";
import { createOutput, toJson } from "./output.ts";
import {
	agentEnvironmentVar,
	type CliPrompter,
	createTerminalPrompter,
} from "./prompt/terminal.ts";
import { type CommandRegistry, createRegistry } from "./registry.ts";

/** The built-in commands, in the order help lists them. */
export function builtinCommands(): Command[] {
	return [
		statusCommand,
		loginCommand,
		logoutCommand,
		connectCommand,
		contactsCommand,
		sendCommand,
		signalCommand,
		inboxCommand,
		tasksCommand,
		listenCommand,
		policyCommand,
		pauseCommand,
		resumeCommand,
		focusCommand,
		receiptsCommand,
		createHookCommand(),
		versionCommand,
	];
}

/** A registry with every built-in command; callers may add or replace commands. */
export function createDefaultRegistry(): CommandRegistry {
	return createRegistry(builtinCommands());
}

/**
 * True when argv contains the `hook` token before any `--` (see
 * `isHookProcess`; argv only, never the environment). Such a run is a
 * harness hook from the very start: every failure, including global flag
 * parsing before the `hook` token or an unknown command, prints nothing and
 * exits 0 (logged only).
 */
export function isHookInvocation(argv: readonly string[]): boolean {
	return isHookProcess(argv);
}

/** `--json` before any `--` (the parser decides properly; this is the fallback). */
function jsonRequested(argv: readonly string[]): boolean {
	const end = argv.indexOf("--");
	return (end < 0 ? argv : argv.slice(0, end)).includes("--json");
}

/** Logs a failure of a hook-mode run without a `hook` command in its path. */
function logHookFailure(
	ctx: CliContext,
	error: unknown,
	names: readonly string[],
): void {
	const { code, detail } = describeError(error);
	appendHookLog(
		{
			event: names.filter((n) => n !== "hook").join(" ") || "hook",
			code,
			detail,
		},
		{ env: ctx.env, platform: ctx.platform },
	);
}

export interface RunCliOptions {
	registry?: CommandRegistry;
	hooks?: HookRegistry;
	io?: Partial<CliIo>;
	env?: Readonly<Record<string, string | undefined>>;
	platform?: string;
	/**
	 * Prompter instead of the terminal one (embedders and tests). Settable in
	 * code only, never from the environment. This is no boundary against an
	 * agent that can run commands as the user (see the README, "Security
	 * boundary"): such an agent must not be allowed to run the CLI at all.
	 */
	prompter?: CliPrompter;
	/** Interrupts the running command like Ctrl-C (embedders and tests). */
	signal?: AbortSignal;
	/** Opens a URL instead of the system browser (embedders and tests). */
	openUrl?: (url: string) => Promise<boolean> | boolean;
}

/**
 * Runs one CLI invocation and returns its exit code (0 ok, 1 error, 2 usage).
 * Never throws. Embedders (a connector's own binary) pass their registry and
 * hook registry with extra commands and adapters. In hook mode (see
 * `isHookInvocation`) the result is always 0.
 */
export async function runCli(
	argv: readonly string[],
	options: RunCliOptions = {},
): Promise<number> {
	const code = await runCommandLine(argv, options);
	const env = options.env ?? process.env;
	if (code !== EXIT.ok && isHookInvocation(argv)) {
		appendHookLog(
			{ event: "hook", code: `exit_${code}` },
			{ env, platform: options.platform ?? process.platform },
		);
		return EXIT.ok;
	}
	return code;
}

/**
 * An AbortSignal that fires on SIGINT / SIGTERM (or the embedder's signal).
 * Process listeners are installed on first use and removed by `dispose`, so
 * commands that never read the signal keep the default Ctrl-C behaviour. A
 * second interrupt after the first exits at once (code 130).
 */
function interruptSignal(external: AbortSignal | undefined) {
	const controller = new AbortController();
	let installed = false;
	const onSignal = () => {
		if (controller.signal.aborted) process.exit(130);
		controller.abort(new CliError("interrupted", "interrupted"));
	};
	const onExternal = () =>
		controller.abort(new CliError("interrupted", "interrupted"));
	return {
		/** Ctrl-C seen as a byte (raw terminal mode): the same as SIGINT. */
		trigger() {
			if (external) onExternal();
			else onSignal();
		},
		get signal(): AbortSignal {
			if (!installed) {
				installed = true;
				if (external) {
					if (external.aborted) onExternal();
					else external.addEventListener("abort", onExternal, { once: true });
				} else {
					process.on("SIGINT", onSignal);
					process.on("SIGTERM", onSignal);
				}
			}
			return controller.signal;
		},
		dispose() {
			if (!installed) return;
			external?.removeEventListener("abort", onExternal);
			process.off("SIGINT", onSignal);
			process.off("SIGTERM", onSignal);
		},
	};
}

async function runCommandLine(
	argv: readonly string[],
	options: RunCliOptions,
): Promise<number> {
	const interrupt = interruptSignal(options.signal);
	try {
		return await runParsed(argv, options, interrupt);
	} finally {
		interrupt.dispose();
	}
}

async function runParsed(
	argv: readonly string[],
	options: RunCliOptions,
	interrupt: ReturnType<typeof interruptSignal>,
): Promise<number> {
	const io: CliIo = {
		stdin: options.io?.stdin ?? process.stdin,
		stdout: options.io?.stdout ?? process.stdout,
		stderr: options.io?.stderr ?? process.stderr,
	};
	const env = options.env ?? process.env;
	const platform = options.platform ?? process.platform;
	const registry = options.registry ?? createDefaultRegistry();
	const hooks = options.hooks ?? createHookRegistry();
	const json = jsonRequested(argv);
	const hookMode = isHookInvocation(argv);
	let prompter: CliPrompter | undefined = options.prompter;
	// The prompter this run created (released when the run ends).
	let terminalPrompter: CliPrompter | undefined;
	const openUrl = async (url: string) => {
		try {
			return options.openUrl
				? await options.openUrl(url)
				: await openBrowser(url, { platform, env });
		} catch {
			return false;
		}
	};

	const makeContext = (asJson: boolean): CliContext => ({
		io,
		env,
		platform,
		json: asJson,
		out: createOutput(io.stdout, io.stderr, asJson),
		registry,
		hooks,
		prompter() {
			if (!prompter) {
				const agent = agentEnvironmentVar(env);
				prompter = createTerminalPrompter({
					input: io.stdin,
					output: io.stderr,
					...(agent !== undefined ? { agentEnvironment: agent } : {}),
					signal: () => interrupt.signal,
					onInterrupt: () => interrupt.trigger(),
					// Only the real stdin is replaced by the real terminal.
					...(io.stdin === process.stdin
						? { reopenInput: () => reopenTerminal(platform) }
						: {}),
				});
				terminalPrompter = prompter;
			}
			return prompter;
		},
		get signal() {
			return interrupt.signal;
		},
		openUrl,
	});

	let ctx = makeContext(json);
	let path: readonly Command[] = [];
	try {
		const parsed = parseCommandLine(argv, registry.list());
		path = parsed.path;
		ctx = makeContext(parsed.global.json);
		const command = parsed.command;
		if (parsed.global.help) {
			ctx.out.raw(
				ctx.json
					? toJson(helpJson(parsed.path, registry.list()))
					: renderHelp(parsed.path, registry.list()),
			);
			return EXIT.ok;
		}
		if (hookMode && !command?.run) {
			// A hook run without a runnable command:
			// no help on stderr, nothing printed.
			throw new CliError("missing_command", "no runnable command");
		}
		if (!command) {
			if (parsed.global.version) {
				return (
					(await versionCommand.run?.(ctx, { flags: {}, args: [] })) ?? EXIT.ok
				);
			}
			if (ctx.json) {
				ctx.out.error("usage", "missing command");
			} else {
				ctx.io.stderr.write(renderHelp([], registry.list()));
			}
			return EXIT.usage;
		}
		if (!command.run) {
			if (ctx.json) {
				const where = parsed.path.map((c) => c.name).join(" ");
				ctx.out.error("usage", `missing subcommand for "${where}"`);
			} else {
				ctx.io.stderr.write(renderHelp(parsed.path, registry.list()));
			}
			return EXIT.usage;
		}
		const code = await command.run(ctx, {
			flags: parsed.flags,
			args: parsed.args,
		});
		return code ?? EXIT.ok;
	} catch (error) {
		if (error instanceof CommandLineError && path.length === 0)
			path = error.path;
		const silent = path.find((c) => c.silentFailures);
		if (silent || hookMode) {
			try {
				const names = path.map((c) => c.name);
				if (silent?.onSilentFailure) {
					silent.onSilentFailure(ctx, error, names);
				} else {
					logHookFailure(ctx, error, names);
				}
			} catch {
				// Never let reporting break the silent contract.
			}
			return EXIT.ok;
		}
		if (error instanceof CliError) {
			ctx.out.error(error.code, error.message, error.details);
			if (error.exitCode === EXIT.usage && !ctx.json) {
				const where = ["collab", ...path.map((c) => c.name)].join(" ");
				ctx.io.stderr.write(`Run "${where} --help" for usage.\n`);
			}
			return error.exitCode;
		}
		const message = error instanceof Error ? error.message : String(error);
		ctx.out.error("internal_error", `unexpected error: ${message}`);
		return EXIT.error;
	} finally {
		terminalPrompter?.dispose?.();
	}
}

/**
 * The user's terminal opened again for prompts after stdin ended (Ctrl-D
 * ending typed text): /dev/tty on POSIX, CONIN$ on Windows. Undefined when
 * there is none.
 */
function reopenTerminal(platform: string): InputStream | undefined {
	let fd: number | undefined;
	try {
		fd = openSync(platform === "win32" ? "CONIN$" : "/dev/tty", "r");
		if (!isatty(fd)) {
			closeSync(fd);
			return undefined;
		}
		return new ReadStream(fd) as InputStream;
	} catch {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				// Best effort.
			}
		}
		return undefined;
	}
}
