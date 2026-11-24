// Tiny dependency-free command line parser.
//
// Grammar: `collab [global flags] <command> [<subcommand> ...] [flags] [args]`.
// - Flags may appear anywhere after the program name; each position accepts
//   the global flags plus the flags of the command resolved so far.
// - `--name`, `--name value`, `--name=value`, `-x`, `-x value`; `--` ends
//   flag parsing (everything after it is positional). A separate value never
//   starts with "-": `--adapter --json` is a missing value, not "--json".
// - Flag types: boolean, string, int; `multiple` flags collect an array,
//   other value flags may be given once.
// - Non-flag tokens first descend into subcommands; once a command has no
//   matching subcommand they become positional arguments. The last argument
//   may be variadic and take every remaining token.
// - Help wins: with -h/--help no usage error is raised.

import type { Command, FlagSpec, FlagValue } from "./command.ts";
import { UsageError } from "./errors.ts";

export const GLOBAL_FLAGS: readonly FlagSpec[] = [
	{
		name: "json",
		type: "boolean",
		description: "Machine-readable output: one JSON document on stdout",
	},
	{ name: "help", short: "h", type: "boolean", description: "Show help" },
	{ name: "version", type: "boolean", description: "Print the version" },
];

export interface GlobalFlags {
	json: boolean;
	help: boolean;
	version: boolean;
}

/** Stable reason of a command line error (also what the hook log records). */
export type CommandLineErrorReason =
	| "unknown_command"
	| "unknown_flag"
	| "missing_value"
	| "unexpected_value"
	| "invalid_value"
	| "repeated_flag"
	| "missing_argument"
	| "unexpected_argument";

/** A UsageError that also carries the commands resolved before the failure. */
export class CommandLineError extends UsageError {
	readonly path: readonly Command[];
	readonly reason: CommandLineErrorReason;

	constructor(
		message: string,
		path: readonly Command[],
		reason: CommandLineErrorReason = "invalid_value",
	) {
		super(message);
		this.name = "CommandLineError";
		this.path = path;
		this.reason = reason;
	}
}

export interface ParsedCommandLine {
	global: GlobalFlags;
	/** Resolved command chain, outermost first. Empty when no command was given. */
	path: readonly Command[];
	/** The innermost resolved command (last of `path`). */
	command: Command | undefined;
	flags: Readonly<Record<string, FlagValue>>;
	args: readonly string[];
}

function findFlag(
	specs: readonly FlagSpec[],
	token: string,
): FlagSpec | undefined {
	if (token.startsWith("--")) {
		const name = token.slice(2);
		return specs.find((f) => f.name === name);
	}
	const short = token.slice(1);
	return specs.find((f) => f.short === short);
}

/** True for `-x`, `--name`, `--name=v` and `--`; false for `-` and plain words. */
export function isFlagToken(token: string): boolean {
	return token.length > 1 && token.startsWith("-");
}

function hasFlagBelow(commands: readonly Command[], head: string): boolean {
	return commands.some(
		(c) =>
			findFlag(c.flags ?? [], head) !== undefined ||
			hasFlagBelow(c.subcommands ?? [], head),
	);
}

const INT_PATTERN = /^-?\d{1,15}$/;

/** Converts and checks a flag value; returns an error message on failure. */
function convertValue(
	spec: FlagSpec,
	raw: string,
): { value: string | number } | { error: string } {
	if (spec.type === "int") {
		if (!INT_PATTERN.test(raw)) {
			return { error: `flag --${spec.name} needs an integer, got "${raw}"` };
		}
		const n = Number(raw);
		if (spec.min !== undefined && n < spec.min) {
			return { error: `flag --${spec.name} must be at least ${spec.min}` };
		}
		if (spec.max !== undefined && n > spec.max) {
			return { error: `flag --${spec.name} must be at most ${spec.max}` };
		}
		return { value: n };
	}
	if (spec.choices && !spec.choices.includes(raw)) {
		return {
			error: `flag --${spec.name} must be one of ${spec.choices.join(", ")}`,
		};
	}
	return { value: raw };
}

/**
 * Parses `argv` (without the program name) against the top-level commands.
 * Throws CommandLineError for unknown commands, unknown or repeated flags,
 * missing or invalid values and wrong argument counts. With -h/--help no
 * error is raised, so `collab nope --help` still shows the root help.
 */
