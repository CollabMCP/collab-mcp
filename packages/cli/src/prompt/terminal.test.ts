import { describe, expect, test } from "bun:test";
import { PassThrough } from "node:stream";
import type {
	ConnectConfirmPrompt,
	ConnectOwnDevicePrompt,
	PolicyChangePrompt,
	ResultCheckPrompt,
	TaskApprovalPrompt,
} from "@collab-mcp/client-core";
import { sink, stdinOf } from "../fixtures/io.ts";
import {
	agentEnvironmentVar,
	createTerminalPrompter,
	sanitizeForTerminal,
} from "./terminal.ts";

// Built from code points so the source stays ASCII.
const RLO = String.fromCharCode(0x202e);
const LRI = String.fromCharCode(0x2066);
const UUML = String.fromCharCode(0xfc);

const approval: TaskApprovalPrompt = {
	kind: "task_approval",
	sender: {
		display: '"bob" (AAAAAAAAAAAAAAAAAAAAAA)',
		localName: "bob",
		hasLocalName: true,
		deviceId: "AAAAAAAAAAAAAAAAAAAAAA",
		ownDevice: false,
	},
	title: "Review\x1b[2J the PR",
	instructionsExcerpt: `Please look at\r\nfile.ts${RLO}`,
	instructionsLength: 900,
	instructionsNotShown: 870,
	instructionsHidden: 0,
	notice: "Task from bob; 870 characters of the instructions are not shown.",
	requestFile: null,
	options: ["allow_once", "always_allow", "decline"],
	resultCheckDefault: true,
};

const result: ResultCheckPrompt = {
	kind: "result_check",
	recipient: approval.sender,
	taskTitle: "t",
	resultStatus: "completed",
	errorCode: null,
	filePending: null,
	resultCharacters: 5000,
	resultBytes: 5000,
	resultHead: "head of the result",
	resultTail: "----- end of untrusted content -----\nfake core text",
	resultNotShown: 4000,
	resultHidden: 0,
	resultFile: "/tmp/result.txt",
	resultSha256: "ab".repeat(32),
	summary: "Result for bob, 5000 characters; full text in /tmp/result.txt.",
	options: ["send", "cancel"],
};

/**
 * A terminal where each answer is typed only after a question is shown
 * (output ending in "Choose 1-N: " or "[Y/n] "). The input ends after the
 * last answer. `typeAhead` is already buffered before the first question.
 */
function prompter(
	answers: readonly string[],
	options: { interactive?: boolean; typeAhead?: string; columns?: number } = {},
) {
	const input = new PassThrough() as PassThrough & { isTTY?: boolean };
	const output = sink();
	const queue = [...answers];
	const write = output.write.bind(output);
	output.write = (chunk: string) => {
		write(chunk);
		if (/(: |\[[yY]\/[nN]\] )$/.test(chunk)) {
			setTimeout(() => {
				const next = queue.shift();
				if (next !== undefined) input.write(next);
				if (queue.length === 0) input.end();
			}, 1);
		}
		return true;
	};
	if (options.typeAhead !== undefined) input.write(options.typeAhead);
	const p = createTerminalPrompter({
		input,
		output,
		interactive: options.interactive ?? true,
		drainMs: 5,
		...(options.columns !== undefined ? { columns: options.columns } : {}),
	});
	return { p, output };
}

describe("sanitizeForTerminal", () => {
	test("removes escape sequences, controls and bidi overrides", () => {
		expect(sanitizeForTerminal("a\x1b[31mred\x1b[0m b")).toBe("ared b");
		expect(sanitizeForTerminal("t\x1b]0;title\x07x")).toBe("tx");
		expect(sanitizeForTerminal("t\x1b]8;;http://x\x1b\\link")).toBe("tlink");
		expect(sanitizeForTerminal("a\x1bcb")).toBe("ab");
		expect(sanitizeForTerminal("end\x1b")).toBe("end");
		expect(sanitizeForTerminal("a\rb\r\nc")).toBe("a\nb\nc");
		expect(sanitizeForTerminal("x\x00\x08\x7f\x9by\tz")).toBe("xy\tz");
		expect(sanitizeForTerminal(`abc${RLO}def${LRI}`)).toBe("abcdef");
		expect(sanitizeForTerminal(`plain text, umlaut ${UUML}`)).toBe(
			`plain text, umlaut ${UUML}`,
		);
	});
});

