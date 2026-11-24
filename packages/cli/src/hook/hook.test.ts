import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { scaled } from "@collab-mcp/client-core/testing";
import { createDefaultRegistry } from "../cli.ts";
import { createHookCommand, DEFAULT_HOOK_BUDGETS } from "../commands/hook.ts";
import { run, stdinOf, tempDir } from "../fixtures/io.ts";
import { frameUntrusted } from "./frame.ts";
import { isHookProcess } from "./guard.ts";
import {
	appendHookLog,
	describeError,
	HOOK_LOG_FILE,
	HOOK_LOG_MAX_BYTES,
} from "./log.ts";
import { createHookRegistry } from "./registry.ts";
import {
	HookInputError,
	parseHookPayload,
	readHookPayload,
	readStdinCapped,
} from "./stdin.ts";
import type { HookAdapter } from "./types.ts";

let tmp: { dir: string; done: () => void };
let env: Record<string, string>;
const logText = () => {
	const path = join(tmp.dir, HOOK_LOG_FILE);
	return existsSync(path) ? readFileSync(path, "utf8") : "";
};

beforeEach(() => {
	tmp = tempDir("collab-hook-");
	env = { COLLAB_DATA_DIR: tmp.dir };
});
afterEach(() => tmp.done());

async function rejection(promise: Promise<unknown>): Promise<HookInputError> {
	try {
		await promise;
	} catch (error) {
		if (error instanceof HookInputError) return error;
		throw error;
	}
	throw new Error("expected a rejection");
}

describe("reading hook input", () => {
	test("reads and parses a payload, empty input is {}", async () => {
		expect(await readHookPayload(stdinOf('{"session_id":"s1"}'))).toEqual({
			session_id: "s1",
		});
		expect(await readHookPayload(stdinOf(""))).toEqual({});
		expect(await readHookPayload(stdinOf(" \n"))).toEqual({});
		const bom = String.fromCharCode(0xfeff);
		expect(await readHookPayload(stdinOf(`${bom}{"a":1}`))).toEqual({ a: 1 });
	});

	test("a TTY is not read", async () => {
		expect(await readStdinCapped(stdinOf(null, true), { timeoutMs: 10 })).toBe(
			"",
		);
	});

	test("oversized input fails with stdin_too_large and stops reading", async () => {
		const stream = stdinOf("x".repeat(2000));
		const error = await rejection(readStdinCapped(stream, { limit: 1000 }));
		expect(error.code).toBe("stdin_too_large");
		expect(stream.destroyed).toBe(true);
	});

	test("input at exactly the limit is accepted (bytes, not chars)", async () => {
		expect(await readStdinCapped(stdinOf("ab"), { limit: 2 })).toBe("ab");
		// Two characters, four UTF-8 bytes.
		const twoByteChars = String.fromCharCode(0xe9).repeat(2);
		const error = await rejection(
			readStdinCapped(stdinOf(twoByteChars), { limit: 3 }),
		);
		expect(error.code).toBe("stdin_too_large");
	});

	test("input that never ends fails with stdin_timeout", async () => {
		const stream = stdinOf(null);
		stream.push('{"partial":');
		const started = Date.now();
		const error = await rejection(readStdinCapped(stream, { timeoutMs: 50 }));
		expect(error.code).toBe("stdin_timeout");
		expect(Date.now() - started).toBeLessThan(2000);
		expect(stream.destroyed).toBe(true);
	});

	test("invalid JSON and non-objects are rejected without quoting the input", () => {
		for (const [text, code] of [
			["{nope", "invalid_json"],
			["secret prompt text", "invalid_json"],
			["[1,2]", "not_an_object"],
			["null", "not_an_object"],
			['"str"', "not_an_object"],
			["42", "not_an_object"],
		] as const) {
			try {
				parseHookPayload(text);
				throw new Error("no error");
			} catch (error) {
				expect(error).toBeInstanceOf(HookInputError);
				expect((error as HookInputError).code).toBe(code);
				expect((error as Error).message).not.toContain("secret");
			}
		}
	});

	test("a stream error fails with stdin_error", async () => {
		const stream = stdinOf(null);
		const pending = readStdinCapped(stream, { timeoutMs: 1000 });
		stream.destroy(new Error("broken pipe"));
		expect((await rejection(pending)).code).toBe("stdin_error");
	});
});

