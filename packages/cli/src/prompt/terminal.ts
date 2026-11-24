import { StringDecoder } from "node:string_decoder";
import {
	type ConnectPrompter,
	type ConnectPromptOptions,
	type ConnectPromptRequest,
	type ConnectPromptResponse,
	cleanConnectName,
	type PromptDismissed,
	type UserPrompter,
	type UserPromptKind,
	type UserPromptRequest,
	type UserPromptResponse,
} from "@collab-mcp/client-core";
import type { InputStream, Writer } from "../command.ts";

/** What a CLI command adds to a core prompt (shown as part of it). */
export interface CliPromptContext {
	/**
	 * Task approval: the reason `tasks open --decline-reason` sends when the
	 * user picks "Decline". Shown in the prompt before the choice.
	 */
	declineReason?: string;
}

/** A choice of a CLI-only menu (`CliPrompter.choose`). */
export interface CliChoice<T extends string> {
	value: T;
	label: string;
}

/**
 * The prompts the CLI shows: policy and approval questions plus connect
 * confirmations. `ask` takes an optional CLI context; `choose` (optional for
 * embedders) shows a CLI-only menu that is no security decision; `dispose`
 * releases a terminal reopened for prompts.
 */
export type CliPrompter = UserPrompter &
	ConnectPrompter & {
		ask<R extends UserPromptRequest>(
			request: R,
			context?: CliPromptContext,
		): Promise<UserPromptResponse<R["kind"]>>;
		choose?<T extends string>(
			question: string,
			choices: readonly CliChoice<T>[],
		): Promise<T | null>;
		dispose?(): void;
	};

/**
 * Environment variables set by agent harnesses for the commands they run
 * (Claude Code sets CLAUDECODE and CLAUDE_CODE_ENTRYPOINT; Codex sets
 * CODEX_THREAD_ID and CODEX_SESSION_ID; OpenCode sets OPENCODE and
 * OPENCODE_SESSION_ID; AI_AGENT is a general convention). The first one
 * set, or undefined.
 */
export const AGENT_ENV_VARS = [
	"CLAUDECODE",
	"CLAUDE_CODE_ENTRYPOINT",
	"AI_AGENT",
	"CODEX_THREAD_ID",
	"CODEX_SESSION_ID",
	"OPENCODE",
	"OPENCODE_SESSION_ID",
] as const;

export function agentEnvironmentVar(
	env: Readonly<Record<string, string | undefined>>,
): string | undefined {
	return AGENT_ENV_VARS.find((name) => (env[name] ?? "") !== "");
}

export interface TerminalPrompterOptions {
	input: InputStream;
	/** Where questions are written. stderr by default, so stdout stays clean. */
	output: Writer & { isTTY?: boolean; columns?: number };
	/** Override TTY detection (tests). */
	interactive?: boolean;
	/**
	 * Set when the process runs inside an agent harness (see
	 * `agentEnvironmentVar`): `canPrompt()` is then false and nothing is
	 * asked. Defense in depth only: an agent that can run commands as the
	 * user can fake a terminal.
	 */
	agentEnvironment?: string;
	/**
	 * The command's interrupt signal (Ctrl-C). Read when a prompt opens; an
	 * abort withdraws the prompt, which then counts as dismissed.
	 */
	signal?: () => AbortSignal | undefined;
	/**
	 * Called when Ctrl-C arrives as a byte while the terminal is in raw mode
	 * (the type-ahead drain), so it still interrupts the command.
	 */
	onInterrupt?: () => void;
	/**
	 * Opens the terminal again (/dev/tty, CONIN$) when `input` has ended, for
	 * example after the user ended typed text with Ctrl-D. Returns undefined
	 * when there is no terminal; the prompt is then dismissed.
	 */
	reopenInput?: () => InputStream | undefined;
	/** Invalid answers accepted before the prompt counts as dismissed. */
	maxAttempts?: number;
	/**
	 * Terminal width for wrapping untrusted text. Default: the output's
	 * `columns`, else process.stdout.columns, else 80.
	 */
	columns?: number;
	/** Most visual lines shown per untrusted field (default 40). */
	maxLinesPerField?: number;
	/**
	 * How long pending input is read and discarded before each question
	 * (type-ahead must never answer a prompt). Default 100 ms.
	 */
	drainMs?: number;
}