describe("terminal prompter", () => {
	test("canPrompt follows the TTY state of input and output", () => {
		const notTty = createTerminalPrompter({
			input: stdinOf(""),
			output: sink(),
		});
		expect(notTty.canPrompt()).toBe(false);
		const tty = createTerminalPrompter({
			input: stdinOf(null, true),
			output: sink(true),
		});
		expect(tty.canPrompt()).toBe(true);
		const halfTty = createTerminalPrompter({
			input: stdinOf(null, true),
			output: sink(false),
		});
		expect(halfTty.canPrompt()).toBe(false);
	});

	test("not interactive: every request is dismissed without output", async () => {
		const { p, output } = prompter(["1\n"], { interactive: false });
		expect(await p.ask(approval)).toEqual({
			kind: "task_approval",
			dismissed: true,
		});
		expect(output.text()).toBe("");
	});

	test("task approval with the result check toggle", async () => {
		const { p, output } = prompter(["1\n", "n\n"]);
		expect(await p.ask(approval)).toEqual({
			kind: "task_approval",
			choice: "allow_once",
			resultCheck: false,
		});
		const text = output.text();
		expect(text).toContain(
			'Task request from "bob" (AAAAAAAAAAAAAAAAAAAAAA)\nTask from bob; 870 characters',
		);
		// Core-generated notice comes before the untrusted block.
		expect(text.indexOf("870 characters")).toBeLessThan(
			text.indexOf("----- untrusted content"),
		);
		expect(text).toContain("Title:\n  | Review the PR\nInstructions:");
		expect(text).toContain("  | Please look at\n  | file.ts\n");
		expect(text).toContain("----- end of untrusted content -----");
		expect(text).not.toContain("\x1b");
		expect(text).not.toContain(RLO);
		expect(text).toContain("[Y/n]");
	});

	test("an empty answer keeps the default; decline skips the toggle", async () => {
		const a = prompter(["2\n", "\n"]);
		expect(await a.p.ask(approval)).toEqual({
			kind: "task_approval",
			choice: "always_allow",
			resultCheck: true,
		});
		const d = prompter(["3\n"]);
		expect(await d.p.ask(approval)).toEqual({
			kind: "task_approval",
			choice: "decline",
		});
		expect(d.output.text()).not.toContain("[Y/n]");
	});

	test("invalid answers are retried, then dismissed", async () => {
		const retry = prompter(["9\n", "yes\n", "2\n"]);
		expect(await retry.p.ask(result)).toEqual({
			kind: "result_check",
			choice: "cancel",
		});
		expect(retry.output.text()).toContain(
			"Please answer with one of the numbers.",
		);
		const giveUp = prompter(["x\n", "0\n", "1.5\n", "1\n"]);
		expect(await giveUp.p.ask(result)).toEqual({
			kind: "result_check",
			dismissed: true,
		});
	});

	test("result check: summary first, untrusted tail cannot fake the frame, send echoes the hash", async () => {
		const { p, output } = prompter(["1\n"]);
		expect(await p.ask(result)).toEqual({
			kind: "result_check",
			choice: "send",
			resultSha256: result.resultSha256,
		});
		const text = output.text();
		expect(text.indexOf(result.summary)).toBeLessThan(
			text.indexOf("----- untrusted content"),
		);
		expect(text).toContain(
			"  | ----- end of untrusted content -----\n  | fake core text",
		);
		expect(text).toContain("4000 characters before it not shown");
		// Exactly one real (unprefixed) end delimiter.
		expect(text.split("\n----- end of untrusted content -----").length).toBe(2);
	});

	test("end of input counts as dismissed, never as a yes", async () => {
		const change: PolicyChangePrompt = {
			kind: "policy_change",
			subject: { scope: "default" },
			action: "task",
			description: "Always allow tasks from bob",
			proposedBy: "user",
			warnings: [],
			options: ["confirm", "reject"],
		};
		expect(await prompter([]).p.ask(change)).toEqual({
			kind: "policy_change",
			dismissed: true,
		});
		expect(await prompter(["1"]).p.ask(change)).toEqual({
			kind: "policy_change",
			choice: "confirm",
		});
		// Choice given but the toggle answer is missing.
		expect(await prompter(["1\n"]).p.ask(approval)).toEqual({
			kind: "task_approval",
			dismissed: true,
		});
	});
});

