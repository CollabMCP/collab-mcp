import { readFileSync, statSync } from "node:fs";
import {
	contentRetentionMs,
	createTaskEngine,
	type FinishResult,
	isFinalStatus,
	type OpenTaskResult,
	type SentTask,
	type TaskEngine,
	type TaskEngineEvent,
	TaskError,
	type TaskHandle,
	type TaskRecord,
	type UserPrompter,
	type WithheldReason,
} from "@collab-mcp/client-core";
import { isUuidV7, MAX_RESULT_OUTPUT_BYTES } from "@collab-mcp/protocol";
import type { CliContext, Command, ParsedInput } from "../command.ts";
import { toCliError } from "../device.ts";
import { CliError, EXIT, UsageError } from "../errors.ts";
import { toJsonLine } from "../output.ts";
import {
	agentEnvironmentVar,
	type CliPromptContext,
	sanitizeForTerminal,
	untrustedBlock,
} from "../prompt/terminal.ts";
import {
	fitLine,
	formatTime,
	peerJson,
	peerLabel,
	quoted,
	taskDetailLines,
	taskJson,
	taskLine,
} from "../render.ts";
import {
	abortable,
	type CliSession,
	goOnline,
	interrupted,
	isLoggedIn,
	promptRefusal,
	resolveContact,
	settle,
	withCliSession,
} from "../session.ts";
import { optionalId } from "./send.ts";

/** How long `tasks open` waits for a task request that has not arrived yet. */
const OPEN_WAIT_MS = 10_000;

/**
 * Runs `fn` with a session and a task engine on it. `promptContext` is added
 * to every core prompt the engine shows (e.g. the decline reason).
 */
function withEngine<T>(
	ctx: CliContext,
	fn: (cs: CliSession, engine: TaskEngine) => Promise<T>,
	promptContext?: CliPromptContext,
	options: { acceptsUnattendedTasks?: boolean } = {},
): Promise<T> {
	return withCliSession(ctx, async (cs) => {
		const prompter: UserPrompter = promptContext
			? {
					canPrompt: () => cs.prompter.canPrompt(),
					ask: (request) => cs.prompter.ask(request, promptContext),
				}
			: cs.prompter;
		const engine = createTaskEngine({
			session: cs.session,
			store: cs.store,
			prompter,
			contentRetentionMs: contentRetentionMs(ctx.env),
			...(options.acceptsUnattendedTasks
				? { acceptsUnattendedTasks: true }
				: {}),
		});
		try {
			return await fn(cs, engine);
		} finally {
			engine.close();
		}
	});
}

/** Online + queued items + task log up to date (unless offline or logged out). */
async function syncTasks(
	ctx: CliContext,
	cs: CliSession,
	engine: TaskEngine,
	offline: boolean,
): Promise<void> {
	if (!offline) {
		if (isLoggedIn(cs)) {
			await goOnline(ctx, cs);
			await settle(cs, ctx.signal);
			if (ctx.signal.aborted) throw interrupted();
		} else {
			ctx.out.warn("collab: not logged in; showing the local task log only");
		}
	}
	engine.sync();
}

function taskIdArg(value: string | undefined): string {
	if (value === undefined || !isUuidV7(value)) {
		throw new UsageError(`"${value ?? ""}" is not a task id`);
	}
	return value;
}

function findTask(engine: TaskEngine, taskId: string): TaskRecord {
	const task = engine.getTask(taskId);
	if (!task) {
		throw new CliError("task_not_found", `no task ${taskId} on this device`);
	}
	return task;
}