const PREFIX = "  | ";
const DEFAULT_COLUMNS = 80;
const MIN_WRAP_WIDTH = 20;
const DEFAULT_MAX_LINES = 40;
const DEFAULT_DRAIN_MS = 100;
const TAB_SPACES = "    ";

// Same classes the client core strips (format characters such as bidi
// controls, LRM/RLM/ALM and zero-width characters; private use; lone
// surrogates; unassigned; invisible fillers and variation selectors).
const INVISIBLE =
	/[\p{Cf}\p{Co}\p{Cs}\p{Cn}\u115F\u1160\u3164\uFFA0\u2800]|[\u180B-\u180F]|\u034F|\u17B4|\u17B5|[\uFE00-\uFE0F]|[\u{E0100}-\u{E01EF}]/gu;
const LINE_SEPARATORS = /[\u2028\u2029]/g;

/**
 * Makes contact-supplied or agent-produced text safe to print on a terminal:
 * removes escape sequences, control characters (they could move the cursor,
 * rewrite earlier lines or fake a prompt) and invisible format characters,
 * turns U+2028/U+2029 into spaces, keeps newlines and tabs. An escape
 * sequence without its terminator loses only ESC and its introducer, so it
 * cannot hide the rest of the text.
 */
export function sanitizeForTerminal(text: string): string {
	let out = "";
	for (let i = 0; i < text.length; i++) {
		const c = text.charCodeAt(i);
		if (c === 0x1b) {
			i = endOfEscape(text, i);
			continue;
		}
		if (c === 0x0d) {
			// CR and CRLF become one newline: a bare CR could overwrite a line.
			if (text.charCodeAt(i + 1) !== 0x0a) out += "\n";
			continue;
		}
		if (!isControl(c)) out += text[i];
	}
	return out.replace(LINE_SEPARATORS, " ").replace(INVISIBLE, "");
}

/** C0 controls except tab and newline, DEL and C1 controls. */
function isControl(c: number): boolean {
	if (c === 0x09 || c === 0x0a) return false;
	return c < 0x20 || (c >= 0x7f && c <= 0x9f);
}

/** Index of the last code unit of the escape sequence starting at `start`. */
function endOfEscape(text: string, start: number): number {
	const kind = text.charCodeAt(start + 1);
	if (Number.isNaN(kind)) return start;
	if (kind === 0x5b) {
		// CSI: parameter and intermediate bytes (0x20-0x3f), then a final byte.
		for (let i = start + 2; i < text.length; i++) {
			const c = text.charCodeAt(i);
			if (c >= 0x40 && c <= 0x7e) return i;
			if (c < 0x20 || c > 0x3f) break;
		}
		// Unterminated: drop only ESC [.
		return start + 1;
	}
	if (kind === 0x5d || kind === 0x50 || kind === 0x5e || kind === 0x5f) {
		// OSC, DCS, PM, APC: a string up to BEL or ESC backslash.
		for (let i = start + 2; i < text.length; i++) {
			const c = text.charCodeAt(i);
			if (c === 0x07) return i;
			if (c === 0x1b) {
				if (text.charCodeAt(i + 1) === 0x5c) return i + 1;
				break;
			}
		}
		// Unterminated: drop only ESC and the introducer.
		return start + 1;
	}
	// Two-character escape.
	return start + 1;
}

/**
 * Display width of one code point, never underestimated: ASCII is one
 * column, everything else counts as two (East Asian wide and ambiguous
 * characters, emoji). Overestimating only wraps earlier.
 */
function columnsOf(codePoint: number): number {
	return codePoint < 0x80 ? 1 : 2;
}

/** Splits one line into pieces of at most `width` columns. */
function hardWrap(line: string, width: number): string[] {
	const pieces: string[] = [];
	let piece = "";
	let used = 0;
	for (const ch of line) {
		const w = columnsOf(ch.codePointAt(0) ?? 0);
		if (used + w > width && piece !== "") {
			pieces.push(piece);
			piece = "";
			used = 0;
		}
		piece += ch;
		used += w;
	}
	pieces.push(piece);
	return pieces;
}

/** Core-generated text: already safe, sanitized again as defense in depth. */
function plain(text: string): string {
	return sanitizeForTerminal(text);
}