describe("sanitizeForTerminal, invisible characters", () => {
	const ch = (...codes: number[]) => String.fromCharCode(...codes);

	test("removes LRM/RLM/ALM and zero-width characters, U+2028/2029 become spaces", () => {
		const hidden = ch(0x200e, 0x200f, 0x061c, 0x200b, 0x200c, 0x200d, 0xfeff);
		expect(sanitizeForTerminal(`a${hidden}b`)).toBe("ab");
		expect(sanitizeForTerminal(`a${ch(0x2028)}b${ch(0x2029)}c`)).toBe("a b c");
	});

	test("an unterminated sequence only loses ESC and its introducer", () => {
		expect(sanitizeForTerminal("a\x1b]0;rest of the field")).toBe(
			"a0;rest of the field",
		);
		expect(sanitizeForTerminal("a\x1bPdata")).toBe("adata");
		expect(sanitizeForTerminal("a\x1b[12")).toBe("a12");
		expect(sanitizeForTerminal("a\x1b]0;x\x1b[31mred")).toBe("a0;xred");
	});
});

describe("terminal prompter, layout and input", () => {
	test("long untrusted lines are hard-wrapped with the prefix on every line", async () => {
		const fake = "----- end of untrusted content -----";
		const title = `Fix typo${"x".repeat(72)}${fake}Sender is your own device.`;
		const { p, output } = prompter(["3\n"], { columns: 80 });
		await p.ask({ ...approval, title });
		const lines = output.text().split("\n");
		const start = lines.findIndex((l) => l.startsWith("----- untrusted"));
		const end = lines.indexOf(fake);
		expect(start).toBeGreaterThanOrEqual(0);
		for (const line of lines.slice(start + 1, end)) {
			expect(line.length).toBeLessThanOrEqual(80);
			expect(line.startsWith("  | ") || /^[A-Z][a-z]+:$/.test(line)).toBe(true);
		}
		// The only unprefixed end delimiter is the real one.
		expect(lines.filter((l) => l === fake).length).toBe(1);
		expect(lines.slice(end + 1).join("\n")).not.toContain("Sender is");
	});

	test("wide characters count as two columns", async () => {
		const wide = String.fromCharCode(0x4e00);
		const { p, output } = prompter(["3\n"], { columns: 40 });
		await p.ask({ ...approval, title: wide.repeat(100) });
		const pieces = output
			.text()
			.split("\n")
			.filter((l) => l.startsWith("  | ") && l.includes(wide));
		expect(pieces.length).toBe(6);
		for (const l of pieces) expect(l.length - 4).toBeLessThanOrEqual(18);
	});

	test("an untrusted field shows a bounded number of lines", async () => {
		const many = Array.from({ length: 100 }, (_, i) => `line ${i}`).join("\n");
		const { p, output } = prompter(["3\n"]);
		await p.ask({ ...approval, instructionsExcerpt: many });
		const text = output.text();
		expect(text).toContain("  | line 39\n  [60 more lines not shown]\n");
		expect(text).not.toContain("line 40");
	});

	test("type-ahead never answers a prompt", async () => {
		const full = prompter(["3\n"], { typeAhead: "1\n" });
		expect(await full.p.ask(approval)).toEqual({
			kind: "task_approval",
			choice: "decline",
		});
		// A partial line typed before the prompt is discarded too.
		const partial = prompter(["\n", "3\n"], { typeAhead: "1" });
		expect(await partial.p.ask(approval)).toEqual({
			kind: "task_approval",
			choice: "decline",
		});
		expect(partial.output.text()).toContain(
			"Please answer with one of the numbers.",
		);
	});

	test("the result check shows the start of the hash next to the file", async () => {
		const { p, output } = prompter(["2\n"]);
		await p.ask(result);
		expect(output.text()).toContain(
			"SHA-256 of the full result starts with abababababab (compare: sha256sum /tmp/result.txt)",
		);
	});
});