/** Text of a task engine event (core-generated line plus untrusted content). */
function eventLines(
	ctx: CliContext,
	cs: CliSession,
	e: TaskEngineEvent,
): string[] {
	const book = cs.session.contacts;
	if (e.type === "warning")
		return [`warning: ${sanitizeForTerminal(e.message)}`];
	if (e.type === "closed") return [];
	const t = e.task;
	const what =
		e.type === "status"
			? `status ${t.status}`
			: e.type === "result"
				? `result (${e.status}${e.late ? ", late" : ""})`
				: e.type;
	const head = `[task ${t.taskId}] ${what}  ${t.direction === "out" ? "to" : "from"} ${peerLabel(book, t.peerDeviceId)}`;
	const origin = `from ${peerLabel(book, t.peerDeviceId)}`;
	const cols = ctx.io.stdout.columns ?? 80;
	switch (e.type) {
		case "progress":
			return [
				head,
				...untrustedBlock(origin, [["Progress", e.untrusted.note]], cols, 20),
			];
		case "input_required":
			return [
				head,
				...untrustedBlock(
					origin,
					[["Question", e.untrusted.question]],
					cols,
					40,
				),
				`Answer with: collab tasks answer ${t.taskId} <text>`,
			];
		case "declined":
			return [
				head,
				...(e.untrusted.reason
					? untrustedBlock(origin, [["Reason", e.untrusted.reason]], cols, 5)
					: []),
			];
		case "result": {
			const parts: [string, string][] = [];
			const r = e.untrusted;
			if (r.errorCode) parts.push(["Error code", r.errorCode]);
			parts.push(["Output", r.output]);
			if (r.filePending) {
				parts.push([
					"File announced (not transferred)",
					`${r.filePending.name} (${r.filePending.size} bytes)`,
				]);
			}
			return [head, ...untrustedBlock(origin, parts, cols, 200)];
		}
		default:
			return [head];
	}
}

function eventJson(cs: CliSession, e: TaskEngineEvent) {
	if (e.type === "warning") return { type: "warning", message: e.message };
	if (e.type === "closed") return { type: "closed" };
	const { task, ...rest } = e;
	return { ...rest, task: taskJson(cs.session.contacts, task) };
}

function printEvent(ctx: CliContext, cs: CliSession, e: TaskEngineEvent) {
	if (ctx.json)
		ctx.out.raw(toJsonLine({ type: "task_event", event: eventJson(cs, e) }));
	else ctx.out.raw(`${eventLines(ctx, cs, e).join("\n")}\n`);
}

// ---- list ----

const listFlags = [
	{
		name: "active",
		type: "boolean",
		description: "Only tasks that are not finished",
	},
	{
		name: "offline",
		type: "boolean",
		description: "Do not connect; show the local task log",
	},
	{
		name: "limit",
		type: "int",
		min: 1,
		max: 1000,
		valueName: "n",
		description: "At most this many tasks (default 50)",
	},
] as const;

async function runList(ctx: CliContext, input: ParsedInput): Promise<number> {
	return withEngine(ctx, async (cs, engine) => {
		await syncTasks(ctx, cs, engine, input.flags.offline === true);
		const tasks = engine.listTasks({
			...(input.flags.active === true ? { active: true } : {}),
			limit: (input.flags.limit as number | undefined) ?? 50,
		});
		const book = cs.session.contacts;
		ctx.out.result({ tasks: tasks.map((t) => taskJson(book, t)) }, () =>
			tasks.length
				? tasks.map((t) => fitLine(ctx, taskLine(book, t)))
				: "No tasks.",
		);
		return 0;
	});
}

const listCommand: Command = {
	name: "list",
	summary: "List sent and received tasks",
	flags: listFlags,
	run: runList,
};

// ---- send ----

/** Waits until the task is final, printing every event (JSON lines with --json). */
async function follow(
	ctx: CliContext,
	cs: CliSession,
	engine: TaskEngine,
	taskId: string,
): Promise<TaskRecord> {
	let resolveDone: () => void = () => {};
	const done = new Promise<void>((r) => {
		resolveDone = r;
	});
	const off = engine.subscribe((e) => {
		if (e.type === "closed") return;
		if (e.type !== "warning" && e.task.taskId !== taskId) return;
		printEvent(ctx, cs, e);
		if (e.type !== "warning" && isFinalStatus(e.task.status)) resolveDone();
	});
	try {
		const now = engine.getTask(taskId, { direction: "out" });
		if (!now || !isFinalStatus(now.status)) {
			await abortable(done, ctx.signal);
		}
	} finally {
		off();
	}
	return findTask(engine, taskId);
}

