import type { Readable } from "node:stream";
import type { HookRegistry } from "./hook/registry.ts";
import type { Output } from "./output.ts";
import type { CliPrompter } from "./prompt/terminal.ts";
import type { CommandRegistry } from "./registry.ts";

export interface FlagSpec {
	/** Long name without dashes (`json` for `--json`). */
	name: string;
	/** Optional one-letter alias without the dash (`h` for `-h`). */
	short?: string;
	/**
	 * Boolean flags take no value. String and int flags take `--name value` or
	 * `--name=value`; a separate value never starts with "-" (use
	 * `--name=-x` for that). Int values are decimal integers.
	 */
	type: "boolean" | "string" | "int";
	description: string;
	/** Shown in help for string and int flags (`--format <name>`). */
	valueName?: string;
	/**
	 * Repeatable (`--file a --file b`): the value is an array in order of
	 * appearance. Without it, giving the flag twice is a usage error
	 * (boolean flags may repeat).
	 */
	multiple?: boolean;
	/** Allowed values of a string flag. */
	choices?: readonly string[];
	/** Inclusive bounds of an int flag. */
	min?: number;
	max?: number;
}

export interface ArgSpec {
	name: string;
	description: string;
	required?: boolean;
	/**
	 * Only on the last argument: it takes every remaining positional token
	 * (`collab send bob hello world`). Required means at least one.
	 */
	variadic?: boolean;
}

export type FlagValue =
	| string
	| number
	| boolean
	| readonly string[]
	| readonly number[];

export type FlagValues = Readonly<Record<string, FlagValue>>;

export interface ParsedInput {
	/** Flags of the command (global flags are on the context, not here). */
	flags: FlagValues;
	/** Positional arguments after the command path. */
	args: readonly string[];
}

/** Minimal sink for text output. */
export interface Writer {
	write(chunk: string): unknown;
}

/** A readable stream as far as the CLI needs it (process.stdin or a test stream). */
export type InputStream = Readable & {
	isTTY?: boolean;
	setRawMode?: (mode: boolean) => unknown;
};

export interface CliIo {
	stdin: InputStream;
	stdout: Writer & { isTTY?: boolean; columns?: number };
	stderr: Writer & { isTTY?: boolean; columns?: number };
}

export interface CliContext {
	readonly io: CliIo;
	readonly env: Readonly<Record<string, string | undefined>>;
	readonly platform: string;
	/** True with --json: commands print one JSON document to stdout. */
	readonly json: boolean;
	readonly out: Output;
	readonly registry: CommandRegistry;
	readonly hooks: HookRegistry;
	/**
	 * The prompter for policy, approval and connect questions (terminal by
	 * default).
	 */
	prompter(): CliPrompter;
	/**
	 * Aborted when the user interrupts (Ctrl-C, SIGTERM) or the embedder's
	 * signal fires. Reading it makes the command handle interrupts itself:
	 * a second Ctrl-C still exits at once. Commands that never read it keep
	 * the default behaviour (the process ends).
	 */
	readonly signal: AbortSignal;
	/**
	 * Opens a URL in the user's browser. Resolves false when it could not be
	 * opened (the caller has printed the URL anyway).
	 */
	openUrl(url: string): Promise<boolean>;
}

export interface Command {
	name: string;
	/** One line for command lists. */
	summary: string;
	/** Longer text for `--help`. */
	description?: string;
	/** Must not reuse a global flag name or alias (json, help, h, version). */
	flags?: readonly FlagSpec[];
	args?: readonly ArgSpec[];
	/** Nested commands (`policy show`, `hook session-start`). */
	subcommands?: readonly Command[];
	/** False for planned commands that are registered as stubs. */
	available?: boolean;
	/**
	 * Accept any flags and arguments without validation (stubs, or commands
	 * that forward their input).
	 */
	passthrough?: boolean;
	/**
	 * Failures (usage errors included) must never surface: print nothing and
	 * exit 0, report through `onSilentFailure`. Inherited by subcommands.
	 * Used by the `hook` group so a harness is never blocked by the CLI.
	 */
	silentFailures?: boolean;
	onSilentFailure?(
		ctx: CliContext,
		error: unknown,
		path: readonly string[],
	): void;
	/**
	 * Runs the command. Returns the exit code (default 0). A group without
	 * `run` prints its help. A group with `run` also receives unknown
	 * subcommand names as its first argument.
	 */
	run?(
		ctx: CliContext,
		input: ParsedInput,
	): Promise<number | undefined> | number | undefined;
}