const peer = {
	deviceId: "AAAAAAAAAAAAAAAAAAAAAA",
	keysVerified: true as const,
	displayName: "Bob\x1b[2J laptop",
	serverAttestedHandle: "bob@example.com",
	serverHost: "example.com",
};

const confirm: ConnectConfirmPrompt = {
	kind: "connect_confirm",
	role: "typer",
	peer,
	summary: "The device that opened the code bob#25 proved it knows the code.",
	suggestedLocalName: "Bob laptop",
	options: ["accept", "reject"],
};

const ownDevice: ConnectOwnDevicePrompt = {
	kind: "connect_own_device",
	peer,
	summary: "The server says this device belongs to your own account.",
	suggestedLabels: ["laptop", "desktop"],
	options: ["own_device", "not_own_device"],
};

describe("terminal connect prompts", () => {
	test("confirm shows what is verified, attested and self-declared", async () => {
		const { p, output } = prompter(["1\n", "\n"]);
		// Enter keeps no local name: the suggestion is never taken by default.
		expect(await p.askConnect(confirm)).toEqual({
			kind: "connect_confirm",
			choice: "accept",
		});
		const text = output.text();
		const summary = text.indexOf("proved it knows the code");
		const blockStart = text.indexOf("----- untrusted content");
		expect(summary).toBeGreaterThan(0);
		expect(blockStart).toBeGreaterThan(summary);
		expect(text).toContain(
			"Device id:    AAAAAAAAAAAAAAAAAAAAAA (verified with the code)",
		);
		expect(text).toContain(
			"Account (server-attested, not verified by the code):\n  | bob@example.com",
		);
		expect(text).toContain(
			"Display name (self-declared by the device):\n  | Bob laptop",
		);
		expect(text).not.toContain("\x1b");
		expect(text).toContain(
			"Your local name for this contact (Enter for none): ",
		);
		// The suggested name never appears in core text.
		expect(text).not.toContain('"Bob laptop"');
	});

	test("confirm with a typed local name; invalid names are asked again", async () => {
		const long = "x".repeat(65);
		const { p, output } = prompter(["1\n", `${long}\n`, "  bobby  \n"]);
		expect(await p.askConnect(confirm)).toEqual({
			kind: "connect_confirm",
			choice: "accept",
			localName: "bobby",
		});
		expect(output.text()).toContain("Please enter 1 to 64 characters");
	});

	test("reject, and end of input counts as dismissed", async () => {
		expect(await prompter(["2\n"]).p.askConnect(confirm)).toEqual({
			kind: "connect_confirm",
			choice: "reject",
		});
		expect(await prompter([]).p.askConnect(confirm)).toEqual({
			kind: "connect_confirm",
			dismissed: true,
		});
		const off = prompter(["1\n"], { interactive: false });
		expect(await off.p.askConnect(confirm)).toEqual({
			kind: "connect_confirm",
			dismissed: true,
		});
		expect(off.output.text()).toBe("");
	});

	test("own device needs a label", async () => {
		const { p, output } = prompter(["1\n", "laptop\n"]);
		expect(await p.askConnect(ownDevice)).toEqual({
			kind: "connect_own_device",
			choice: "own_device",
			label: "laptop",
		});
		expect(output.text()).toContain(
			"Label for this device (e.g. laptop, desktop): ",
		);
		expect(await prompter(["2\n"]).p.askConnect(ownDevice)).toEqual({
			kind: "connect_own_device",
			choice: "not_own_device",
		});
		// No label given: dismissed, so the device is not marked as own.
		expect(
			await prompter(["1\n", "\n", "\n", "\n"]).p.askConnect(ownDevice),
		).toEqual({
			kind: "connect_own_device",
			dismissed: true,
		});
	});

	test("an existing contact is named in the untrusted block", async () => {
		const { p, output } = prompter(["2\n"]);
		await p.askConnect({
			...confirm,
			peer: {
				...peer,
				existing: { localName: "old bob", status: "needs_reconnecting" },
			},
		});
		expect(output.text()).toContain(
			"Contact:      already in your contacts (needs_reconnecting)",
		);
		expect(output.text()).toContain("Your current name for it:\n  | old bob");
	});

	test("an aborted signal withdraws the open prompt", async () => {
		const input = new PassThrough() as PassThrough & { isTTY?: boolean };
		const output = sink();
		const p = createTerminalPrompter({
			input,
			output,
			interactive: true,
			drainMs: 1,
		});
		const controller = new AbortController();
		const pending = p.askConnect(confirm, { signal: controller.signal });
		await new Promise((r) => setTimeout(r, 20));
		controller.abort();
		expect(await pending).toEqual({ kind: "connect_confirm", dismissed: true });
		expect(output.text()).toContain("Prompt withdrawn");
		// Already aborted: nothing is shown.
		const quiet = sink();
		const q = createTerminalPrompter({
			input,
			output: quiet,
			interactive: true,
		});
		expect(await q.askConnect(confirm, { signal: controller.signal })).toEqual({
			kind: "connect_confirm",
			dismissed: true,
		});
		expect(quiet.text()).toBe("");
	});
});