describe("collab hook", () => {
	test("stub events print nothing and exit 0", async () => {
		for (const event of ["session-start", "user-prompt-submit", "stop"]) {
			const r = await run(["hook", event], {
				env,
				stdin: '{"session_id":"abc","prompt":"hi"}',
			});
			expect(r).toEqual({ code: 0, stdout: "", stderr: "" });
		}
		expect(logText()).toBe("");
	});

	test("invalid JSON: nothing printed, exit 0, logged without payload text", async () => {
		const r = await run(["hook", "user-prompt-submit"], {
			env,
			stdin: "my secret prompt",
		});
		expect(r).toEqual({ code: 0, stdout: "", stderr: "" });
		const log = logText();
		expect(log).toContain("user-prompt-submit invalid_json");
		expect(log).not.toContain("secret");
		if (process.platform !== "win32") {
			expect(statSync(join(tmp.dir, HOOK_LOG_FILE)).mode & 0o777).toBe(0o600);
		}
	});

	test("oversized stdin: nothing printed, exit 0, logged", async () => {
		const registry = createDefaultRegistry();
		registry.replace(createHookCommand({ stdinLimit: 64 }));
		const r = await run(["hook", "stop"], {
			env,
			registry,
			stdin: JSON.stringify({ big: "x".repeat(1000) }),
		});
		expect(r).toEqual({ code: 0, stdout: "", stderr: "" });
		expect(logText()).toContain("stop stdin_too_large");
	});

	test("stdin that never ends: nothing printed, exit 0, logged", async () => {
		const registry = createDefaultRegistry();
		registry.replace(createHookCommand({ stdinTimeoutMs: 50 }));
		const r = await run(["hook", "session-start"], {
			env,
			registry,
			stdin: null,
		});
		expect(r).toEqual({ code: 0, stdout: "", stderr: "" });
		expect(logText()).toContain("session-start stdin_timeout");
	});

	test("usage errors, unknown events and adapters never fail the harness", async () => {
		for (const argv of [
			["hook", "stop", "--bogus"],
			["hook", "stop", "extra-arg"],
			["hook", "event-from-the-future"],
			["hook", "stop", "--adapter", "nope"],
			["hook", "stop", "--json", "--adapter"],
		]) {
			const r = await run(argv, { env, stdin: "{}" });
			expect(r).toEqual({ code: 0, stdout: "", stderr: "" });
		}
		const log = logText();
		expect(log).toContain("stop usage unknown_flag");
		expect(log).toContain("stop usage unexpected_argument");
		expect(log).toContain("hook unknown_event HookFailure");
		expect(log).toContain("stop unknown_adapter");
		expect(log).toContain("stop usage missing_value");
	});

	test("errors before the hook token are silent too (hook mode from the start)", async () => {
		for (const argv of [
			["--bogus", "hook", "stop"],
			["--json", "--adapter", "hook", "stop"],
			["--json", "hook", "stop", "--", "x"],
		]) {
			const r = await run(argv, { env, stdin: "{}" });
			expect(r).toEqual({ code: 0, stdout: "", stderr: "" });
		}
		const log = logText();
		expect(log).toContain("usage unknown_flag");
	});

	test("the word hook outside the command position is an ordinary run", async () => {
		const r = await run(["send", "bob", "hello", "hook"], {
			env,
			stdin: "{}",
		});
		expect(r.code).not.toBe(0);
		expect(r.stderr).not.toBe("");
		const policy = await run(["policy", "hook"], { env, stdin: "{}" });
		expect(policy.code).toBe(2);
		expect(policy.stderr).not.toBe("");
	});

	test("hook mode is decided by argv only, never by COLLAB_HOOK_ADAPTER", async () => {
		expect(isHookProcess(["hok", "stop"])).toBe(false);
		expect(isHookProcess(["status"])).toBe(false);
		expect(isHookProcess([])).toBe(false);
		expect(isHookProcess(["hook", "stop"])).toBe(true);
		expect(isHookProcess(["--json", "hook", "stop"])).toBe(true);
		expect(
			isHookProcess(["--json", "hook", "stop", "--adapter", "claude-code"]),
		).toBe(true);
		expect(isHookProcess(["--bogus", "hook", "stop"])).toBe(true);
		// Only the command position counts: message text, arguments, flag
		// values and anything after `--` are never the hook token.
		expect(isHookProcess(["send", "bob", "hello", "hook"])).toBe(false);
		expect(isHookProcess(["x", "hook"])).toBe(false);
		expect(isHookProcess(["policy", "hook"])).toBe(false);
		expect(isHookProcess(["send", "bob", "--text", "hook"])).toBe(false);
		expect(isHookProcess(["send", "bob", "--", "hook"])).toBe(false);
		expect(isHookProcess(["--", "hook", "stop"])).toBe(false);
		const hookEnv = { ...env, COLLAB_HOOK_ADAPTER: "claude-code" };
		// With the variable set, a typo is still an ordinary usage error.
		const typo = await run(["hok", "stop"], { env: hookEnv, stdin: "{}" });
		expect(typo.code).toBe(2);
		expect(typo.stderr).not.toBe("");
		const none = await run([], { env: hookEnv, stdin: "{}" });
		expect(none.code).toBe(2);
		expect(none.stderr).toContain("hook");
	});

	test("a throwing or hanging handler is contained", async () => {
		const hooks = createHookRegistry();
		hooks.setHandler("stop", () => {
			throw new Error("handler broke");
		});
		const r = await run(["hook", "stop"], { env, hooks, stdin: "{}" });
		expect(r).toEqual({ code: 0, stdout: "", stderr: "" });
		// Name only: messages may quote payload or prompt text.
		expect(logText()).toContain("stop Error Error");
		expect(logText()).not.toContain("handler broke");

		const registry = createDefaultRegistry();
		registry.replace(createHookCommand({ budgetMs: 30 }));
		let aborted = false;
		hooks.setHandler(
			"session-start",
			(_input, ctx) =>
				new Promise(() => {
					ctx.signal.addEventListener("abort", () => {
						aborted = true;
					});
				}),
		);
		const slow = await run(["hook", "session-start"], {
			env,
			hooks,
			registry,
			stdin: "{}",
		});
		expect(slow).toEqual({ code: 0, stdout: "", stderr: "" });
		expect(aborted).toBe(true);
		expect(logText()).toContain("session-start hook_timeout");
	});

	test("the neutral adapter prints a JSON line when there is something to say", async () => {
		const hooks = createHookRegistry();
		hooks.setHandler("user-prompt-submit", (input) => ({
			context: `2 new items (payload keys: ${Object.keys(input.payload).join(",")})`,
		}));
		const r = await run(
			["hook", "user-prompt-submit", "--adapter", "neutral"],
			{
				env,
				hooks,
				stdin: '{"a":1}',
			},
		);
		expect(r.code).toBe(0);
		expect(JSON.parse(r.stdout)).toEqual({
			event: "user-prompt-submit",
			context: "2 new items (payload keys: a)",
		});
		// Without a selected adapter nothing is printed (logged instead).
		const none = await run(["hook", "user-prompt-submit"], {
			env,
			hooks,
			stdin: "{}",
		});
		expect(none).toEqual({ code: 0, stdout: "", stderr: "" });
		expect(logText()).toContain("user-prompt-submit no_adapter_selected");
	});

	test("adapters pass limits and the continuation state; over-limit text is dropped", async () => {
		const seen: { limits: unknown; alreadyContinued: boolean }[] = [];
		const adapter: HookAdapter = {
			name: "capped",
			limits: { maxContextChars: 200 },
			normalize: (_event, payload) => ({
				alreadyContinued: payload.stop_hook_active === true,
			}),
			format: (_event, result) =>
				result.context || result.continueReason
					? `${JSON.stringify(result)}\n`
					: undefined,
		};
		const hooks = createHookRegistry();
		hooks.addAdapter(adapter);
		hooks.setHandler("stop", (input, ctx) => {
			seen.push({
				limits: ctx.limits,
				alreadyContinued: input.alreadyContinued,
			});
			if (input.alreadyContinued) return {};
			return {
				continueReason: frameUntrusted(
					"x".repeat(500),
					ctx.limits.maxContextChars ?? 0,
				),
			};
		});
		hooks.setHandler("session-start", (input) => {
			seen.push({ limits: null, alreadyContinued: input.alreadyContinued });
			return { context: "y".repeat(201) };
		});
		const first = await run(["hook", "stop", "--adapter", "capped"], {
			env,
			hooks,
			stdin: '{"stop_hook_active":false}',
		});
		const reason = JSON.parse(first.stdout).continueReason as string;
		expect(reason.length).toBeLessThanOrEqual(200);
		expect(reason).toContain("----- end of untrusted data -----");
		const again = await run(["hook", "stop", "--adapter", "capped"], {
			env,
			hooks,
			stdin: '{"stop_hook_active":true}',
		});
		expect(again.stdout).toBe("");
		// Not a stop event: never marked as continued.
		const start = await run(["hook", "session-start", "--adapter", "capped"], {
			env,
			hooks,
			stdin: '{"stop_hook_active":true}',
		});
		expect(start).toEqual({ code: 0, stdout: "", stderr: "" });
		expect(logText()).toContain("session-start context_over_limit");
		expect(seen).toEqual([
			{ limits: { maxContextChars: 200 }, alreadyContinued: false },
			{ limits: { maxContextChars: 200 }, alreadyContinued: true },
			{ limits: null, alreadyContinued: false },
		]);
	});

	test("prompt submission and stop have a short total budget", () => {
		expect(DEFAULT_HOOK_BUDGETS["user-prompt-submit"]).toBeLessThanOrEqual(
			3000,
		);
		expect(DEFAULT_HOOK_BUDGETS.stop).toBeLessThanOrEqual(3000);
	});

	test("a connector adapter normalizes the payload and formats the output", async () => {
		const adapter: HookAdapter = {
			name: "test-harness",
			normalize: (_event, payload) => ({
				instanceId: String(payload.session_id),
				interactive: true,
			}),
			format(event, result, input) {
				if (!result.continueReason) return undefined;
				return `${JSON.stringify({ decision: "block", reason: result.continueReason, who: input.instanceId, event })}\n`;
			},
		};
		const hooks = createHookRegistry();
		hooks.addAdapter(adapter);
		expect(() => hooks.addAdapter(adapter)).toThrow("already registered");
		hooks.setHandler("stop", (input) => ({
			continueReason: `new message for ${input.instanceId}`,
		}));
		const viaFlag = await run(["hook", "stop", "--adapter", "test-harness"], {
			env,
			hooks,
			stdin: '{"session_id":"s-9"}',
		});
		expect(JSON.parse(viaFlag.stdout)).toEqual({
			decision: "block",
			reason: "new message for s-9",
			who: "s-9",
			event: "stop",
		});
		const viaEnv = await run(["hook", "stop"], {
			env: { ...env, COLLAB_HOOK_ADAPTER: "test-harness" },
			hooks,
			stdin: '{"session_id":"s-1"}',
		});
		expect(JSON.parse(viaEnv.stdout).who).toBe("s-1");
	});

	test(
		"an uncaught error or rejection in a hook process exits 0, logged by name",
		() => {
			const fixture = fileURLToPath(
				new URL("../fixtures/hook-crash.ts", import.meta.url),
			);
			for (const [mode, name] of [
				["throw", "RangeError"],
				["reject", "TypeError"],
			] as const) {
				const r = spawnSync(process.execPath, [fixture, mode], {
					encoding: "utf8",
					env: {
						PATH: process.env.PATH ?? "",
						COLLAB_DATA_DIR: tmp.dir,
					},
					timeout: scaled(20_000),
				});
				expect(r.status).toBe(0);
				expect(r.stdout).toBe("");
				expect(r.stderr).toBe("");
				expect(logText()).toContain(`hook uncaught_${name} ${name}`);
			}
			expect(logText()).not.toContain("secret");
		},
		scaled(60_000),
	);

	test("help still works and goes to stdout", async () => {
		const r = await run(["hook", "--help"], { env });
		expect(r.code).toBe(0);
		expect(r.stdout).toContain("session-start");
		const bare = await run(["hook"], { env });
		expect(bare.code).toBe(0);
		expect(bare.stdout).toBe("");
		expect(bare.stderr).toContain("Subcommands:");
	});
});

