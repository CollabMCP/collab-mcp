// An interactive Claude Code session in tmux, plus what the harness does as
// its user: answers permission prompts for the sending tools only (any
// prompt for another tool is recorded and refused), answers collab dialogs
// with keys, and reads the session transcript for the facts.

import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { type ClaudeDevice, statusLineCost, statusLineFile } from "./claude.ts";
import { type Harness, killProcessesUnder } from "./harness.ts";
import { parseLines, type StreamEvent } from "./stream.ts";
import { TmuxSession } from "./tmux.ts";
import { pause, scaled, TimeoutError } from "./util.ts";

/**
 * An idle session: an empty prompt line (the prompt mark at column 0 with
 * nothing typed; past prompts in the history have text after it, dialogs and
 * menus indent theirs) and no turn in progress.
 */
export function isReady(screen: string): boolean {
	return (
		/^\u276F\s*$/m.test(screen) &&
		/mode on/.test(screen) &&
		!/esc to interrupt/i.test(screen) &&
		!/requests your input|Do you want to proceed\?/.test(screen)
	);
}
/** Claude Code's permission prompt for a tool call. */
const PERMISSION = /Do you want to proceed\?/;
/** An MCP elicitation (collab dialog). */
const DIALOG = /requests your input/;

/** The dialog's cursor on the Accept button. */
const ON_ACCEPT = /\u276F Accept/;

/** The line holding the dialog cursor. */
function cursorLine(screen: string): string {
	const dialog = screen.slice(Math.max(0, screen.search(DIALOG)));
	return /^.*\u276F.*$/m.exec(dialog)?.[0] ?? "";
}

/** A permission prompt's tool and arguments (to tell two prompts apart). */
function promptBlock(screen: string): string {
	const i = screen.search(/Tool use/);
	const j = screen.search(PERMISSION);
	return i >= 0 && j > i ? screen.slice(i, j) : "";
}

/** Above the connector's 400 ms fast-accept limit: a person reading. */
const READ_DELAY_MS = 1200;

export interface PermissionPrompt {
	/** Tool title as shown, e.g. "Task Update". */
	title: string;
	answered: "yes" | "refused";
}

export interface DialogSeen {
	/** Answered with choose() (not closed by anything else). */
	answered: boolean;
	/** Line 1 of the dialog message, e.g. "collab: task from 'alice' ...". */
	head: string;
	/** The whole visible dialog (redacted when saved). */
	screen: string;
}

/** Tool title in a permission prompt -> collab tool name. */
export function promptTool(screen: string): string | undefined {
	const m = /plugin:collab:collab\s+[-\u2014]+\s+(.+?)\s+Tool\b/.exec(screen);
	return m?.[1]?.trim();
}

/** The first line of the collab dialog on screen, if any. */
export function dialogHead(screen: string): string | undefined {
	if (!DIALOG.test(screen)) return undefined;
	const after = screen.slice(screen.search(DIALOG));
	const m = /^\s*(collab: .*)$/m.exec(after);
	return m?.[1]?.trim();
}

export class InteractiveSession {
	readonly sessionId = randomUUID();
	readonly device: ClaudeDevice;
	readonly tmux: TmuxSession;
	readonly prompts: PermissionPrompt[] = [];
	readonly dialogs: DialogSeen[] = [];
	/** Titles of tools whose permission prompt the user answers with yes. */
	private readonly allow: Set<string>;
	private readonly h: Harness;
	/** The dialog open at the last look, if any. */
	private openDialog: DialogSeen | undefined;
	/** Looks in a row without a dialog (a redraw can hide it for a frame). */
	private noDialogLooks = 0;

	constructor(
		h: Harness,
		device: ClaudeDevice,
		name: string,
		options: { answerPromptsFor?: string[]; args?: string[] } = {},
	) {
		this.h = h;
		this.device = device;
		this.allow = new Set(options.answerPromptsFor ?? []);
		const command = [h.claudeBin, "--session-id", this.sessionId];
		if (h.model) command.push("--model", h.model);
		command.push(...(options.args ?? []));
		this.tmux = new TmuxSession({
			socket: join(h.workDir, `${name}.tmux`),
			cwd: device.projectDir,
			env: device.env(),
			secretVars: [h.auth.envVar],
			command,
			logFile: join(h.transcriptsDir, `${name}.screens.txt`),
			redactor: h.redactor,
		});
	}

	async start(): Promise<void> {
		rmSync(statusLineFile(this.device), { force: true });
		this.tmux.start();
		await this.tmux.waitFor(isReady, 60_000, `${this.device.name} ready`);
	}

	/** Types a prompt and submits it. */
	async say(text: string): Promise<void> {
		await this.tmux.waitFor(isReady, 60_000, `${this.device.name} idle`);
		this.tmux.type(text);
		await this.tmux.waitFor(
			(s) => s.includes(text.slice(0, 40)),
			10_000,
			"the prompt to be typed",
		);
		this.tmux.keys("Enter");
	}