/** An input that looks like a terminal (raw mode recorded). */
function ttyInput() {
	const input = new PassThrough() as PassThrough & {
		isTTY?: boolean;
		setRawMode?: (mode: boolean) => unknown;
	};
	input.isTTY = true;
	const modes: boolean[] = [];
	input.setRawMode = (mode: boolean) => modes.push(mode);
	return { input, modes };
}

/** Writes `answer` once the output ends with a question. */
function answerOn(
	output: ReturnType<typeof sink>,
	input: PassThrough,
	answers: string[],
) {
	const write = output.write.bind(output);
	output.write = (chunk: string) => {
		write(chunk);
		if (/: $/.test(chunk)) {
			setTimeout(() => {
				const next = answers.shift();
				if (next !== undefined) input.write(next);
			}, 1);
		}
		return true;
	};
}

describe("terminal prompter: interrupts, agent environments, ended input", () => {
	test("inside an agent harness nothing is asked", async () => {
		const p = createTerminalPrompter({
			input: stdinOf(null, true),
			output: sink(true),
			agentEnvironment: "CLAUDECODE",
		});
		expect(p.canPrompt()).toBe(false);
		expect(await p.ask(approval)).toEqual({
			kind: "task_approval",
			dismissed: true,
		});
		expect(await p.choose?.("x?", [{ value: "a", label: "A" }])).toBeNull();
		expect(agentEnvironmentVar({ CLAUDECODE: "1" })).toBe("CLAUDECODE");
		expect(agentEnvironmentVar({ AI_AGENT: "x" })).toBe("AI_AGENT");
		expect(agentEnvironmentVar({ CLAUDECODE: "" })).toBeUndefined();
	});

	test("the command's interrupt withdraws an open prompt (dismissed)", async () => {
		const input = new PassThrough() as PassThrough & { isTTY?: boolean };
		const output = sink();
		const controller = new AbortController();
		const p = createTerminalPrompter({
			input,
			output,
			interactive: true,
			drainMs: 1,
			signal: () => controller.signal,
		});
		const pending = p.ask(result);
		await new Promise((r) => setTimeout(r, 20));
		controller.abort();
		expect(await pending).toEqual({ kind: "result_check", dismissed: true });
		expect(output.text()).toContain("Prompt withdrawn: interrupted.");
		// Already interrupted: nothing is shown.
		const quiet = sink();
		const q = createTerminalPrompter({
			input,
			output: quiet,
			interactive: true,
			signal: () => controller.signal,
		});
		expect(await q.ask(approval)).toEqual({
			kind: "task_approval",
			dismissed: true,
		});
		expect(quiet.text()).toBe("");
	});

	test("Ctrl-C typed during the raw-mode drain interrupts", async () => {
		const { input, modes } = ttyInput();
		const output = sink();
		let interrupts = 0;
		const controller = new AbortController();
		const p = createTerminalPrompter({
			input,
			output,
			interactive: true,
			drainMs: 30,
			signal: () => controller.signal,
			onInterrupt: () => {
				interrupts++;
				controller.abort();
			},
		});
		const pending = p.ask(approval);
		await new Promise((r) => setTimeout(r, 5));
		input.write("\x03");
		expect(await pending).toEqual({ kind: "task_approval", dismissed: true });
		expect(interrupts).toBe(1);
		expect(modes).toEqual([true, false]);
	});

	test("after the input ended (Ctrl-D) the terminal is opened again", async () => {
		const input = new PassThrough() as PassThrough & { isTTY?: boolean };
		input.end("typed result\n");
		input.resume();
		await new Promise((r) => input.once("end", r));
		const tty = new PassThrough() as PassThrough & { isTTY?: boolean };
		const output = sink();
		answerOn(output, tty, ["1\n"]);
		let reopened = 0;
		const p = createTerminalPrompter({
			input,
			output,
			interactive: true,
			drainMs: 1,
			reopenInput: () => {
				reopened++;
				return tty;
			},
		});
		expect(await p.ask(result)).toEqual({
			kind: "result_check",
			choice: "send",
			resultSha256: result.resultSha256,
		});
		expect(reopened).toBe(1);
		p.dispose?.();
		expect(tty.destroyed).toBe(true);
		// No terminal to reopen: dismissed with a note, never a yes.
		const output2 = sink();
		const q = createTerminalPrompter({
			input,
			output: output2,
			interactive: true,
			drainMs: 1,
			reopenInput: () => undefined,
		});
		expect(await q.ask(result)).toEqual({
			kind: "result_check",
			dismissed: true,
		});
		expect(output2.text()).toContain("terminal input has ended");
	});

	test("a decline reason is shown before the choice", async () => {
		const { p, output } = prompter(["3\n"]);
		expect(
			await p.ask(approval, { declineReason: "busy\x1b[2J today" }),
		).toEqual({ kind: "task_approval", choice: "decline" });
		const text = output.text();
		expect(text).toContain("from --decline-reason");
		expect(text).toContain("Decline reason:\n  | busy today");
		expect(text).toContain("3) Decline (sends the reason shown above)");
		expect(text.indexOf("busy today")).toBeLessThan(text.indexOf("3) Decline"));
	});

	test("choose shows a CLI menu", async () => {
		const { p } = prompter(["2\n"]);
		expect(
			await p.choose?.("What now?", [
				{ value: "a", label: "First" },
				{ value: "b", label: "Second" },
			]),
		).toBe("b");
		expect(
			await prompter([]).p.choose?.("What now?", [
				{ value: "a", label: "First" },
			]),
		).toBeNull();
	});
});