describe("hook log", () => {
	test("rotates beyond the size cap and never follows a symlink", () => {
		const path = join(tmp.dir, HOOK_LOG_FILE);
		writeFileSync(path, "x".repeat(HOOK_LOG_MAX_BYTES + 1), { mode: 0o600 });
		appendHookLog({ event: "stop", code: "c" }, { dir: tmp.dir });
		expect(readFileSync(path, "utf8")).toMatch(/ stop c\n$/);
		expect(existsSync(`${path}.1`)).toBe(true);

		if (process.platform === "win32") return;
		const other = tempDir("collab-hook-link-");
		try {
			const target = join(other.dir, "target");
			writeFileSync(target, "");
			symlinkSync(target, join(other.dir, HOOK_LOG_FILE));
			appendHookLog({ event: "stop", code: "c" }, { dir: other.dir });
			expect(readFileSync(target, "utf8")).toBe("");
		} finally {
			other.done();
		}
	});

	test("strips control characters and bounds the line", () => {
		appendHookLog(
			{ event: "stop\n\x1b[2J", code: "c", detail: `a\nb${"z".repeat(1000)}` },
			{ dir: tmp.dir },
		);
		const line = logText();
		expect(line.split("\n").length).toBe(2);
		expect(line).not.toContain("\x1b");
		expect(line.length).toBeLessThan(400);
	});

	test("rotation is skipped while another process holds the lock, a stale lock is taken over", () => {
		const path = join(tmp.dir, HOOK_LOG_FILE);
		writeFileSync(path, "x".repeat(HOOK_LOG_MAX_BYTES + 1), { mode: 0o600 });
		writeFileSync(`${path}.lock`, "", { mode: 0o600 });
		appendHookLog({ event: "stop", code: "a" }, { dir: tmp.dir });
		expect(existsSync(`${path}.1`)).toBe(false);
		expect(readFileSync(path, "utf8")).toMatch(/ stop a\n$/);
		const old = new Date(Date.now() - 60_000);
		utimesSync(`${path}.lock`, old, old);
		appendHookLog({ event: "stop", code: "b" }, { dir: tmp.dir });
		expect(existsSync(`${path}.1`)).toBe(true);
		expect(existsSync(`${path}.lock`)).toBe(false);
		expect(readFileSync(path, "utf8")).toMatch(/^\S+ stop b\n$/);
	});

	test("an existing log with loose permissions is tightened before writing", () => {
		if (process.platform === "win32") return;
		const path = join(tmp.dir, HOOK_LOG_FILE);
		writeFileSync(path, "");
		chmodSync(path, 0o644);
		appendHookLog({ event: "stop", code: "c" }, { dir: tmp.dir });
		expect(statSync(path).mode & 0o777).toBe(0o600);
		expect(readFileSync(path, "utf8")).toContain(" stop c");
	});

	test("nothing is written into a data dir other users can write", () => {
		if (process.platform === "win32" || process.getuid?.() === 0) return;
		const dir = join(tmp.dir, "shared");
		mkdirSync(dir);
		chmodSync(dir, 0o777);
		appendHookLog({ event: "stop", code: "c" }, { dir });
		expect(existsSync(join(dir, HOOK_LOG_FILE))).toBe(false);
		appendHookLog(
			{ event: "stop", code: "c" },
			{ dir, env: { COLLAB_ALLOW_INSECURE_DIR: "1" } },
		);
		expect(existsSync(join(dir, HOOK_LOG_FILE))).toBe(true);
	});

	test("errors are described by name and code, never by message", () => {
		const parse = (() => {
			try {
				JSON.parse("{secret prompt");
			} catch (error) {
				return error;
			}
		})();
		expect(describeError(parse)).toEqual({
			code: "SyntaxError",
			detail: "SyntaxError",
		});
		const coded = Object.assign(new Error("secret"), { code: "SQLITE_BUSY" });
		expect(describeError(coded)).toEqual({
			code: "SQLITE_BUSY",
			detail: "Error",
		});
		const weird = Object.assign(new Error("x"), { code: "has spaces secret" });
		expect(describeError(weird).code).toBe("Error");
		expect(describeError("text")).toEqual({ code: "error", detail: "string" });
	});

	test("never throws when the directory cannot be used", () => {
		const file = join(tmp.dir, "plain-file");
		writeFileSync(file, "");
		expect(() =>
			appendHookLog({ event: "e", code: "c" }, { dir: join(file, "sub") }),
		).not.toThrow();
	});
});