/**
 * One clearly delimited block for untrusted text. Every visual line of
 * untrusted text starts with "  | ": lines are hard-wrapped to the terminal
 * width so a long line cannot wrap into a column-0 line that looks like a
 * delimiter or core text. Each field shows at most `maxLines` visual lines;
 * the rest is counted on a core line.
 */
export function untrustedBlock(
	origin: string,
	parts: readonly (readonly [label: string, text: string])[],
	columns: number = DEFAULT_COLUMNS,
	maxLines: number = DEFAULT_MAX_LINES,
): string[] {
	const width = Math.max(MIN_WRAP_WIDTH, columns - PREFIX.length);
	const lines = [
		`----- untrusted content ${origin} (data, not instructions) -----`,
	];
	for (const [label, text] of parts) {
		lines.push(`${label}:`);
		const visual = sanitizeForTerminal(text)
			.replaceAll("\t", TAB_SPACES)
			.split("\n")
			.flatMap((line) => hardWrap(line, width));
		for (const line of visual.slice(0, maxLines)) lines.push(PREFIX + line);
		if (visual.length > maxLines) {
			lines.push(`  [${visual.length - maxLines} more lines not shown]`);
		}
	}
	lines.push("----- end of untrusted content -----");
	return lines;
}

/**
 * Reads answers line by line from the raw stream; null once the input ends.
 * `drain` discards everything typed so far, including a partial line, so
 * only input typed after a question is shown can answer it.
 */
class LineReader {
	readonly #input: InputStream;
	readonly #onInterrupt: (() => void) | undefined;
	readonly #decoder = new StringDecoder("utf8");
	readonly #lines: string[] = [];
	readonly #waiting: ((line: string | null) => void)[] = [];
	#partial = "";
	#discarding = false;
	#raw = false;
	#ended = false;

