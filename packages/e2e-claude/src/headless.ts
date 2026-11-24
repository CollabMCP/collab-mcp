// A headless Claude Code session: `claude -p` with stream-json input and
// output, so one process (one MCP server, one collab instance) takes several
// prompts. Each prompt is a turn that ends with a `result` event.

import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import type { ClaudeDevice } from "./claude.ts";
import { trackPid, untrackPid } from "./cleanup.ts";
import type { Redactor } from "./redact.ts";
import {
	parseLines,
	resultOf,
	type StreamEvent,
	type TurnResult,
} from "./stream.ts";
import { scaled, TimeoutError } from "./util.ts";

export interface HeadlessOptions {
	claudeBin: string;
	model: string | undefined;
	/** Tools allowed without a prompt for this session (e.g. send_task). */
	allowedTools?: string[];
	/** Extra environment (e.g. COLLAB_WATCH=0). */
	env?: Record<string, string>;
	/** Raw stream (redacted) is appended here. */
	transcriptFile: string;
	redactor: Redactor;
}

export interface Turn {
	prompt: string;
	/** Events of this turn, from the prompt to its result. */
	events: StreamEvent[];
	result: TurnResult;
}

export class HeadlessSession {
	readonly sessionId = randomUUID();
	/** All events so far (init included). */
	readonly events: StreamEvent[] = [];
	readonly turns: Turn[] = [];
	private proc: ReturnType<typeof Bun.spawn> | undefined;
	private buffer = "";
	private waiters: ((e: StreamEvent) => void)[] = [];
	private stderr = "";
	private exited = false;

	readonly device: ClaudeDevice;
	private readonly options: HeadlessOptions;

	constructor(device: ClaudeDevice, options: HeadlessOptions) {
		this.device = device;
		this.options = options;
	}

	start(): void {
		const o = this.options;
		const args = [
			o.claudeBin,
			"-p",
			"--input-format",
			"stream-json",
			"--output-format",
			"stream-json",
			"--verbose",
			"--include-hook-events",
			"--permission-prompts",
			"none",
			// Pinned: a prompt then shows as a permission denial.
			"--permission-mode",
			"default",
			"--session-id",
			this.sessionId,
			// No built-in tool that runs code or reads files: the scenarios need
			// only the collab tools (and the credential stays out of reach).
			"--tools",
			"",
		];
		if (o.model) args.push("--model", o.model);
		if (o.allowedTools?.length) {
			args.push("--allowedTools", o.allowedTools.join(","));
		}
		const proc = Bun.spawn(args, {
			cwd: this.device.projectDir,
			env: this.device.env(o.env),
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		});
		this.proc = proc;
		trackPid(proc.pid);
		const out = this.read(proc.stdout as ReadableStream<Uint8Array>, (chunk) =>
			this.onStdout(chunk),
		);
		const err = this.read(
			proc.stderr as ReadableStream<Uint8Array>,
			(chunk) => {
				this.stderr += chunk;
			},
		);
		void Promise.all([proc.exited, out, err]).then(() => {
			this.flush(true);
			this.exited = true;
			untrackPid(proc.pid);
			for (const w of this.waiters.splice(0)) w({ type: "__exit" });
		});
	}

	/** Never rejects: a broken pipe ends the stream like an exit. */
	private async read(
		stream: ReadableStream<Uint8Array>,
		onChunk: (s: string) => void,
	): Promise<void> {
		const decoder = new TextDecoder();
		try {
			for await (const chunk of stream) {
				onChunk(decoder.decode(chunk, { stream: true }));
			}
		} catch {
			// the process is gone
		}
	}

	private onStdout(chunk: string): void {
		this.buffer += chunk;
		this.flush(false);
	}

	/**
	 * Handles the complete lines in the buffer (all of it at the end): saved
	 * redacted line by line, so a secret is never split across two writes.
	 */
	private flush(all: boolean): void {
		const lines = this.buffer.split("\n");
		this.buffer = all ? "" : (lines.pop() ?? "");
		const text = lines.join("\n");
		if (text.length === 0) return;
		try {
			appendFileSync(
				this.options.transcriptFile,
				`${this.options.redactor.redact(text)}\n`,
				{ mode: 0o600 },
			);
		} catch {
			// the transcript is best effort; the checks use the parsed events
		}
		for (const e of parseLines(text)) {
			this.events.push(e);
			for (const w of this.waiters.splice(0)) w(e);
		}
	}

	private nextEvent(deadline: number): Promise<StreamEvent> {
		return new Promise((resolve, reject) => {
			const timer = setTimeout(
				() => reject(new TimeoutError("timed out waiting for the turn")),
				Math.max(0, deadline - Date.now()),
			);
			this.waiters.push((e) => {
				clearTimeout(timer);
				resolve(e);
			});
		});
	}

	/** Sends a prompt and waits for the turn's result event. */
	async prompt(text: string, timeoutMs = 180_000): Promise<Turn> {
		const proc = this.proc;
		if (!proc || this.exited) throw new Error("the session is not running");
		const from = this.events.length;
		const line = JSON.stringify({
			type: "user",
			message: { role: "user", content: [{ type: "text", text }] },
		});
		const stdin = proc.stdin as import("bun").FileSink;
		stdin.write(`${line}\n`);
		stdin.flush();
		const deadline = Date.now() + scaled(timeoutMs);
		for (;;) {
			// Events may already be there (fast turns): check before waiting.
			const done = this.events.slice(from).find((e) => e.type === "result");
			if (done) {
				const events = this.events.slice(from, this.events.indexOf(done) + 1);
				const result = resultOf(done);
				if (!result) throw new Error("bad result event");
				if (result.isError) {
					throw new Error(
						`the turn ended with an error: ${this.options.redactor.redact(result.resultText).slice(0, 300)}`,
					);
				}
				const turn = { prompt: text, events, result };
				this.turns.push(turn);
				return turn;
			}
			if (this.exited) {
				throw new Error(
					`claude exited during the turn: ${this.options.redactor.redact(this.stderr).slice(-500)}`,
				);
			}
			await this.nextEvent(deadline);
		}
	}

	/** total_cost_usd is the session's running total: the last turn's. */
	get costUsd(): number {
		return this.turns.at(-1)?.result.costUsd ?? 0;
	}

	/** Ends the session (stdin closed), killed if it does not exit in time. */
	async close(): Promise<void> {
		const proc = this.proc;
		if (!proc || this.exited) return;
		try {
			(proc.stdin as import("bun").FileSink).end();
		} catch {
			// already closed
		}
		const timer = setTimeout(() => proc.kill("SIGTERM"), scaled(15_000));
		const hard = setTimeout(() => proc.kill("SIGKILL"), scaled(25_000));
		await proc.exited;
		clearTimeout(timer);
		clearTimeout(hard);
	}

	stderrText(): string {
		return this.options.redactor.redact(this.stderr);
	}
}
