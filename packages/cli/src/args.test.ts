import { describe, expect, test } from "bun:test";
import { CommandLineError, parseCommandLine } from "./args.ts";
import type { Command } from "./command.ts";

const show: Command = {
	name: "show",
	summary: "show",
	args: [{ name: "id", description: "id" }],
	flags: [
		{ name: "own-device", type: "boolean", description: "own" },
		{ name: "format", short: "f", type: "string", description: "fmt" },
	],
	run: () => 0,
};
const group: Command = { name: "policy", summary: "p", subcommands: [show] };
const hook: Command = {
	name: "hook",
	summary: "h",
	subcommands: [{ name: "stop", summary: "s", run: () => 0 }],
	run: () => 0,
};
const send: Command = {
	name: "send",
	summary: "s",
	args: [{ name: "to", description: "to", required: true }],
	run: () => 0,
};
const stub: Command = {
	name: "inbox",
	summary: "i",
	passthrough: true,
	run: () => 1,
};
const commands = [group, hook, send, stub];

const parse = (...argv: string[]) => parseCommandLine(argv, commands);

describe("parseCommandLine", () => {
	test("resolves nested commands, flags and arguments", () => {
		const p = parse("policy", "show", "abc", "--own-device", "--format=x");
		expect(p.path.map((c) => c.name)).toEqual(["policy", "show"]);
		expect(p.command).toBe(show);
		expect(p.args).toEqual(["abc"]);
		expect(p.flags).toEqual({ "own-device": true, format: "x" });
	});

	test("string flags take the next token, short aliases work", () => {
		expect(parse("policy", "show", "--format", "y").flags.format).toBe("y");
		expect(parse("policy", "show", "-f", "z").flags.format).toBe("z");
		expect(parse("policy", "show", "--format=").flags.format).toBe("");
	});

	test("global flags are accepted anywhere", () => {
		const p = parse("--json", "policy", "show", "-h");
		expect(p.global).toEqual({ json: true, help: true, version: false });
		expect(parse("--version").global.version).toBe(true);
		expect(parse().command).toBeUndefined();
	});

	test("-- ends flag parsing", () => {
		const p = parse("policy", "show", "--", "--own-device");
		expect(p.args).toEqual(["--own-device"]);
		expect(p.flags).toEqual({});
	});

	test("usage errors", () => {
		expect(() => parse("nope")).toThrow('unknown command "nope"');
		expect(() => parse("policy", "nope")).toThrow('unknown subcommand "nope"');
		expect(() => parse("policy", "show", "--bad")).toThrow(
			"unknown flag --bad",
		);
		expect(() => parse("--bad")).toThrow("unknown flag --bad");
		expect(() => parse("policy", "show", "--format")).toThrow("needs a value");
		expect(() => parse("policy", "show", "--own-device=1")).toThrow(
			"does not take a value",
		);
		expect(() => parse("--json=1")).toThrow("does not take a value");
		expect(() => parse("policy", "show", "a", "b")).toThrow(
			'unexpected argument "b"',
		);
		expect(() => parse("send")).toThrow("missing argument <to>");
	});

	test("errors carry the resolved path", () => {
		try {
			parse("hook", "stop", "--bad");
			throw new Error("no error");
		} catch (error) {
			expect(error).toBeInstanceOf(CommandLineError);
			expect((error as CommandLineError).path.map((c) => c.name)).toEqual([
				"hook",
				"stop",
			]);
			expect((error as CommandLineError).exitCode).toBe(2);
		}
	});

	test("help wins over an unknown command and missing arguments", () => {
		expect(parse("nope", "--help").command).toBeUndefined();
		expect(parse("send", "-h").command).toBe(send);
	});

	test("a group with run receives unknown subcommand names as arguments", () => {
		const p = parse("hook", "later-event");
		expect(p.command).toBe(hook);
		expect(p.args).toEqual(["later-event"]);
		expect(parse("hook", "stop").command?.name).toBe("stop");
	});

	test("passthrough commands keep unknown flags and arguments", () => {
		const p = parse("inbox", "--all", "x", "--json");
		expect(p.args).toEqual(["--all", "x"]);
		expect(p.global.json).toBe(true);
	});

	test("a subcommand name after an argument is an argument", () => {
		expect(parse("send", "policy").args).toEqual(["policy"]);
	});
});

