import { GLOBAL_FLAGS } from "./args.ts";
import type { Command } from "./command.ts";

const NAME_PATTERN = /^[a-z][a-z0-9-]*$/;
const SHORT_PATTERN = /^[a-zA-Z]$/;

/**
 * The commands of the CLI. Each command lives in its own module under
 * `commands/`; other packages add commands with `register` and swap a
 * planned stub for the real implementation with `replace`. Both take an
 * optional parent path to work on a subcommand (`register(setCmd,
 * ["policy"])` adds `policy set`).
 */
export interface CommandRegistry {
	/**
	 * Adds a command, or a subcommand under `parent`. Throws when the name is
	 * taken or invalid, or the parent does not exist.
	 */
	register(command: Command, parent?: readonly string[]): void;
	/**
	 * Replaces an existing command (e.g. a stub), or a subcommand under
	 * `parent`. Throws when it is missing.
	 */
	replace(command: Command, parent?: readonly string[]): void;
	/** A top-level command. */
	get(name: string): Command | undefined;
	/** A command by its path (`["policy", "show"]`). */
	find(path: readonly string[]): Command | undefined;
	/** Top-level commands in registration order. */
	list(): readonly Command[];
}

const GLOBAL_NAMES = new Set(GLOBAL_FLAGS.map((f) => f.name));
const GLOBAL_SHORTS = new Set(
	GLOBAL_FLAGS.flatMap((f) => (f.short ? [f.short] : [])),
);

function assertCommand(command: Command, where: string): void {
	if (!NAME_PATTERN.test(command.name)) {
		throw new Error(`invalid command name "${command.name}"${where}`);
	}
	const label = `${command.name}${where}`;
	const names = new Set<string>();
	const shorts = new Set<string>();
	for (const flag of command.flags ?? []) {
		if (!NAME_PATTERN.test(flag.name)) {
			throw new Error(`invalid flag name "${flag.name}" in ${label}`);
		}
		if (GLOBAL_NAMES.has(flag.name)) {
			throw new Error(`flag --${flag.name} of ${label} is a global flag`);
		}
		if (names.has(flag.name)) {
			throw new Error(`duplicate flag --${flag.name} in ${label}`);
		}
		names.add(flag.name);
		if (flag.short !== undefined) {
			if (!SHORT_PATTERN.test(flag.short)) {
				throw new Error(`invalid short flag "-${flag.short}" in ${label}`);
			}
			if (GLOBAL_SHORTS.has(flag.short)) {
				throw new Error(`flag -${flag.short} of ${label} is a global flag`);
			}
			if (shorts.has(flag.short)) {
				throw new Error(`duplicate flag -${flag.short} in ${label}`);
			}
			shorts.add(flag.short);
		}
		if (flag.type === "boolean" && (flag.multiple || flag.choices)) {
			throw new Error(`boolean flag --${flag.name} in ${label} takes no value`);
		}
		if (flag.type !== "string" && flag.choices) {
			throw new Error(
				`choices need a string flag (--${flag.name} in ${label})`,
			);
		}
	}
	const args = command.args ?? [];
	args.forEach((arg, i) => {
		if (arg.variadic && i !== args.length - 1) {
			throw new Error(
				`variadic argument <${arg.name}> of ${label} must be the last`,
			);
		}
	});
	const seen = new Set<string>();
	for (const sub of command.subcommands ?? []) {
		if (seen.has(sub.name)) {
			throw new Error(`duplicate subcommand "${sub.name}" in ${command.name}`);
		}
		seen.add(sub.name);
		assertCommand(sub, ` in ${command.name}`);
	}
}

/** Returns a copy of `command` with the subcommand at `path` rewritten. */
function rewrite(
	command: Command,
	path: readonly string[],
	change: (subs: readonly Command[]) => readonly Command[],
): Command {
	if (path.length === 0) {
		return { ...command, subcommands: change(command.subcommands ?? []) };
	}
	const [head, ...rest] = path;
	const subs = command.subcommands ?? [];
	const index = subs.findIndex((c) => c.name === head);
	const target = subs[index];
	if (!target) {
		throw new Error(`command "${head}" not found in ${command.name}`);
	}
	const next = [...subs];
	next[index] = rewrite(target, rest, change);
	return { ...command, subcommands: next };
}

export function createRegistry(
	commands: readonly Command[] = [],
): CommandRegistry {
	const byName = new Map<string, Command>();

	const updateParent = (
		parent: readonly string[],
		change: (subs: readonly Command[]) => readonly Command[],
	) => {
		const [top, ...rest] = parent;
		const root = top === undefined ? undefined : byName.get(top);
		if (!root || top === undefined) {
			throw new Error(`command "${parent.join(" ")}" is not registered`);
		}
		const updated = rewrite(root, rest, change);
		assertCommand(updated, "");
		byName.set(top, updated);
	};

	const registry: CommandRegistry = {
		register(command, parent = []) {
			assertCommand(command, "");
			if (parent.length === 0) {
				if (byName.has(command.name)) {
					throw new Error(`command "${command.name}" is already registered`);
				}
				byName.set(command.name, command);
				return;
			}
			updateParent(parent, (subs) => {
				if (subs.some((c) => c.name === command.name)) {
					throw new Error(
						`command "${[...parent, command.name].join(" ")}" is already registered`,
					);
				}
				return [...subs, command];
			});
		},
		replace(command, parent = []) {
			assertCommand(command, "");
			if (parent.length === 0) {
				if (!byName.has(command.name)) {
					throw new Error(`command "${command.name}" is not registered`);
				}
				byName.set(command.name, command);
				return;
			}
			updateParent(parent, (subs) => {
				const index = subs.findIndex((c) => c.name === command.name);
				if (index < 0) {
					throw new Error(
						`command "${[...parent, command.name].join(" ")}" is not registered`,
					);
				}
				const next = [...subs];
				next[index] = command;
				return next;
			});
		},
		get: (name) => byName.get(name),
		find(path) {
			let list: readonly Command[] = [...byName.values()];
			let found: Command | undefined;
			for (const name of path) {
				found = list.find((c) => c.name === name);
				if (!found) return undefined;
				list = found.subcommands ?? [];
			}
			return found;
		},
		list: () => [...byName.values()],
	};
	for (const command of commands) registry.register(command);
	return registry;
}