	/**
	 * Records each dialog once per showing: a new one when a dialog is seen
	 * while none was open (or another one). A dialog counts as closed after
	 * choose() saw it close, or after two looks in a row without it.
	 */
	private observe(screen: string): string {
		const head = dialogHead(screen);
		if (!head) {
			if (++this.noDialogLooks >= 2) this.openDialog = undefined;
			return screen;
		}
		this.noDialogLooks = 0;
		if (this.openDialog?.head !== head) {
			this.openDialog = { head, screen, answered: false };
			this.dialogs.push(this.openDialog);
		}
		return screen;
	}

	/**
	 * One look at the screen: answers a permission prompt if one is open
	 * (yes for the scenario's sending tools, refused otherwise). Returns the
	 * screen.
	 */
	async tick(): Promise<string> {
		const screen = this.observe(this.tmux.screen());
		if (PERMISSION.test(screen)) {
			const title = promptTool(screen) ?? "(not a collab tool)";
			await pause(READ_DELAY_MS);
			if (this.allow.has(title)) {
				this.prompts.push({ title, answered: "yes" });
				this.tmux.keys("Enter"); // "1. Yes" is preselected
			} else {
				this.prompts.push({ title, answered: "refused" });
				this.tmux.keys("Escape");
			}
			// Closed, or the next queued prompt (parallel calls) replaced it:
			// the caller's loop handles that one.
			const block = promptBlock(screen);
			await this.tmux.waitFor(
				(s) => !PERMISSION.test(s) || promptBlock(s) !== block,
				15_000,
				"the permission prompt to close",
			);
		}
		return this.observe(this.tmux.screen());
	}

	/**
	 * Lets the session run (answering permission prompts) until `until`
	 * holds for the screen or the transcript.
	 */
	async runUntil(
		until: (screen: string) => boolean,
		timeoutMs: number,
		what: string,
	): Promise<string> {
		const end = Date.now() + scaled(timeoutMs);
		for (;;) {
			const screen = await this.tick();
			if (until(screen)) return screen;
			if (this.tmux.dead()) throw new Error(`claude exited before ${what}`);
			if (Date.now() > end)
				throw new TimeoutError(`timed out waiting for ${what}`);
			await pause(400);
		}
	}

	/** Waits for a collab dialog (answering permission prompts meanwhile). */
	async waitDialog(match: RegExp, timeoutMs: number): Promise<DialogSeen> {
		const screen = await this.runUntil(
			(s) => match.test(dialogHead(s) ?? ""),
			timeoutMs,
			`a dialog ${match}`,
		);
		const head = dialogHead(screen) ?? "";
		const seen = this.dialogs.findLast((d) => d.head === head);
		if (!seen) throw new Error(`dialog not recorded: ${head}`);
		return seen;
	}

	/**
	 * Answers the open dialog like a person: reads it (above the fast-accept
	 * limit), opens the choice field, picks option `index`, then Accept.
	 * Every key waits for its effect on screen.
	 */
	async choose(index: number, optionLabel: RegExp): Promise<void> {
		const t = this.tmux;
		await pause(READ_DELAY_MS);
		t.keys("Right");
		await t.waitFor(/Space to select/, 10_000, "the options to open");
		for (let i = 0; i < index; i++) t.keys("Down");
		t.keys("Space");
		await t.waitFor(
			(s) => new RegExp(`\u2714 .*: .*${optionLabel.source}`).test(s),
			10_000,
			`option ${optionLabel} to be selected`,
		);
		// One Down at a time, each waiting for the cursor to move, so no key
		// is queued behind a slow redraw.
		for (let i = 0; i < 4 && !ON_ACCEPT.test(t.screen()); i++) {
			const before = cursorLine(t.screen());
			t.keys("Down");
			await t.waitFor(
				(s) => cursorLine(s) !== before,
				10_000,
				"the cursor to move",
			);
		}
		await t.waitFor(ON_ACCEPT, 10_000, "the Accept button");
		t.keys("Enter");
		await t.waitFor((s) => !DIALOG.test(s), 15_000, "the dialog to close");
		if (this.openDialog) this.openDialog.answered = true;
		this.openDialog = undefined;
	}

	/** The session transcript (JSONL entries), [] before it exists. */
	transcript(): StreamEvent[] {
		const projects = join(this.device.configDir, "projects");
		if (!existsSync(projects)) return [];
		for (const dir of readdirSync(projects)) {
			const f = join(projects, dir, `${this.sessionId}.jsonl`);
			if (existsSync(f)) return parseLines(readFileSync(f, "utf8"));
		}
		return [];
	}

	/** Saves the transcript (redacted) next to the screens. */
	saveTranscript(name: string): string {
		const lines = this.transcript().map((e) => JSON.stringify(e));
		return this.h.save(`${name}.session.jsonl`, `${lines.join("\n")}\n`);
	}

	get costUsd(): number {
		return statusLineCost(this.device);
	}

	/**
	 * Ends the session; then nothing of it may run on: its MCP server and
	 * watcher (their working dir is the project folder) are killed if left.
	 */
	async close(): Promise<void> {
		await this.tmux.close();
		killProcessesUnder(this.device.projectDir);
	}
}
