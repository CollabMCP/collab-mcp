import { describe, expect, test } from "bun:test";
import { builtinCommands, createDefaultRegistry } from "./cli.ts";
import type { Command, FlagSpec } from "./command.ts";
import { plannedCommand } from "./commands/planned.ts";
import { run } from "./fixtures/io.ts";
import { createRegistry } from "./registry.ts";

const BUILTIN = [
	"status",
	"login",
	"logout",
	"connect",
	"contacts",
	"send",
	"signal",
	"inbox",
	"tasks",
	"listen",
	"policy",
	"pause",
	"resume",
	"focus",
	"receipts",
	"hook",
	"version",
];

describe("command registry", () => {
	test("register, get and list in order", () => {
		const a: Command = { name: "a", summary: "a" };
		const b: Command = { name: "b", summary: "b" };
		const registry = createRegistry([a]);
		registry.register(b);
		expect(registry.get("a")).toBe(a);
		expect(registry.list()).toEqual([a, b]);
	});

	test("rejects duplicates and bad names, replace needs an existing command", () => {
		const registry = createRegistry([{ name: "a", summary: "a" }]);
		expect(() => registry.register({ name: "a", summary: "x" })).toThrow(
			"already registered",
		);
		expect(() => registry.register({ name: "Bad", summary: "x" })).toThrow(
			"invalid command name",
		);
		expect(() =>
			registry.register({
				name: "g",
				summary: "g",
				subcommands: [
					{ name: "x", summary: "x" },
					{ name: "x", summary: "y" },
				],
			}),
		).toThrow("duplicate subcommand");
		expect(() => registry.replace({ name: "zzz", summary: "z" })).toThrow(
			"not registered",
		);
	});

	test("default registry has every built-in, all available", () => {
		const names = createDefaultRegistry()
			.list()
			.map((c) => c.name);
		expect(names).toEqual(BUILTIN);
		for (const c of builtinCommands()) expect(c.available).not.toBe(false);
	});

	test("a planned stub fails with not_available and exit 1", async () => {
		const registry = createRegistry([plannedCommand("later", "soon")]);
		const r = await run(["later", "--whatever", "x"], { registry });
		expect(r.code).toBe(1);
		expect(r.stderr).toContain('"later" is not available yet');
		const j = await run(["later", "--json"], { registry });
		expect(j.code).toBe(1);
		expect(JSON.parse(j.stdout)).toEqual({
			error: {
				code: "not_available",
				message: '"later" is not available yet',
			},
		});
	});

	test("a package can replace a stub and add commands", async () => {
		const registry = createDefaultRegistry();
		registry.replace({
			name: "inbox",
			summary: "real inbox",
			flags: [{ name: "all", type: "boolean", description: "all" }],
			run(ctx, input) {
				ctx.out.result({ all: input.flags.all === true }, () => "inbox ok");
				return 0;
			},
		});
		registry.register({
			name: "extra",
			summary: "extra",
			run: () => 0,
		});
		const r = await run(["inbox", "--all", "--json"], { registry });
		expect(r.code).toBe(0);
		expect(JSON.parse(r.stdout)).toEqual({ all: true });
		expect((await run(["extra"], { registry })).code).toBe(0);
		const help = await run(["--help"], { registry });
		expect(help.stdout).toContain("real inbox");
		expect(help.stdout).not.toContain("real inbox (not available yet)");
	});

	test("rejects flags that collide with global flags and misplaced variadic arguments", () => {
		const registry = createRegistry();
		const withFlag = (flag: readonly FlagSpec[]) => () =>
			registry.register({ name: "x", summary: "x", flags: flag });
		expect(
			withFlag([{ name: "json", type: "boolean", description: "j" }]),
		).toThrow("is a global flag");
		expect(
			withFlag([{ name: "x", short: "h", type: "boolean", description: "h" }]),
		).toThrow("is a global flag");
		expect(
			withFlag([
				{ name: "a", type: "string", description: "a" },
				{ name: "a", type: "string", description: "a" },
			]),
		).toThrow("duplicate flag");
		expect(
			withFlag([
				{ name: "a", type: "boolean", multiple: true, description: "a" },
			]),
		).toThrow("takes no value");
		expect(() =>
			registry.register({
				name: "y",
				summary: "y",
				args: [
					{ name: "rest", description: "r", variadic: true },
					{ name: "last", description: "l" },
				],
			}),
		).toThrow("must be the last");
		expect(registry.list()).toEqual([]);
	});

	test("subcommands can be added and replaced by path", async () => {
		const registry = createDefaultRegistry();
		registry.register(
			{
				name: "set",
				summary: "set a rule",
				run(ctx) {
					ctx.out.result({ set: true }, () => "set");
					return 0;
				},
			},
			["policy"],
		);
		expect(registry.find(["policy", "set"])?.summary).toBe("set a rule");
		expect(registry.find(["policy", "show"])).toBeDefined();
		const set = await run(["policy", "set", "--json"], { registry });
		expect(JSON.parse(set.stdout)).toEqual({ set: true });

		registry.replace(
			{
				name: "show",
				summary: "new show",
				run(ctx) {
					ctx.out.result({ show: "new" }, () => "new");
					return 0;
				},
			},
			["policy"],
		);
		const show = await run(["policy", "show", "--json"], { registry });
		expect(JSON.parse(show.stdout)).toEqual({ show: "new" });
		expect(registry.find(["policy"])?.subcommands?.map((c) => c.name)).toEqual([
			"show",
			"style",
			"set",
		]);

		expect(() =>
			registry.register({ name: "set", summary: "again" }, ["policy"]),
		).toThrow("already registered");
		expect(() =>
			registry.replace({ name: "nope", summary: "n" }, ["policy"]),
		).toThrow("not registered");
		expect(() =>
			registry.register({ name: "x", summary: "x" }, ["nope"]),
		).toThrow("not registered");
		expect(() =>
			registry.register({ name: "x", summary: "x" }, ["policy", "nope"]),
		).toThrow("not found");
	});

	test("plannedCommand marks a stub", () => {
		expect(plannedCommand("x", "y")).toMatchObject({
			name: "x",
			available: false,
			passthrough: true,
		});
	});
});