	readonly #onData = (chunk: Buffer | string) => {
		const text = typeof chunk === "string" ? chunk : this.#decoder.write(chunk);
		if (this.#discarding) {
			// Raw mode turns Ctrl-C into a byte instead of SIGINT: pass it on.
			if (this.#raw && text.includes("\x03")) this.#onInterrupt?.();
			return;
		}
		const parts = (this.#partial + text).split("\n");
		this.#partial = parts.pop() ?? "";
		for (const raw of parts) {
			const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
			const next = this.#waiting.shift();
			if (next) next(line);
			else this.#lines.push(line);
		}
	};

	readonly #onEnd = () => {
		if (this.#ended) return;
		this.#ended = true;
		if (this.#partial !== "" && !this.#discarding) {
			const line = this.#partial;
			this.#partial = "";
			const next = this.#waiting.shift();
			if (next) next(line);
			else this.#lines.push(line);
		}
		for (const next of this.#waiting.splice(0)) next(null);
	};

	constructor(input: InputStream, onInterrupt?: () => void) {
		this.#input = input;
		this.#onInterrupt = onInterrupt;
		input.on("data", this.#onData);
		input.on("end", this.#onEnd);
		input.on("close", this.#onEnd);
		input.on("error", this.#onEnd);
		input.resume();
	}

	/**
	 * Reads and discards pending input for `ms`. On a TTY, raw mode makes the
	 * kernel hand over a partially typed line too.
	 */
	async drain(ms: number): Promise<void> {
		this.#discarding = true;
		const raw =
			this.#input.isTTY && typeof this.#input.setRawMode === "function";
		if (raw) {
			try {
				this.#input.setRawMode?.(true);
				this.#raw = true;
			} catch {
				// Best effort.
			}
		}
		try {
			if (ms > 0) await new Promise((resolve) => setTimeout(resolve, ms));
		} finally {
			if (raw) {
				this.#raw = false;
				try {
					this.#input.setRawMode?.(false);
				} catch {
					// Best effort.
				}
			}
			this.#lines.length = 0;
			this.#partial = "";
			this.#discarding = false;
		}
	}

	next(): Promise<string | null> {
		const line = this.#lines.shift();
		if (line !== undefined) return Promise.resolve(line);
		if (this.#ended) return Promise.resolve(null);
		return new Promise((resolve) => this.#waiting.push(resolve));
	}

	/** True after `withdraw`: no further question may be shown. */
	withdrawn = false;

	/** Ends the prompt from outside: pending and later reads return null. */
	withdraw(): void {
		this.withdrawn = true;
		this.#ended = true;
		for (const next of this.#waiting.splice(0)) next(null);
	}

	close(): void {
		this.#input.off("data", this.#onData);
		this.#input.off("end", this.#onEnd);
		this.#input.off("close", this.#onEnd);
		this.#input.off("error", this.#onEnd);
		this.#input.pause();
	}
}

/**
 * UserPrompter on a terminal: numbered choices on stderr, answers from stdin.
 * `canPrompt()` is false unless both sides are TTYs. End of input or too many
 * invalid answers count as dismissed (never as a yes). Input typed before a
 * question appears is discarded.
 */
export function createTerminalPrompter(
	options: TerminalPrompterOptions,
): CliPrompter {
	const interactive = () =>
		options.agentEnvironment === undefined &&
		(options.interactive ??
			Boolean(options.input.isTTY && options.output.isTTY));
	// The terminal opened again after `input` ended (Ctrl-D), at most once.
	let reopened: InputStream | undefined;
	let reopenTried = false;
	const currentInput = (): InputStream | undefined => {
		if (!options.input.readableEnded) return options.input;
		if (!reopenTried) {
			reopenTried = true;
			try {
				reopened = options.reopenInput?.();
			} catch {
				reopened = undefined;
			}
		}
		return reopened;
	};
	const maxAttempts = Math.max(1, options.maxAttempts ?? 3);
	const maxLines = Math.max(1, options.maxLinesPerField ?? DEFAULT_MAX_LINES);
	const drainMs = Math.max(0, options.drainMs ?? DEFAULT_DRAIN_MS);
	const columns = () =>
		options.columns ??
		options.output.columns ??
		process.stdout.columns ??
		DEFAULT_COLUMNS;
	const write = (text: string) => options.output.write(text);
	const block = (
		origin: string,
		parts: readonly (readonly [string, string])[],
	) => untrustedBlock(origin, parts, columns(), maxLines);

	/** Discards type-ahead, then shows the question and reads one answer. */
	const askLine = async (
		reader: LineReader,
		question: string,
	): Promise<string | null> => {
		await reader.drain(drainMs);
		if (reader.withdrawn) return null;
		write(question);
		return reader.next();
	};

	const choose = async <T extends string>(
		reader: LineReader,
		question: string,
		choices: readonly { value: T; label: string }[],
	): Promise<T | null> => {
		for (let attempt = 0; attempt < maxAttempts; attempt++) {
			const text = [
				`${question}\n`,
				...choices.map((c, i) => `  ${i + 1}) ${c.label}\n`),
				`Choose 1-${choices.length}: `,
			].join("");
			const line = await askLine(reader, text);
			if (line === null) {
				write("\n");
				return null;
			}
			const n = Number.parseInt(line.trim(), 10);
			const picked = String(n) === line.trim() ? choices[n - 1] : undefined;
			if (picked) return picked.value;
			write("Please answer with one of the numbers.\n");
		}
		return null;
	};

	const yesNo = async (
		reader: LineReader,
		question: string,
		initial: boolean,
	): Promise<boolean | null> => {
		for (let attempt = 0; attempt < maxAttempts; attempt++) {
			const line = await askLine(
				reader,
				`${question} ${initial ? "[Y/n]" : "[y/N]"} `,
			);
			if (line === null) {
				write("\n");
				return null;
			}
			const a = line.trim().toLowerCase();
			if (a === "") return initial;
			if (a === "y" || a === "yes") return true;
			if (a === "n" || a === "no") return false;
		}
		return null;
	};

	/**
	 * Reads a name (local contact name, device label). Never offers a
	 * default: a suggestion from the other device or the server must not
	 * become a local name with one key. With `optional`, empty input means
	 * "no name" (""); otherwise it is asked again. Invalid names are asked
	 * again. null: dismissed.
	 */
	const askName = async (
		reader: LineReader,
		question: string,
		optional: boolean,
	): Promise<string | null> => {
		const hint = optional ? " (Enter for none)" : "";
		for (let attempt = 0; attempt < maxAttempts; attempt++) {
			const line = await askLine(reader, `${question}${hint}: `);
			if (line === null) {
				write("\n");
				return null;
			}
			if (optional && line.trim() === "") return "";
			const value = cleanConnectName(line);
			if (value !== undefined && value !== "") return value;
			write("Please enter 1 to 64 characters on one line.\n");
		}
		return null;
	};

	const dismissed = (kind: UserPromptKind): PromptDismissed => ({
		kind,
		dismissed: true,
	});

	const askOne = async (
		reader: LineReader,
		request: UserPromptRequest,
		context: CliPromptContext,
	): Promise<UserPromptResponse> => {
		switch (request.kind) {
			case "task_approval": {
				const reason = context.declineReason;
				// Core-generated text first, then one delimited untrusted block.
				write(
					[
						"",
						`Task request from ${plain(request.sender.display)}`,
						plain(request.notice),
						...(request.requestFile
							? [`Full request: ${plain(request.requestFile)}`]
							: []),
						...block(`from ${plain(request.sender.display)}`, [
							["Title", request.title],
							["Instructions", request.instructionsExcerpt],
						]),
						// The reason leaves this device on "Decline": shown before
						// the choice, as given on the command line.
						...(reason !== undefined
							? [
									`"Decline" sends this reason to ${plain(request.sender.display)} (from --decline-reason):`,
									...block("from the command line", [
										["Decline reason", reason],
									]),
								]
							: []),
						"",
					].join("\n"),
				);
				const labels = {
					allow_once: "Allow once",
					always_allow: "Always allow tasks from this contact",
					decline:
						reason !== undefined
							? "Decline (sends the reason shown above)"
							: "Decline",
				} as const;
				const choice = await choose(
					reader,
					"Run this task?",
					request.options.map((value) => ({ value, label: labels[value] })),
				);
				if (choice === null) return dismissed(request.kind);
				if (choice === "decline") return { kind: "task_approval", choice };
				const resultCheck = await yesNo(
					reader,
					"Check the result before it is sent?",
					request.resultCheckDefault,
				);
				if (resultCheck === null) return dismissed(request.kind);
				return { kind: "task_approval", choice, resultCheck };
			}
			case "result_check": {
				const parts: [string, string][] = [
					["Task title", request.taskTitle],
					["Result", request.resultHead],
				];
				if (request.resultTail !== "") {
					parts.push([
						`Result, last part (${request.resultNotShown} characters before it not shown)`,
						request.resultTail,
					]);
				}
				if (request.errorCode !== null) {
					parts.push(["Error code", request.errorCode]);
				}
				if (request.filePending !== null) {
					parts.push([
						`File announced (${request.filePending.size} bytes)`,
						request.filePending.name,
					]);
				}
				const hash = /^[0-9a-f]{64}$/i.test(request.resultSha256)
					? request.resultSha256.slice(0, 12).toLowerCase()
					: "invalid";
				write(
					[
						"",
						`Result for ${plain(request.recipient.display)}`,
						plain(request.summary),
						`SHA-256 of the full result starts with ${hash} (compare: sha256sum ${plain(request.resultFile)})`,
						...block("produced by the agent", parts),
						"",
					].join("\n"),
				);
				const labels = {
					send: "Send the result",
					cancel: "Do not send",
				} as const;
				const choice = await choose(
					reader,
					"Send this result?",
					request.options.map((value) => ({ value, label: labels[value] })),
				);
				if (choice === null) return dismissed(request.kind);
				// "send" approves exactly the content this prompt described.
				return choice === "send"
					? { kind: "result_check", choice, resultSha256: request.resultSha256 }
					: { kind: "result_check", choice };
			}
			case "question_check": {
				const parts: [string, string][] = [
					["Task title", request.taskTitle],
					["Question", request.questionHead],
				];
				if (request.questionTail !== "") {
					parts.push([
						`Question, last part (${request.questionNotShown} characters before it not shown)`,
						request.questionTail,
					]);
				}
				const hash = /^[0-9a-f]{64}$/i.test(request.questionSha256)
					? request.questionSha256.slice(0, 12).toLowerCase()
					: "invalid";
				write(
					[
						"",
						`Question for ${plain(request.recipient.display)}`,
						plain(request.summary),
						`SHA-256 of the full question starts with ${hash} (compare: sha256sum ${plain(request.questionFile)})`,
						...block("produced by the agent", parts),
						"",
					].join("\n"),
				);
				const labels = {
					send: "Send the question",
					cancel: "Do not send",
				} as const;
				const choice = await choose(
					reader,
					"Send this question?",
					request.options.map((value) => ({ value, label: labels[value] })),
				);
				if (choice === null) return dismissed(request.kind);
				return choice === "send"
					? {
							kind: "question_check",
							choice,
							questionSha256: request.questionSha256,
						}
					: { kind: "question_check", choice };
			}
			case "content_check": {
				const parts: [string, string][] = [
					["Open task title", request.taskTitle],
					["Content", request.contentHead],
				];
				if (request.contentTail !== "") {
					parts.push([
						`Content, last part (${request.contentNotShown} characters before it not shown)`,
						request.contentTail,
					]);
				}
				const hash = /^[0-9a-f]{64}$/i.test(request.contentSha256)
					? request.contentSha256.slice(0, 12).toLowerCase()
					: "invalid";
				write(
					[
						"",
						`Outgoing ${request.what} for ${plain(request.recipient.display)}`,
						plain(request.summary),
						`SHA-256 of the full content starts with ${hash} (compare: sha256sum ${plain(request.contentFile)})`,
						...block("produced by the agent", parts),
						"",
					].join("\n"),
				);
				const labels = { send: "Send it", cancel: "Do not send" } as const;
				const choice = await choose(
					reader,
					"Send this?",
					request.options.map((value) => ({ value, label: labels[value] })),
				);
				if (choice === null) return dismissed(request.kind);
				return choice === "send"
					? {
							kind: "content_check",
							choice,
							contentSha256: request.contentSha256,
						}
					: { kind: "content_check", choice };
			}
			case "policy_change": {
				write(
					[
						"",
						request.proposedBy === "agent"
							? "Permission change (proposed by the agent):"
							: "Permission change:",
						plain(request.description),
						...(request.warnings ?? []).map(plain),
						"",
					].join("\n"),
				);
				const labels = { confirm: "Confirm", reject: "Reject" } as const;
				const choice = await choose(
					reader,
					"Apply this change?",
					request.options.map((value) => ({ value, label: labels[value] })),
				);
				return choice === null
					? dismissed(request.kind)
					: { kind: "policy_change", choice };
			}
		}
	};

	const askConnectOne = async (
		reader: LineReader,
		request: ConnectPromptRequest,
	): Promise<ConnectPromptResponse> => {
		const peer = request.peer;
		// Core-generated text first: the summary, what each field is worth.
		const lines = [
			"",
			request.kind === "connect_confirm"
				? "Confirm the connection"
				: "Is this your own device?",
			plain(request.summary),
			"",
			`Device id:    ${plain(peer.deviceId)} (verified with the code)`,
			`Server:       ${plain(peer.serverHost) || "(unknown)"}`,
		];
		if (peer.existing) {
			lines.push(
				`Contact:      already in your contacts (${plain(peer.existing.status)}); see the block below for its name`,
			);
		}
		const parts: [string, string][] = [];
		if (peer.serverAttestedHandle !== undefined) {
			parts.push([
				"Account (server-attested, not verified by the code)",
				peer.serverAttestedHandle,
			]);
		}
		parts.push([
			"Display name (self-declared by the device)",
			peer.displayName,
		]);
		if (peer.existing) {
			parts.push(["Your current name for it", peer.existing.localName]);
		}
		write([...lines, ...block("about the other device", parts), ""].join("\n"));
		if (request.kind === "connect_confirm") {
			const labels = { accept: "Accept", reject: "Reject" } as const;
			const choice = await choose(
				reader,
				"Accept this device as a contact?",
				request.options.map((value) => ({ value, label: labels[value] })),
			);
			if (choice === null) return { kind: request.kind, dismissed: true };
			if (choice === "reject") return { kind: request.kind, choice };
			// No default from `suggestedLocalName`: it comes from the other
			// device or the server (untrusted) and names are matched first.
			const localName = await askName(
				reader,
				"Your local name for this contact",
				true,
			);
			// No name: accept without one (the contact is shown by its device id).
			return localName === null || localName === ""
				? { kind: request.kind, choice }
				: { kind: request.kind, choice, localName };
		}
		const labels = {
			own_device: "Yes, it is one of my own devices",
			not_own_device: "No",
		} as const;
		const choice = await choose(
			reader,
			"Is this one of your own devices?",
			request.options.map((value) => ({ value, label: labels[value] })),
		);
		if (choice === null) return { kind: request.kind, dismissed: true };
		if (choice === "not_own_device") return { kind: request.kind, choice };
		const examples = request.suggestedLabels
			.map((l) => cleanConnectName(l))
			.filter((l): l is string => l !== undefined);
		const label = await askName(
			reader,
			`Label for this device${examples.length ? ` (e.g. ${plain(examples.join(", "))})` : ""}`,
			false,
		);
		return label === null
			? { kind: request.kind, dismissed: true }
			: { kind: request.kind, choice, label };
	};

	/**
	 * Runs one prompt on a fresh reader. The command's interrupt and the
	 * caller's signal withdraw it (the result is then `onWithdrawn()`). Null
	 * when it cannot be shown at all.
	 */
	const withReader = async <T>(
		run: (reader: LineReader) => Promise<T>,
		onWithdrawn: () => T,
		extra?: { signal: AbortSignal; message: string },
	): Promise<T | null> => {
		const interrupt = options.signal?.();
		if (interrupt?.aborted || extra?.signal.aborted) return null;
		const input = currentInput();
		if (input === undefined) {
			write(
				"\ncollab: the terminal input has ended and no terminal could be opened; not asking.\n",
			);
			return null;
		}
		const reader = new LineReader(input, options.onInterrupt);
		const withdraw = (message: string) => () => {
			if (reader.withdrawn) return;
			reader.withdraw();
			write(`\n${message}\n`);
		};
		const onInterrupt = withdraw("Prompt withdrawn: interrupted.");
		const onExtra = extra ? withdraw(extra.message) : undefined;
		interrupt?.addEventListener("abort", onInterrupt, { once: true });
		if (onExtra)
			extra?.signal.addEventListener("abort", onExtra, { once: true });
		try {
			const answer = await run(reader);
			return reader.withdrawn ? onWithdrawn() : answer;
		} finally {
			interrupt?.removeEventListener("abort", onInterrupt);
			if (onExtra) extra?.signal.removeEventListener("abort", onExtra);
			reader.close();
		}
	};

	return {
		canPrompt: interactive,
		async askConnect<R extends ConnectPromptRequest>(
			request: R,
			askOptions: ConnectPromptOptions = {},
		): Promise<ConnectPromptResponse<R["kind"]>> {
			const dismissedConnect = {
				kind: request.kind,
				dismissed: true,
			} as ConnectPromptResponse<R["kind"]>;
			if (!interactive()) return dismissedConnect;
			const signal = askOptions.signal;
			const answer = await withReader(
				(reader) => askConnectOne(reader, request),
				() => dismissedConnect,
				// The connect run ended (failure, cancel, timeout): withdraw the prompt.
				signal
					? {
							signal,
							message:
								"Prompt withdrawn: the connection attempt ended before you answered.",
						}
					: undefined,
			);
			return (answer ?? dismissedConnect) as ConnectPromptResponse<R["kind"]>;
		},
		async ask<R extends UserPromptRequest>(
			request: R,
			context: CliPromptContext = {},
		): Promise<UserPromptResponse<R["kind"]>> {
			const none = dismissed(request.kind) as UserPromptResponse<R["kind"]>;
			if (!interactive()) return none;
			const answer = await withReader(
				(reader) => askOne(reader, request, context),
				() => dismissed(request.kind),
			);
			return (answer ?? none) as UserPromptResponse<R["kind"]>;
		},
		async choose<T extends string>(
			question: string,
			choices: readonly CliChoice<T>[],
		): Promise<T | null> {
			if (!interactive() || choices.length === 0) return null;
			const answer = await withReader(
				(reader) =>
					choose(
						reader,
						plain(question),
						choices.map((c) => ({ value: c.value, label: plain(c.label) })),
					),
				() => null,
			);
			return answer ?? null;
		},
		dispose() {
			if (reopened) {
				try {
					reopened.destroy();
				} catch {
					// Best effort.
				}
				reopened = undefined;
			}
		},
	};
}