/**
 * A failed `tasks send`. After a send timeout or a lost connection the
 * server may hold the request: `send_unknown` with the task id to retry
 * with (as fields of the JSON error too).
 */
function sendTaskError(
	engine: TaskEngine,
	to: string,
	error: unknown,
	retryOf: string | undefined,
): unknown {
	const unknown =
		error instanceof TaskError &&
		error.code === "server_error" &&
		(error.reason === "send_timeout" || error.reason === "connection_lost");
	if (!unknown) return error;
	const task =
		retryOf !== undefined
			? engine.getTask(retryOf, { direction: "out", peerDeviceId: to })
			: engine.listTasks({ direction: "out", peerDeviceId: to, limit: 1 })[0];
	if (task?.status !== "send_failed") return error;
	return new CliError(
		"send_unknown",
		`the server did not confirm the task; it may or may not have arrived. Retry safely with the same command plus --task-id ${task.taskId} (the task never runs twice)`,
		EXIT.error,
		{
			taskId: task.taskId,
			itemId: task.requestItemId,
			threadId: task.threadId,
			to,
		},
	);
}

const sendCommand: Command = {
	name: "send",
	summary: "Send a task to a contact",
	description: [
		'Example: collab tasks send bob --title "Run the tests" -- run bun test -x and report failures',
		'Words after "--" are never read as flags (use it when the instructions contain "-").',
		"The contact's device asks its user for approval unless its policy allows it.",
		"--wait stays connected and prints progress, questions and the result.",
		"When the server did not confirm the send, repeat the same command with",
		"--task-id <id> (printed with the error): the task is never run twice.",
	].join("\n"),
	flags: [
		{
			name: "title",
			type: "string",
			valueName: "text",
			description: "One-line task title (required)",
		},
		{
			name: "task-id",
			type: "string",
			valueName: "id",
			description:
				"Retry a send whose outcome was unknown: the same task with its task id",
		},
		{
			name: "live",
			type: "boolean",
			description: "Live only: fail when no instance of the contact is online",
		},
		{
			name: "thread",
			type: "string",
			valueName: "id",
			description: "Existing thread",
		},
		{
			name: "wait",
			type: "boolean",
			description: "Wait for the result and print events until then",
		},
	],
	args: [
		{ name: "contact", description: "Device id or name", required: true },
		{
			name: "instructions",
			description: "What to do",
			required: true,
			variadic: true,
		},
	],
	async run(ctx, input) {
		const [ref = "", ...words] = input.args;
		const title = input.flags.title;
		if (typeof title !== "string" || title.trim() === "") {
			throw new UsageError("--title is required");
		}
		const instructions = words.join(" ");
		if (instructions.trim() === "")
			throw new UsageError("the instructions are empty");
		const threadId = optionalId(input.flags.thread, "thread");
		const retryOf = optionalId(input.flags["task-id"], "task-id");
		return withEngine(ctx, async (cs, engine) => {
			const contact = resolveContact(cs.session.contacts, ref);
			await goOnline(ctx, cs);
			let sent: SentTask;
			try {
				sent = await engine.sendTask({
					to: contact.deviceId,
					title,
					instructions,
					deliveryClass: input.flags.live === true ? "live_only" : "durable",
					...(threadId !== undefined ? { threadId } : {}),
					...(retryOf !== undefined ? { taskId: retryOf } : {}),
				});
			} catch (error) {
				throw sendTaskError(engine, contact.deviceId, error, retryOf);
			}
			const book = cs.session.contacts;
			const summary = {
				taskId: sent.taskId,
				itemId: sent.itemId,
				threadId: sent.threadId,
				sendStatus: sent.sendStatus,
				to: peerJson(book, contact.deviceId),
			};
			if (input.flags.wait !== true) {
				ctx.out.result({ ...summary, task: taskJson(book, sent.task) }, () => [
					`Task sent to ${peerLabel(book, contact.deviceId)}: ${sent.sendStatus}.`,
					`task ${sent.taskId}`,
					`Follow it with "collab tasks show ${sent.taskId}".`,
				]);
				return 0;
			}
			if (!ctx.json) {
				ctx.out.info(
					`Task ${sent.taskId} sent to ${peerLabel(book, contact.deviceId)} (${sent.sendStatus}). Waiting for the result (Ctrl-C stops waiting; the task keeps running)...`,
				);
			}
			const final = await follow(ctx, cs, engine, sent.taskId);
			if (ctx.json) {
				ctx.out.raw(
					toJsonLine({ type: "task", ...summary, task: taskJson(book, final) }),
				);
			} else {
				ctx.out.info(`Task ${final.taskId} ended: ${final.status}.`);
			}
			return final.status === "completed" ? 0 : 1;
		});
	},
};

