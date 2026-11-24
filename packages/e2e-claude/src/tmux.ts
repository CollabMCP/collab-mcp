// Interactive Claude Code in a pseudo-terminal: one tmux server per session
// on a private socket in the work dir. The screen is read with capture-pane
// (what a person sees, after the terminal emulation), keys are sent with
// send-keys. Readiness is always detected by screen content; polling only
// observes, it never orders.
//
// The environment (with the credential) reaches the pane through the tmux
// server's environment, never through a command line.

import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { trackPid, untrackPid } from "./cleanup.ts";
import type { Redactor } from "./redact.ts";
import { pause, scaled, TimeoutError } from "./util.ts";

export interface TmuxOptions {
	socket: string;
	cwd: string;
	env: Record<string, string>;
	command: string[];
	cols?: number;
	rows?: number;
	/** Screen snapshots (redacted, changes only) are appended here. */
	logFile: string;
	redactor: Redactor;
	/**
	 * Variables removed from the tmux server environment once the pane has
	 * started (the pane keeps them): processes in the pane get TMUX and could
	 * otherwise read them back with show-environment.
	 */
	secretVars?: string[];
}

export class TmuxSession {
	private readonly o: TmuxOptions;
	private pids: number[] = [];
	private lastLogged = "";
	private closed = false;

	constructor(options: TmuxOptions) {
		this.o = options;
	}

	private tmux(args: string[], env?: Record<string, string>) {
		const r = spawnSync("tmux", ["-S", this.o.socket, ...args], {
			encoding: "utf8",
			timeout: 30_000,
			env: env ?? { PATH: process.env.PATH ?? "/usr/bin:/bin" },
		});
		return { status: r.status ?? -1, out: r.stdout ?? "", err: r.stderr ?? "" };
	}

	start(): void {
		const cols = String(this.o.cols ?? 160);
		const rows = String(this.o.rows ?? 50);
		const r = this.tmux(
			[
				"-f",
				"/dev/null",
				"new-session",
				"-d",
				"-s",
				"main",
				"-x",
				cols,
				"-y",
				rows,
				"-c",
				this.o.cwd,
				"--",
				...this.o.command,
			],
			{ ...this.o.env, TERM: "xterm-256color" },
		);
		if (r.status !== 0) {
			throw new Error(`tmux new-session failed: ${r.err.trim()}`);
		}
		for (const v of this.o.secretVars ?? []) {
			this.tmux(["set-environment", "-g", "-u", v]);
			this.tmux(["set-environment", "-t", "main", "-u", v]);
		}
		// Keep the pane (and its last screen) when claude exits.
		this.tmux(["set-option", "-t", "main", "remain-on-exit", "on"]);
		const info = this.tmux([
			"display-message",
			"-p",
			"-t",
			"main",
			"#{pid} #{pane_pid}",
		]);
		for (const p of info.out.trim().split(/\s+/)) {
			const pid = Number(p);
			if (Number.isInteger(pid) && pid > 0) {
				this.pids.push(pid);
				trackPid(pid);
			}
		}
	}

	/** The visible screen as plain text (wrapped lines joined). */
	screen(): string {
		const r = this.tmux(["capture-pane", "-p", "-J", "-t", "main"]);
		const text = r.out.replace(/[ \t]+$/gm, "");
		if (text !== this.lastLogged) {
			this.lastLogged = text;
			try {
				appendFileSync(
					this.o.logFile,
					`\n===== ${new Date().toISOString()} =====\n${this.o.redactor.redact(text)}\n`,
					{ mode: 0o600 },
				);
			} catch {
				// best effort
			}
		}
		return text;
	}

	/** Whether the pane's process (claude) has exited. */
	dead(): boolean {
		const r = this.tmux([
			"display-message",
			"-p",
			"-t",
			"main",
			"#{pane_dead}",
		]);
		return r.status !== 0 || r.out.trim() === "1";
	}

	/** Types text literally (no key names), without Enter. */
	type(text: string): void {
		this.tmux(["send-keys", "-t", "main", "-l", text]);
	}

	/** Sends key names (Enter, Down, Up, Escape, Tab, Space, C-c ...). */
	keys(...names: string[]): void {
		this.tmux(["send-keys", "-t", "main", ...names]);
	}

	/**
	 * Waits until the screen matches `pattern` (scaled timeout); returns the
	 * screen. Fails early when claude exited.
	 */
	async waitFor(
		pattern: RegExp | ((screen: string) => boolean),
		timeoutMs: number,
		what: string,
	): Promise<string> {
		const test =
			typeof pattern === "function" ? pattern : (s: string) => pattern.test(s);
		const end = Date.now() + scaled(timeoutMs);
		for (;;) {
			const s = this.screen();
			if (test(s)) return s;
			if (this.dead()) {
				throw new Error(`claude exited while waiting for ${what}`);
			}
			if (Date.now() > end) {
				throw new TimeoutError(`timed out waiting for ${what}`);
			}
			await pause(300);
		}
	}

	/** Waits for a screen state or the deadline, whichever comes first. */
	private async settle(
		test: (screen: string) => boolean,
		timeoutMs: number,
	): Promise<void> {
		const end = Date.now() + scaled(timeoutMs);
		while (!this.dead() && !test(this.screen()) && Date.now() < end) {
			await pause(200);
		}
	}

	/**
	 * Ends claude the way a user does (Ctrl-C twice), so its MCP server and
	 * watcher shut down cleanly, then removes the tmux server.
	 */
	async close(): Promise<void> {
		if (this.closed) return;
		this.closed = true;
		this.screen();
		if (!this.dead()) {
			// Close an open dialog or prompt first, else the first Ctrl-C only
			// closes that one.
			const open = (s: string) =>
				/requests your input|Do you want to proceed\?/.test(s);
			for (let i = 0; i < 3 && open(this.screen()); i++) {
				this.keys("Escape");
				await this.settle((s) => !open(s), 5_000);
			}
			this.keys("C-c");
			await this.settle((s) => /again to exit/i.test(s), 5_000);
			this.keys("C-c");
			const end = Date.now() + scaled(10_000);
			while (!this.dead() && Date.now() < end) await pause(250);
		}
		this.screen();
		this.tmux(["kill-server"]);
		for (const pid of this.pids) {
			try {
				process.kill(pid, "SIGKILL");
			} catch {
				// gone
			}
			untrackPid(pid);
		}
	}
}
