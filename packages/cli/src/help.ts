import { GLOBAL_FLAGS } from "./args.ts";
import type { ArgSpec, Command, FlagSpec } from "./command.ts";

export const PROGRAM_NAME = "collab";

function pad(rows: readonly [string, string][]): string[] {
	const width = Math.max(0, ...rows.map(([left]) => left.length));
	return rows.map(([left, right]) => `  ${left.padEnd(width)}  ${right}`);
}

function flagLabel(flag: FlagSpec): string {
	const long = `--${flag.name}`;
	const value =
		flag.type === "boolean"
			? ""
			: ` <${flag.valueName ?? (flag.type === "int" ? "n" : "value")}>`;
	return flag.short ? `-${flag.short}, ${long}${value}` : `${long}${value}`;
}

function flagText(flag: FlagSpec): string {
	const notes: string[] = [];
	if (flag.choices) notes.push(`one of ${flag.choices.join(", ")}`);
	if (flag.multiple) notes.push("repeatable");
	return notes.length
		? `${flag.description} (${notes.join("; ")})`
		: flag.description;
}

function argLabel(arg: ArgSpec): string {
	const name = arg.variadic ? `${arg.name}...` : arg.name;
	return arg.required ? `<${name}>` : `[${name}]`;
}

function usageLine(path: readonly Command[]): string {
	const command = path[path.length - 1];
	if (!command) return `${PROGRAM_NAME} <command> [flags]`;
	const usage = [PROGRAM_NAME, ...path.map((c) => c.name)];
	if (command.subcommands?.length)
		usage.push(command.run ? "[<subcommand>]" : "<subcommand>");
	usage.push(...(command.args ?? []).map(argLabel), "[flags]");
	return usage.join(" ");
}

function commandLabel(command: Command): string {
	return command.available === false
		? `${command.summary} (not available yet)`
		: command.summary;
}

/** Help text for the root (`commands`) or for a resolved command path. */
export function renderHelp(
	path: readonly Command[],
	commands: readonly Command[],
): string {
	const command = path[path.length - 1];
	const out: string[] = [];
	if (!command) {
		out.push(
			`Usage: ${usageLine(path)}`,
			"",
			"Developer CLI for collaboratorMCP.",
			"",
			"Commands:",
			...pad(commands.map((c) => [c.name, commandLabel(c)])),
		);
	} else {
		const subs = command.subcommands ?? [];
		out.push(`Usage: ${usageLine(path)}`, "", commandLabel(command));
		if (command.description) out.push("", command.description);
		if (subs.length) {
			out.push(
				"",
				"Subcommands:",
				...pad(subs.map((c) => [c.name, commandLabel(c)])),
			);
		}
		if (command.args?.length) {
			out.push(
				"",
				"Arguments:",
				...pad(
					command.args.map((a) => [
						a.variadic ? `${a.name}...` : a.name,
						a.description,
					]),
				),
			);
		}
		if (command.flags?.length) {
			out.push(
				"",
				"Flags:",
				...pad(command.flags.map((f) => [flagLabel(f), flagText(f)])),
			);
		}
	}
	out.push(
		"",
		"Global flags:",
		...pad(GLOBAL_FLAGS.map((f) => [flagLabel(f), f.description])),
	);
	if (!command) {
		out.push(
			"",
			`Run "${PROGRAM_NAME} <command> --help" for details. Exit codes: 0 ok, 1 error, 2 usage.`,
		);
	}
	return `${out.join("\n")}\n`;
}

function flagJson(flag: FlagSpec) {
	return {
		name: flag.name,
		...(flag.short ? { short: flag.short } : {}),
		type: flag.type,
		description: flag.description,
		...(flag.multiple ? { multiple: true } : {}),
		...(flag.choices ? { choices: flag.choices } : {}),
		...(flag.min !== undefined ? { min: flag.min } : {}),
		...(flag.max !== undefined ? { max: flag.max } : {}),
	};
}

function commandEntry(c: Command) {
	return { name: c.name, summary: c.summary, available: c.available !== false };
}

/** Help as a JSON document (for --help --json). */
export function helpJson(
	path: readonly Command[],
	commands: readonly Command[],
) {
	const command = path[path.length - 1];
	const globalFlags = GLOBAL_FLAGS.map(flagJson);
	if (!command) {
		return {
			usage: usageLine(path),
			commands: commands.map(commandEntry),
			globalFlags,
		};
	}
	return {
		usage: usageLine(path),
		command: path.map((c) => c.name),
		...commandEntry(command),
		...(command.description ? { description: command.description } : {}),
		subcommands: (command.subcommands ?? []).map(commandEntry),
		args: (command.args ?? []).map((a) => ({
			name: a.name,
			description: a.description,
			required: a.required === true,
			variadic: a.variadic === true,
		})),
		flags: (command.flags ?? []).map(flagJson),
		globalFlags,
	};
}