describe("parseCommandLine, typed and repeatable flags, variadic arguments", () => {
	const message: Command = {
		name: "msg",
		summary: "m",
		args: [
			{ name: "to", description: "to", required: true },
			{ name: "text", description: "text", required: true, variadic: true },
		],
		flags: [
			{ name: "file", type: "string", multiple: true, description: "f" },
			{ name: "limit", type: "int", min: 1, max: 100, description: "l" },
			{
				name: "state",
				type: "string",
				choices: ["open", "done"],
				description: "s",
			},
			{ name: "n", type: "int", multiple: true, description: "n" },
		],
		run: () => 0,
	};
	const p = (...argv: string[]) => parseCommandLine(argv, [message, group]);
	const reason = (fn: () => unknown) => {
		try {
			fn();
		} catch (error) {
			return (error as CommandLineError).reason;
		}
		return "none";
	};

	test("a variadic last argument takes the rest", () => {
		expect(p("msg", "bob", "hello", "world").args).toEqual([
			"bob",
			"hello",
			"world",
		]);
		expect(p("msg", "bob", "--", "--not-a-flag", "x").args).toEqual([
			"bob",
			"--not-a-flag",
			"x",
		]);
		expect(() => p("msg", "bob")).toThrow("missing argument <text>");
	});

	test("repeatable flags collect values in order", () => {
		const r = p(
			"msg",
			"b",
			"t",
			"--file",
			"a",
			"--file=b",
			"--n",
			"1",
			"--n=2",
		);
		expect(r.flags.file).toEqual(["a", "b"]);
		expect(r.flags.n).toEqual([1, 2]);
	});

	test("int and choice flags are converted and checked", () => {
		expect(p("msg", "b", "t", "--limit", "5").flags.limit).toBe(5);
		expect(p("msg", "b", "t", "--state=done").flags.state).toBe("done");
		expect(() => p("msg", "b", "t", "--limit", "x")).toThrow(
			'flag --limit needs an integer, got "x"',
		);
		expect(() => p("msg", "b", "t", "--limit=0")).toThrow("at least 1");
		expect(() => p("msg", "b", "t", "--limit=101")).toThrow("at most 100");
		expect(() => p("msg", "b", "t", "--limit=1.5")).toThrow("integer");
		expect(() => p("msg", "b", "t", "--state", "nope")).toThrow(
			"must be one of open, done",
		);
		expect(reason(() => p("msg", "b", "t", "--state", "nope"))).toBe(
			"invalid_value",
		);
	});

	test("a value flag never takes a following flag as its value", () => {
		expect(() => parse("policy", "show", "--format", "--json")).toThrow(
			"flag --format needs a value",
		);
		expect(() => parse("policy", "show", "--format", "--")).toThrow(
			"needs a value",
		);
		expect(parse("policy", "show", "--format=--json").flags.format).toBe(
			"--json",
		);
		expect(parse("policy", "show", "--format", "-").flags.format).toBe("-");
	});

	test("a value flag given twice is an error unless it is repeatable", () => {
		expect(() => parse("policy", "show", "-f", "a", "--format", "b")).toThrow(
			"flag --format given more than once",
		);
		expect(
			parse("policy", "show", "--own-device", "--own-device").flags,
		).toEqual({
			"own-device": true,
		});
	});

	test("errors carry a stable reason", () => {
		expect(reason(() => parse("nope"))).toBe("unknown_command");
		expect(reason(() => parse("--bad"))).toBe("unknown_flag");
		expect(reason(() => parse("policy", "show", "--format"))).toBe(
			"missing_value",
		);
		expect(reason(() => parse("--json=1"))).toBe("unexpected_value");
		expect(reason(() => parse("send"))).toBe("missing_argument");
		expect(reason(() => parse("policy", "show", "a", "b"))).toBe(
			"unexpected_argument",
		);
	});

	test("help wins over flag errors; a subcommand flag at the root gets a hint", () => {
		expect(parse("--bogus", "--help").global.help).toBe(true);
		expect(parse("policy", "show", "--format", "-h").global.help).toBe(true);
		expect(() => parse("--own-device", "policy", "show")).toThrow(
			"unknown flag --own-device (flags of a subcommand go after it)",
		);
	});
});