// ---- open (receiving side) ----

/** What every message about a given-up task says (the engine releases the lease). */
const GIVEN_UP =
	"the task was given up and ends as failed (lost) for the sender; it cannot be opened again";

function tooLarge(source: string, bytes: number): CliError {
	return new CliError(
		"output_too_large",
		`${source} has ${bytes} bytes; a result can have at most ${MAX_RESULT_OUTPUT_BYTES}`,
	);
}

/** Decodes result bytes: strict UTF-8, at most the inline result size. */
function decodeResult(bytes: Uint8Array, source: string): string {
	if (bytes.byteLength > MAX_RESULT_OUTPUT_BYTES) {
		throw tooLarge(source, bytes.byteLength);
	}
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} catch {
		throw new CliError("output_invalid", `${source} is not valid UTF-8`);
	}
}

/** Reads `--output-file <path>` (checked against the result size first). */
function readOutputFile(path: string): string {
	try {
		const size = statSync(path).size;
		if (size > MAX_RESULT_OUTPUT_BYTES) throw tooLarge("the output file", size);
		return decodeResult(readFileSync(path), "the output file");
	} catch (error) {
		if (error instanceof CliError) throw error;
		throw new CliError(
			"output_file",
			`could not read the output file: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

/**
 * Reads the result text from stdin. On a terminal up to a line with only
 * "." or the end of input (Ctrl-D; prompts then use the terminal opened
 * again); otherwise (`--output-file -`) up to EOF. Ctrl-C rejects with
 * `interrupted`.
 */
function readWork(ctx: CliContext): Promise<string> {
	const input = ctx.io.stdin;
	const tty = input.isTTY === true;
	if (tty) {
		ctx.out.warn(
			'Type the result. End it with a line containing only "." (or Ctrl-D).',
		);
	}
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		let size = 0;
		const cleanup = () => {
			input.off("data", onData);
			input.off("end", onEnd);
			input.off("error", onError);
			ctx.signal.removeEventListener("abort", onAbort);
			input.pause();
		};
		const finish = (bytes: Buffer) => {
			cleanup();
			try {
				resolve(decodeResult(bytes, "the result"));
			} catch (error) {
				reject(error);
			}
		};
		const onData = (chunk: Buffer | string) => {
			const b = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
			chunks.push(b);
			size += b.byteLength;
			if (size > MAX_RESULT_OUTPUT_BYTES + 4) {
				finish(Buffer.concat(chunks));
				return;
			}
			if (tty) {
				const all = Buffer.concat(chunks);
				const text = all.toString("latin1");
				const end = text.search(/(^|\n)\.\r?\n/);
				if (end >= 0) finish(all.subarray(0, end));
			}
		};
		const onEnd = () => finish(Buffer.concat(chunks));
		const onError = (e: Error) => {
			cleanup();
			reject(e);
		};
		const onAbort = () => {
			cleanup();
			reject(interrupted());
		};
		if (ctx.signal.aborted) {
			reject(interrupted());
			return;
		}
		input.on("data", onData);
		input.on("end", onEnd);
		input.on("error", onError);
		ctx.signal.addEventListener("abort", onAbort, { once: true });
		input.resume();
	});
}

async function openWithWait(
	ctx: CliContext,
	engine: TaskEngine,
	id: string,
	declineReason: string | undefined,
	unattended: boolean,
): Promise<OpenTaskResult> {
	const end = Date.now() + OPEN_WAIT_MS;
	for (;;) {
		// Nothing is claimed after Ctrl-C.
		if (ctx.signal.aborted) throw interrupted();
		try {
			return await engine.openTask(id, {
				...(declineReason !== undefined ? { declineReason } : {}),
			});
		} catch (error) {
			if (ctx.signal.aborted) throw interrupted();
			if (
				error instanceof TaskError &&
				error.code === "unknown_task" &&
				Date.now() < end
			) {
				await new Promise((r) => setTimeout(r, 200));
				engine.sync();
				continue;
			}
			if (
				error instanceof TaskError &&
				error.code === "cannot_prompt" &&
				agentEnvironmentVar(ctx.env) === undefined &&
				!ctx.io.stdin.isTTY
			) {
				throw new CliError(
					"task_cannot_prompt",
					unattended
						? "your policy for this contact needs a prompt (approval or result check), and there is no terminal: --unattended runs only tasks your stored policy allows without asking and without a result check. Run it from a terminal, or change the policy (/collab:policy)"
						: "running this task needs a prompt (approval or result check), and there is no terminal: run it from a terminal, or pass --unattended, which runs only tasks your stored policy allows without asking and without a result check",
				);
			}
			if (error instanceof TaskError && error.code === "cannot_prompt") {
				throw promptRefusal(
					ctx,
					"task_cannot_prompt",
					"running this task (approval or result check)",
				);
			}
			throw error;
		}
	}
}

type NextStep = "check" | "fail" | "give_up";

/** After a withheld result: what now? null when nobody can be asked. */
async function askNextStep(
	cs: CliSession,
	reason: WithheldReason,
): Promise<NextStep | null> {
	const prompter = cs.prompter;
	if (!prompter.canPrompt() || !prompter.choose) return null;
	const choices: { value: NextStep; label: string }[] = [];
	if (reason !== "too_many_checks" && reason !== "cannot_prompt") {
		choices.push({
			value: "check",
			label: "Show the result check again",
		});
	}
	choices.push({
		value: "fail",
		label: "Report the task as failed (sends no text and no error code)",
	});
	choices.push({
		value: "give_up",
		label:
			"Give the task up (it ends as failed (lost) for the sender; it cannot be opened again)",
	});
	return prompter.choose(
		`The result was not sent (${reason}); the task is still running and claimed by you. What now?`,
		choices,
	);
}

const openCommand: Command = {
	name: "open",
	summary: "Run a received task: approve, then send its result",
	description: [
		"Claims the task, asks for approval when the policy says ask, shows the",
		"request and sends the result. The result comes from --output,",
		'--output-file (a path, or "-" for stdin up to EOF) or, on a terminal,',
		'typed text ended with a line with only "." or Ctrl-D. When stdin is not',
		"a terminal, --output or --output-file is required. --fail reports a",
		"failure instead. --ask asks the sender a question first and waits for",
		"the answer. --decline-reason is shown in the approval prompt and sent",
		"only when you pick Decline there (never on a decline by your policy).",
		"If you do not send the result, you are asked what to do; giving the",
		"task up (also on Ctrl-C) ends it as failed (lost) for the sender.",
		"--unattended runs the task without a terminal when your policy allows",
		"tasks from this contact without asking and without a result check;",
		"without a terminal, anything that needs a prompt is refused (with one,",
		"you are prompted as usual). It is refused inside an agent harness.",
	].join("\n"),
	flags: [
		{
			name: "output",
			type: "string",
			valueName: "text",
			description: "The result text",
		},
		{
			name: "output-file",
			type: "string",
			valueName: "path",
			description: 'Read the result text from a file ("-": stdin to EOF)',
		},
		{
			name: "fail",
			type: "string",
			valueName: "code",
			description: "Report failure with this error code (snake_case)",
		},
		{
			name: "ask",
			type: "string",
			valueName: "question",
			description: "Ask the sender a question before finishing",
		},
		{
			name: "decline-reason",
			type: "string",
			valueName: "text",
			description:
				"Reason sent when you decline in the approval prompt (shown there)",
		},
		{
			name: "unattended",
			type: "boolean",
			description:
				"Run without a terminal if the policy allows it without asking and without a result check (refused inside an agent harness)",
		},
	],
	args: [
		{
			name: "id",
			description: "Task id or item id of the task request",
			required: true,
		},
	],
	async run(ctx, input) {
		const [id = ""] = input.args;
		if (!isUuidV7(id)) throw new UsageError(`"${id}" is not a task or item id`);
		const unattended = input.flags.unattended === true;
		// A boundary, not a convenience: an agent must never run tasks unattended.
		const agent = agentEnvironmentVar(ctx.env);
		if (unattended && agent !== undefined) {
			throw new CliError(
				"unattended_refused",
				`--unattended is refused inside an agent harness (${agent} is set): run it from your own terminal, a service or a script`,
			);
		}
		const outputFlag = input.flags.output as string | undefined;
		const outputFile = input.flags["output-file"] as string | undefined;
		if (outputFlag !== undefined && outputFile !== undefined) {
			throw new UsageError("use only one of --output and --output-file");
		}
		const failCode = input.flags.fail as string | undefined;
		if (failCode !== undefined && !/^[a-z][a-z0-9_]{0,63}$/.test(failCode)) {
			throw new UsageError("--fail needs a snake_case error code");
		}
		const typed =
			outputFlag === undefined &&
			outputFile === undefined &&
			failCode === undefined;
		// A pipe that never ends would hold the claim forever: be explicit.
		if (typed && ctx.io.stdin.isTTY !== true) {
			throw new UsageError(
				"stdin is not a terminal: give the result with --output, --output-file <path> or --output-file - (stdin up to EOF)",
			);
		}
		if (outputFlag !== undefined) {
			const bytes = new TextEncoder().encode(outputFlag).byteLength;
			if (bytes > MAX_RESULT_OUTPUT_BYTES) {
				throw new UsageError(
					`--output has ${bytes} bytes; a result can have at most ${MAX_RESULT_OUTPUT_BYTES}`,
				);
			}
		}
		const declineReason = input.flags["decline-reason"] as string | undefined;
		return withEngine(
			ctx,
			async (cs, engine) => {
				await goOnline(ctx, cs);
				await settle(cs, ctx.signal);
				if (ctx.signal.aborted) throw interrupted();
				engine.sync();
				const opened = await openWithWait(
					ctx,
					engine,
					id,
					declineReason,
					unattended,
				);
				const book = cs.session.contacts;
				if (opened.status === "declined") {
					const byUser = opened.by === "user";
					ctx.out.result(
						{
							status: "declined",
							by: opened.by,
							reasonSent: byUser && declineReason !== undefined,
							task: taskJson(book, opened.task),
						},
						() =>
							`Task ${opened.task.taskId} declined (${byUser ? `by you${declineReason !== undefined ? "; your reason was sent" : ""}` : "by your policy; no reason was sent"}).`,
					);
					return 0;
				}
				return runOpened(ctx, cs, engine, opened.handle, {
					...(outputFlag !== undefined ? { output: outputFlag } : {}),
					...(outputFile !== undefined ? { outputFile } : {}),
					...(failCode !== undefined ? { failCode } : {}),
					...(input.flags.ask !== undefined
						? { question: input.flags.ask as string }
						: {}),
				});
			},
			declineReason !== undefined ? { declineReason } : undefined,
			unattended ? { acceptsUnattendedTasks: true } : {},
		);
	},
};

interface OpenInput {
	output?: string;
	outputFile?: string;
	failCode?: string;
	question?: string;
}

/** The claimed, approved task: question, result, result check, what next. */
async function runOpened(
	ctx: CliContext,
	cs: CliSession,
	engine: TaskEngine,
	handle: TaskHandle,
	opts: OpenInput,
): Promise<number> {
	const book = cs.session.contacts;
	const offHandle = handle.subscribe((e) => {
		if (e.type === "cancelled") {
			ctx.out.warn(
				"collab: the sender cancelled the task (or it expired); a result is still accepted",
			);
		} else if (e.type === "lease_lost") {
			ctx.out.warn("collab: the task lease was lost; stop working on it");
		}
	});
	const active = () =>
		handle.state === "running" || handle.state === "input_required";
	try {
		const sender = peerLabel(book, handle.senderDeviceId);
		// The request on stderr: the user reads it to do the work.
		const cols = ctx.io.stderr.columns ?? 80;
		const request = untrustedBlock(
			`from ${sender}`,
			[
				["Title", handle.untrusted.title],
				["Instructions", handle.untrusted.instructions],
			],
			cols,
			200,
		);
		ctx.out.warn(
			[
				`Running task ${handle.taskId} from ${sender}${handle.resultCheck ? " (you check the result before it is sent)" : ""}.`,
				...request,
				...(request.some((l) => /^ {2}\[\d+ more lines not shown\]$/.test(l))
					? [`Full request: collab inbox read ${handle.requestItemId}`]
					: []),
			].join("\n"),
		);
		let answer: string | undefined;
		if (opts.question !== undefined) {
			ctx.out.warn("Asked the sender; waiting for the answer...");
			const asked = await abortable(
				handle.requestInput(opts.question),
				ctx.signal,
			);
			if (asked.status === "answered") {
				answer = asked.untrusted.answer;
				ctx.out.warn(
					untrustedBlock(
						`from ${sender}`,
						[["Answer", answer]],
						cols,
						200,
					).join("\n"),
				);
			} else {
				ctx.out.warn(
					`collab: the question was not sent (${asked.reason}); continuing without an answer`,
				);
			}
		}
		let output: string;
		if (opts.output !== undefined) output = opts.output;
		else if (opts.outputFile === "-") output = await readWork(ctx);
		else if (opts.outputFile !== undefined) {
			output = readOutputFile(opts.outputFile);
		} else if (opts.failCode !== undefined) output = "";
		else output = await readWork(ctx);

		let failing = opts.failCode !== undefined;
		const attempt = () =>
			opts.failCode !== undefined
				? handle.fail(opts.failCode, output)
				: handle.complete(output);
		let finished: FinishResult = await attempt();
		while (finished.status === "withheld") {
			if (ctx.signal.aborted) throw interrupted();
			const next = await askNextStep(cs, finished.reason);
			if (ctx.signal.aborted) throw interrupted();
			if (next === "check") {
				finished = await attempt();
			} else if (next === "fail") {
				// A bare failure: nothing the agent wrote leaves, so no check.
				failing = true;
				finished = await handle.fail();
			} else {
				await handle.close().catch(() => {});
				throw new CliError(
					"result_not_sent",
					`Result NOT sent (${finished.reason}): ${GIVEN_UP}.`,
				);
			}
		}
		const task = engine.getTask(handle.taskId, { direction: "in" });
		ctx.out.result(
			{
				status: failing ? "failed" : "completed",
				finish: finished,
				...(answer !== undefined ? { answer } : {}),
				task: task ? taskJson(book, task) : null,
			},
			() =>
				`${failing ? "Failure reported" : "Result sent"}${finished.late ? " (late: the task was cancelled or expired meanwhile)" : ""}.`,
		);
		return 0;
	} catch (error) {
		const wasActive = active();
		await handle.close().catch(() => {});
		if (error instanceof CliError && error.code === "interrupted") {
			throw new CliError(
				"interrupted",
				wasActive ? `interrupted: ${GIVEN_UP}` : "interrupted",
			);
		}
		if (wasActive) ctx.out.warn(`collab: ${GIVEN_UP}.`);
		throw toCliError(error);
	} finally {
		offHandle();
	}
}

// ---- answer, cancel, show ----

const answerCommand: Command = {
	name: "answer",
	summary: "Answer the question of a task you sent",
	args: [
		{ name: "taskId", description: "Task id", required: true },
		{ name: "text", description: "Answer", required: true, variadic: true },
	],
	async run(ctx, input) {
		const [id, ...words] = input.args;
		const taskId = taskIdArg(id);
		const text = words.join(" ");
		if (text.trim() === "") throw new UsageError("the answer is empty");
		return withEngine(ctx, async (cs, engine) => {
			await syncTasks(ctx, cs, engine, false);
			await engine.answerInput(taskId, text);
			const task = findTask(engine, taskId);
			ctx.out.result(
				{ taskId, answered: true, task: taskJson(cs.session.contacts, task) },
				() => `Answer sent for task ${taskId}.`,
			);
			return 0;
		});
	},
};

const cancelCommand: Command = {
	name: "cancel",
	summary: "Cancel a task you sent",
	args: [{ name: "taskId", description: "Task id", required: true }],
	async run(ctx, input) {
		const taskId = taskIdArg(input.args[0]);
		return withEngine(ctx, async (cs, engine) => {
			await syncTasks(ctx, cs, engine, false);
			const state = await engine.cancelTask(taskId);
			ctx.out.result(
				{ taskId, state },
				() => `Task ${taskId}: ${state.status}.`,
			);
			return 0;
		});
	},
};

const showCommand: Command = {
	name: "show",
	summary: "Show one task with its result and history",
	flags: [
		{
			name: "offline",
			type: "boolean",
			description: "Do not connect; show the local task log",
		},
	],
	args: [{ name: "taskId", description: "Task id", required: true }],
	async run(ctx, input) {
		const taskId = taskIdArg(input.args[0]);
		return withEngine(ctx, async (cs, engine) => {
			await syncTasks(ctx, cs, engine, input.flags.offline === true);
			const task = findTask(engine, taskId);
			const events = engine.taskEvents(task);
			const book = cs.session.contacts;
			ctx.out.result({ task: taskJson(book, task), events }, () => [
				...taskDetailLines(ctx, book, task),
				"History:",
				...events.map(
					(e) =>
						`  ${formatTime(e.at)}  ${e.type}${e.untrusted.detail ? `  ${quoted(e.untrusted.detail, 60)}` : ""}`,
				),
			]);
			return 0;
		});
	},
};

export const tasksCommand: Command = {
	name: "tasks",
	summary: "Send, run and follow tasks",
	description: [
		'Without a subcommand: the same as "tasks list".',
		"Sending side: tasks send, tasks answer, tasks cancel, tasks show.",
		"Receiving side: tasks open (approval, then the result).",
	].join("\n"),
	flags: listFlags,
	subcommands: [
		listCommand,
		sendCommand,
		openCommand,
		answerCommand,
		cancelCommand,
		showCommand,
	],
	async run(ctx, input) {
		const [unknown] = input.args;
		if (unknown !== undefined) {
			throw new UsageError(`unknown subcommand "${unknown}"`);
		}
		return runList(ctx, input);
	},
};