export function parseCommandLine(
	argv: readonly string[],
	commands: readonly Command[],
): ParsedCommandLine {
	const global: GlobalFlags = { json: false, help: false, version: false };
	const flags: Record<string, FlagValue> = {};
	const args: string[] = [];
	const path: Command[] = [];
	let firstError: CommandLineError | undefined;
	let unknownCommand = false;
	let positionalOnly = false;

	const fail = (reason: CommandLineErrorReason, message: string) => {
		firstError ??= new CommandLineError(message, [...path], reason);
	};
	const current = () => path[path.length - 1];
	const children = () =>
		current()?.subcommands ?? (path.length ? [] : commands);
	const passthrough = () => path.some((c) => c.passthrough === true);

	for (let i = 0; i < argv.length; i++) {
		const token = argv[i] as string;
		if (!positionalOnly && token === "--") {
			positionalOnly = true;
			continue;
		}
		if (!positionalOnly && isFlagToken(token)) {
			const eq = token.startsWith("--") ? token.indexOf("=") : -1;
			const head = eq > 0 ? token.slice(0, eq) : token;
			const inline = eq > 0 ? token.slice(eq + 1) : undefined;
			const globalSpec = findFlag(GLOBAL_FLAGS, head);
			if (globalSpec) {
				if (inline !== undefined) {
					fail("unexpected_value", `flag ${head} does not take a value`);
				}
				global[globalSpec.name as keyof GlobalFlags] = true;
				continue;
			}
			const spec = findFlag(current()?.flags ?? [], head);
			if (!spec) {
				if (passthrough()) {
					args.push(token);
					continue;
				}
				if (unknownCommand) continue;
				const below = hasFlagBelow(children(), head)
					? " (flags of a subcommand go after it)"
					: "";
				fail("unknown_flag", `unknown flag ${head}${below}`);
				continue;
			}
			if (spec.type === "boolean") {
				if (inline !== undefined) {
					fail("unexpected_value", `flag --${spec.name} does not take a value`);
				}
				flags[spec.name] = true;
				continue;
			}
			let raw = inline;
			if (raw === undefined) {
				const next = argv[i + 1];
				if (next === undefined || isFlagToken(next)) {
					fail("missing_value", `flag --${spec.name} needs a value`);
					continue;
				}
				raw = next;
				i++;
			}
			const converted = convertValue(spec, raw);
			if ("error" in converted) {
				fail("invalid_value", converted.error);
				continue;
			}
			const previous = flags[spec.name];
			if (spec.multiple) {
				flags[spec.name] = [
					...((previous as readonly (string | number)[] | undefined) ?? []),
					converted.value,
				] as string[] | number[];
			} else {
				if (previous !== undefined) {
					fail("repeated_flag", `flag --${spec.name} given more than once`);
					continue;
				}
				flags[spec.name] = converted.value;
			}
			continue;
		}
		// Positional token: descend into a subcommand while nothing positional
		// has been collected yet.
		if (!positionalOnly && args.length === 0 && !unknownCommand) {
			const child = children().find((c) => c.name === token);
			if (child) {
				path.push(child);
				continue;
			}
			const cmd = current();
			if (!cmd) {
				unknownCommand = true;
				fail("unknown_command", `unknown command "${token}"`);
				continue;
			}
			if (cmd.subcommands?.length && !cmd.run && !cmd.passthrough) {
				unknownCommand = true;
				const where = path.map((c) => c.name).join(" ");
				fail("unknown_command", `unknown subcommand "${token}" for "${where}"`);
				continue;
			}
		}
		if (unknownCommand) continue;
		args.push(token);
	}

	const command = current();
	if (!firstError && command && !command.passthrough) {
		const specs = command.args ?? [];
		const variadic = specs[specs.length - 1]?.variadic === true;
		const groupTakesName = Boolean(command.subcommands?.length && command.run);
		const required = specs.filter((a) => a.required);
		if (args.length < required.length) {
			const missing = required[args.length];
			fail("missing_argument", `missing argument <${missing?.name ?? "arg"}>`);
		} else if (!groupTakesName && !variadic && args.length > specs.length) {
			fail(
				"unexpected_argument",
				`unexpected argument "${args[specs.length]}"`,
			);
		}
	}

	if (firstError && !global.help) throw firstError;
	return { global, path, command, flags, args };
}
