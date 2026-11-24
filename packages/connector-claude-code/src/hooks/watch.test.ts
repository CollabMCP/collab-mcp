import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scaled } from "@collab-mcp/client-core/testing";
import {
	type DeviceView,
	readHookState,
	writeConnectionMarker,
} from "@collab-mcp/connector-core";
import {
	runConnector,
	SECRET,
	SESSION_ID,
	type TestDevice,
	testDevice,
} from "../fixtures/device.ts";
import { createClaudeCodeHookHandlers } from "./handlers.ts";
import {
	claudeCodeVersion,
	findClaudeProcess,
	type ProcessProbe,
	trackProcess,
	WAKE_EXIT_CODE,
	type WatchOptions,
	watch,
	watchBlockedReason,
} from "./watch.ts";
import {
	parseWatchLog,
	readWatchExit,
	watcherStatus,
	watcherStatusText,
} from "./watch-status.ts";

let dev: TestDevice;
beforeEach(async () => {
	dev = await testDevice();
});
afterEach(() => dev.close());

/** The hook log of the test device ("" when nothing was logged). */
function hookLog(): string {
	try {
		return readFileSync(join(dev.dataDir, "hook-errors.log"), "utf8");
	} catch {
		return "";
	}
}

/** The fixture's view; closing it is left to the fixture. */
const shared = (): DeviceView => ({ ...dev.view, close: () => {} });

function options(over: Partial<WatchOptions> = {}): WatchOptions {
	return {
		env: dev.env,
		platform: process.platform,
		payload: { session_id: SESSION_ID, hook_event_name: "Stop" },
		now: () => dev.clock.t,
		pollMs: 1,
		budgetMs: 60_000,
		openView: async () => shared(),
		parentAlive: () => true,
		...over,
	};
}

/** Options without the parentAlive override: the process tree decides. */
function treeOptions(over: Partial<WatchOptions> = {}): WatchOptions {
	const o = options(over);
	delete o.parentAlive;
	return o;
}

/** A sleep that runs `step` before each poll and advances the clock. */
function steps(...actions: Array<() => void>): (ms: number) => Promise<void> {
	let i = 0;
	return async (ms) => {
		actions[i++]?.();
		dev.clock.t += ms;
	};
}

describe("watch guard", () => {
	test("reads the Claude Code version from AI_AGENT when it is there", () => {
		expect(
			claudeCodeVersion({ AI_AGENT: "claude-code_2-1-326_harness" }),
		).toEqual([2, 1, 326]);
		expect(claudeCodeVersion({ AI_AGENT: "something-else" })).toBeUndefined();
		expect(claudeCodeVersion({})).toBeUndefined();
	});

	test("off with COLLAB_WATCH=0 or on a Claude Code known to be too old", () => {
		expect(watchBlockedReason({ COLLAB_WATCH: "0" })).toBe("disabled");
		expect(
			watchBlockedReason({ AI_AGENT: "claude-code_2-1-325_harness" }),
		).toBe("old_claude_code");
		expect(
			watchBlockedReason({ AI_AGENT: "claude-code_1-9-999_harness" }),
		).toBe("old_claude_code");
		expect(
			watchBlockedReason({ AI_AGENT: "claude-code_2-1-326_harness" }),
		).toBeUndefined();
		expect(
			watchBlockedReason({ AI_AGENT: "claude-code_3-0-0_x" }),
		).toBeUndefined();
		// Unknown version: may run.
		expect(watchBlockedReason({})).toBeUndefined();
	});
});

describe("watch", () => {
	test("wakes for an item that arrives later, once, with ids and no content or names", async () => {
		const bob = dev.addContact("bob-the-sender");
		let itemId = "";
		const out = await watch(
			options({
				sleep: steps(
					() => {},
					() => {
						itemId = dev.deliver(bob, "message").itemId;
					},
				),
			}),
		);
		expect(out.kind).toBe("wake");
		if (out.kind !== "wake") return;
		expect(out.text).toContain("collab: new for this session: 1 message.");
		expect(out.text).toContain(`- message: item=${itemId} from=${bob}`);
		expect(out.text).toContain("Say nothing about collab itself");
		expect(out.text).not.toContain(SECRET);
		expect(out.text).not.toContain("bob-the-sender");
		// Reported: the next prompt hook does not repeat it.
		const state = readHookState(dev.stateDir, dev.instanceId, dev.clock.t);
		expect(Object.keys(state.reported)).toEqual([`${bob}/${itemId}`]);
		const handlers = createClaudeCodeHookHandlers({
			openView: async () => shared(),
			now: () => dev.clock.t,
		});
		const prompt = await handlers["user-prompt-submit"](
			{
				event: "user-prompt-submit",
				payload: {},
				harnessSessionId: SESSION_ID,
				alreadyContinued: false,
			},
			{
				env: dev.env,
				platform: process.platform,
				signal: new AbortController().signal,
				limits: { maxContextChars: 10_000 },
			},
		);
		expect(prompt.context).toBeUndefined();
	});

	test("the stop hook and the watcher never both report an item", async () => {
		const bob = dev.addContact("bob");
		dev.deliver(bob, "message");
		const handlers = createClaudeCodeHookHandlers({
			openView: async () => shared(),
			now: () => dev.clock.t,
		});
		const stop = await handlers.stop(
			{
				event: "stop",
				payload: {},
				harnessSessionId: SESSION_ID,
				alreadyContinued: false,
			},
			{
				env: dev.env,
				platform: process.platform,
				signal: new AbortController().signal,
				limits: { maxContextChars: 10_000 },
			},
		);
		expect(stop.continueReason).toContain("1 message");
		// The watcher started by the same Stop finds nothing new: it ends at
		// its budget instead of waking the session a second time.
		expect(await watch(options({ budgetMs: 3, sleep: steps() }))).toEqual({
			kind: "quiet",
			reason: "budget",
		});
	});

	test("does not wake a paused session; wakes after the resume", async () => {
		const bob = dev.addContact("bob");
		dev.deliver(bob, "message");
		dev.view.dispatcher.setInstancePaused(dev.instanceId, true);
		expect(await watch(options({ budgetMs: 3, sleep: steps() }))).toEqual({
			kind: "quiet",
			reason: "budget",
		});
		dev.view.dispatcher.setInstancePaused(dev.instanceId, false);
		dev.view.dispatcher.setDevicePaused(true);
		expect((await watch(options({ budgetMs: 3, sleep: steps() }))).kind).toBe(
			"quiet",
		);
		dev.view.dispatcher.setDevicePaused(false);
		expect((await watch(options())).kind).toBe("wake");
	});

	test("uses the device's report style", async () => {
		const bob = dev.addContact("bob");
		dev.view.store.db.transaction((tx) =>
			tx
				.prepare(
					"INSERT INTO meta (key, value) VALUES ('report_style', 'interpreted')",
				)
				.run(),
		);
		dev.deliver(bob, "message");
		const out = await watch(options());
		expect(out.kind === "wake" && out.text).toContain("give its gist");
	});

	test("holds task requests while the session is offline, wakes once it is back", async () => {
		const bob = dev.addContact("bob");
		writeConnectionMarker(dev.stateDir, dev.instanceId, false, dev.clock.t);
		dev.deliver(bob, "task", { approval: true });
		let polls = 0;
		const out = await watch(
			options({
				sleep: async (ms) => {
					polls++;
					dev.clock.t += ms;
					if (polls === 3) {
						writeConnectionMarker(
							dev.stateDir,
							dev.instanceId,
							true,
							dev.clock.t,
						);
					}
				},
			}),
		);
		expect(polls).toBe(3);
		expect(out.kind === "wake" && out.text).toContain("call open_task");
	});

	test("one watcher per session: a second one exits while the first is alive", async () => {
		const lock = join(dev.stateDir, `watch-${SESSION_ID}.pid`);
		mkdirSync(dev.stateDir, { recursive: true });
		writeFileSync(lock, "4242");
		const busy = await watch(options({ processAlive: () => true }));
		expect(busy).toEqual({ kind: "quiet", reason: "already_watching" });
		// A dead owner's lock is taken over; the lock is released afterwards.
		dev.deliver(dev.addContact("bob"), "message");
		const taken = await watch(options({ processAlive: () => false }));
		expect(taken.kind).toBe("wake");
		expect(existsSync(lock)).toBe(false);
	});

	test("a blocked watcher exits at once without touching the store", async () => {
		let opened = false;
		const out = await watch(
			options({
				env: { ...dev.env, AI_AGENT: "claude-code_2-0-1_harness" },
				openView: async () => {
					opened = true;
					return shared();
				},
			}),
		);
		expect(out).toEqual({ kind: "quiet", reason: "old_claude_code" });
		expect(opened).toBe(false);
		// Recorded for /collab:status and doctor, and logged.
		expect(readWatchExit(dev.stateDir, SESSION_ID)).toMatchObject({
			reason: "old_claude_code",
			claudeCode: "2.0.1",
		});
		expect(hookLog()).toContain(
			`watch old_claude_code session=${SESSION_ID.slice(0, 8)} ran=0s claude_code=2.0.1`,
		);
	});

	test("ends quietly when the harness is gone, the budget runs out or there is no session", async () => {
		expect(await watch(options({ parentAlive: () => false }))).toEqual({
			kind: "quiet",
			reason: "harness_gone",
		});
		expect(await watch(options({ budgetMs: 5, sleep: steps() }))).toEqual({
			kind: "quiet",
			reason: "budget",
		});
		expect(await watch(options({ payload: {} }))).toEqual({
			kind: "quiet",
			reason: "no_session",
		});
	});

	test("waits for the session's MCP server to register", async () => {
		const bob = dev.addContact("bob");
		dev.deliver(bob, "message");
		let polls = 0;
		const out = await watch(
			options({
				payload: {
					session_id: "fresh-session",
					hook_event_name: "SessionStart",
					source: "startup",
				},
				sleep: async (ms) => {
					polls++;
					dev.clock.t += ms;
					if (polls === 2) {
						dev.view.dispatcher.rebindHarnessSession(
							dev.instanceId,
							"fresh-session",
						);
					}
				},
			}),
		);
		expect(polls).toBe(2);
		expect(out.kind).toBe("wake");
	});

	test("the command exits 2 with the text on stderr, and 0 without a store", async () => {
		const bob = dev.addContact("bob");
		dev.deliver(bob, "message");
		// The command opens its own store; give it a session id it can find.
		const r = await runConnector(["watch"], {
			env: dev.env,
			stdin: JSON.stringify({
				session_id: SESSION_ID,
				hook_event_name: "Stop",
			}),
		});
		expect(r.code).toBe(WAKE_EXIT_CODE);
		expect(r.stdout).toBe("");
		expect(r.stderr).toContain("collab: new for this session: 1 message.");
		const none = await runConnector(["watch"], {
			env: { COLLAB_DATA_DIR: join(dev.root, "nothing-here") },
			stdin: JSON.stringify({ session_id: SESSION_ID }),
		});
		expect(none).toEqual({ code: 0, stdout: "", stderr: "" });
	});
});

describe("finding the Claude Code process", () => {
	const names: Record<number, string> = { 10: "sh", 20: "claude", 30: "zsh" };
	const nameOf = (pid: number) => names[pid];

	test("walks past a wrapper to the closest ancestor named claude", () => {
		expect(findClaudeProcess({ ancestors: [10, 20, 30], nameOf })).toBe(20);
		expect(findClaudeProcess({ ancestors: [10, 30], nameOf })).toBeUndefined();
	});

	test("CLAUDE_PID is a fallback: the closest claude ancestor wins (nested sessions)", () => {
		const nested: Record<number, string> = {
			10: "sh",
			20: "claude",
			40: "claude",
		};
		// Inner claude 20 below an outer claude 40 whose pid was inherited.
		expect(
			findClaudeProcess({
				ancestors: [10, 20, 40],
				envPid: "40",
				nameOf: (p) => nested[p],
			}),
		).toBe(20);
		expect(
			findClaudeProcess({ ancestors: [10, 30], envPid: "30", nameOf }),
		).toBe(30);
		expect(
			findClaudeProcess({ ancestors: [10, 30], envPid: "30", nameOf }),
		).toBe(30);
		// Not an ancestor any more (reparented) but still the claude process.
		expect(findClaudeProcess({ ancestors: [1], envPid: "20", nameOf })).toBe(
			20,
		);
		// Neither: ignored; malformed values too.
		expect(
			findClaudeProcess({ ancestors: [10, 20], envPid: "99", nameOf }),
		).toBe(20);
		expect(
			findClaudeProcess({ ancestors: [10, 20], envPid: "1; rm", nameOf }),
		).toBe(20);
	});

	test("the instance's harness pid is used when the tree does not say", () => {
		expect(
			findClaudeProcess({ ancestors: [10, 30], instancePid: 77, nameOf }),
		).toBe(77);
		expect(
			findClaudeProcess({ ancestors: [10, 30], instancePid: 1, nameOf }),
		).toBeUndefined();
	});

	test("a tracked process is gone when it exits, turns zombie or its pid is reused", () => {
		let identity: { alive: boolean; start?: string } = {
			alive: true,
			start: "100",
		};
		const probe = { identityOf: () => identity, alive: () => true };
		const alive = trackProcess(20, probe);
		expect(alive()).toBe(true);
		identity = { alive: true, start: "999" };
		expect(alive()).toBe(false);
		identity = { alive: false };
		expect(alive()).toBe(false);
		// Platforms without identities: kill(pid, 0).
		let up = true;
		const fallback = trackProcess(20, {
			identityOf: () => undefined,
			alive: () => up,
		});
		expect(fallback()).toBe(true);
		up = false;
		expect(fallback()).toBe(false);
	});
});

describe("watch with a wrapper between Claude Code and the hook", () => {
	/** A process tree: watcher -> wrapper 10 -> claude 20. */
	function tree() {
		const state = { ppid: 10, claudeAlive: true };
		const names: Record<number, string> = { 10: "sh", 20: "claude", 30: "zsh" };
		const probe: Partial<ProcessProbe> = {
			ancestors: () => [10, 20, 30],
			nameOf: (pid) => names[pid],
			identityOf: (pid) =>
				pid === 20
					? state.claudeAlive
						? { alive: true, start: "5" }
						: { alive: false }
					: undefined,
			ppid: () => state.ppid,
		};
		return { state, probe };
	}

	test("keeps watching when the wrapper exits, ends when Claude Code exits", async () => {
		const { state, probe } = tree();
		const bob = dev.addContact("bob");
		let polls = 0;
		const out = await watch(
			treeOptions({
				probe,
				startPpid: 10,
				sleep: async (ms) => {
					polls++;
					dev.clock.t += ms;
					// The wrapper exits: the watcher is reparented.
					if (polls === 1) state.ppid = 1;
					if (polls === 3) dev.deliver(bob, "message");
				},
			}),
		);
		expect(out.kind).toBe("wake");
		const gone = await watch(
			treeOptions({
				probe,
				startPpid: 10,
				sleep: async (ms) => {
					dev.clock.t += ms;
					state.claudeAlive = false;
				},
			}),
		);
		expect(gone).toEqual({ kind: "quiet", reason: "harness_gone" });
		const log = parseWatchLog(hookLog());
		expect(log.map((e) => e.reason)).toEqual(["harness_gone"]);
		expect(log[0]?.detail).toMatch(
			new RegExp(`^session=${SESSION_ID.slice(0, 8)} ran=\\d+s$`),
		);
	});

	test("without a claude ancestor it watches the parent, then the instance's harness pid", async () => {
		const state = { ppid: 10 };
		const probe: Partial<ProcessProbe> = {
			ancestors: () => [10, 30],
			nameOf: () => "sh",
			identityOf: () => undefined,
			alive: (pid) => pid === 4242,
			ppid: () => state.ppid,
		};
		dev.view.dispatcher.register({
			instanceId: dev.instanceId,
			canPrompt: true,
			harness: "claude-code",
			harnessSessionId: SESSION_ID,
			harnessPid: 4242,
			workspace: { folders: [dev.root] },
		});
		const out = await watch(
			treeOptions({
				probe,
				startPpid: 10,
				budgetMs: 5,
				sleep: async (ms) => {
					dev.clock.t += ms;
					state.ppid = 1;
				},
			}),
		);
		// The instance's harness pid (alive) was adopted: the parent change
		// did not end it, the budget did.
		expect(out).toEqual({ kind: "quiet", reason: "budget" });
		// Normal ends are not logged.
		expect(hookLog()).toBe("");
	});

	test("a dead harness pid of an earlier process of the session is not adopted", async () => {
		const probe: Partial<ProcessProbe> = {
			ancestors: () => [10, 30],
			nameOf: () => "sh",
			identityOf: () => undefined,
			alive: () => false,
			ppid: () => 10,
		};
		dev.view.dispatcher.register({
			instanceId: dev.instanceId,
			canPrompt: true,
			harness: "claude-code",
			harnessSessionId: SESSION_ID,
			harnessPid: 999,
			workspace: { folders: [dev.root] },
		});
		const out = await watch(
			treeOptions({ probe, startPpid: 10, budgetMs: 5, sleep: steps() }),
		);
		expect(out).toEqual({ kind: "quiet", reason: "budget" });
	});

	test("with a stable parent (e.g. a subreaper) but no Claude Code found, it ends after the search time", async () => {
		const probe: Partial<ProcessProbe> = {
			ancestors: () => [500],
			nameOf: () => "systemd",
			identityOf: () => undefined,
			ppid: () => 500,
		};
		const out = await watch(
			treeOptions({
				probe,
				startPpid: 500,
				budgetMs: 60 * 60_000,
				payload: { session_id: "unknown-session", hook_event_name: "Stop" },
				sleep: async () => {
					dev.clock.t += 60_000;
				},
			}),
		);
		expect(out).toEqual({ kind: "quiet", reason: "harness_unknown" });
	});

	test("an orphan that finds no Claude Code process ends after a while", async () => {
		const probe: Partial<ProcessProbe> = {
			ancestors: () => [],
			nameOf: () => undefined,
			identityOf: () => undefined,
			ppid: () => 1,
		};
		const out = await watch(
			treeOptions({
				probe,
				startPpid: 1,
				budgetMs: 60 * 60_000,
				payload: { session_id: "unknown-session", hook_event_name: "Stop" },
				sleep: async () => {
					dev.clock.t += 60_000;
				},
			}),
		);
		expect(out).toEqual({ kind: "quiet", reason: "harness_unknown" });
	});
});

describe("watcher records", () => {
	test("status: active while a watcher holds the lock, else the last end", async () => {
		expect(watcherStatus(dev.stateDir, SESSION_ID, () => true)).toEqual({
			running: false,
		});
		await watch(options({ parentAlive: () => false }));
		const st = watcherStatus(dev.stateDir, SESSION_ID, () => false);
		expect(st.lastExit?.reason).toBe("harness_gone");
		expect(watcherStatusText(st, dev.clock.t)).toContain(
			"ended abnormally: harness_gone",
		);
		mkdirSync(dev.stateDir, { recursive: true });
		writeFileSync(join(dev.stateDir, `watch-${SESSION_ID}.pid`), "4242");
		expect(watcherStatus(dev.stateDir, SESSION_ID, () => true)).toEqual({
			running: true,
			pid: 4242,
		});
		rmSync(join(dev.stateDir, `watch-${SESSION_ID}.pid`));
		await watch(options({ budgetMs: 2, sleep: steps() }));
		const normal = watcherStatus(dev.stateDir, SESSION_ID, () => false);
		expect(watcherStatusText(normal, dev.clock.t)).toContain("ended normally");
	});

	test("a standing refusal is logged once, not at every Stop; old records are ignored by status", async () => {
		const off = { ...dev.env, COLLAB_WATCH: "0" };
		await watch(options({ env: off }));
		await watch(options({ env: off }));
		expect(parseWatchLog(hookLog()).map((e) => e.reason)).toEqual(["disabled"]);
		const st = watcherStatus(dev.stateDir, SESSION_ID, () => false);
		expect(watcherStatusText(st, dev.clock.t, dev.clock.t + 1)).toContain(
			"none ended since this session started",
		);
	});

	test("normal ends stay out of the log unless COLLAB_WATCH_DEBUG=1", async () => {
		await watch(options({ budgetMs: 2, sleep: steps() }));
		expect(hookLog()).toBe("");
		await watch(
			options({
				env: { ...dev.env, COLLAB_WATCH_DEBUG: "1" },
				budgetMs: 2,
				sleep: steps(),
			}),
		);
		expect(parseWatchLog(hookLog()).map((e) => e.reason)).toEqual([
			"start",
			"budget",
		]);
	});

	test("an error is logged and recorded by code only", async () => {
		const out = watch(
			options({
				openView: async () => {
					throw Object.assign(new Error("secret text /home/x"), {
						code: "SQLITE_BUSY",
					});
				},
			}),
		);
		await expect(out).rejects.toThrow();
		const log = hookLog();
		expect(log).toContain("watch error_SQLITE_BUSY session=");
		expect(log).not.toContain("secret");
		expect(log).not.toContain("/home/x");
		expect(readWatchExit(dev.stateDir, SESSION_ID)).toMatchObject({
			reason: "error",
			code: "SQLITE_BUSY",
		});
	});
});

describe.skipIf(process.platform !== "linux")(
	"real process tree (Linux)",
	() => {
		test(
			"a watcher below a wrapper follows claude, not its parent",
			async () => {
				const dir = mkdtempSync(join(tmpdir(), "collab-tree-"));
				try {
					// A shell started as "claude" (its process name) starts a wrapper
					// shell that backgrounds the probe and exits.
					const claude = join(dir, "claude");
					symlinkSync("/bin/sh", claude);
					const probe = new URL(
						"../fixtures/watch-tree-probe.ts",
						import.meta.url,
					).pathname;
					const signal = join(dir, "found");
					const wrapper = `'${process.execPath}' '${probe}' '${signal}' & while [ ! -f '${signal}' ]; do sleep 0.05; done; exit 0`;
					const proc = Bun.spawn(
						[claude, "-c", `/bin/sh -c "${wrapper}"; sleep 30`],
						{ stdout: "pipe", stderr: "ignore" },
					);
					const lines: string[] = [];
					const reader = proc.stdout.getReader();
					const decoder = new TextDecoder();
					let buffered = "";
					const next = async (want: string) => {
						const deadline = Date.now() + scaled(10_000);
						while (!lines.some((l) => l.startsWith(want))) {
							if (Date.now() > deadline) throw new Error(`no "${want}"`);
							const r = await reader.read();
							if (r.done) throw new Error(`ended before "${want}"`);
							buffered += decoder.decode(r.value);
							const parts = buffered.split("\n");
							buffered = parts.pop() ?? "";
							lines.push(...parts);
						}
					};
					try {
						await next("found");
						expect(lines[0]).toBe(`found ${proc.pid}`);
						await next("reparented");
						expect(lines).not.toContain("gone");
						proc.kill("SIGKILL");
						await next("gone");
					} finally {
						proc.kill("SIGKILL");
						reader.releaseLock();
					}
				} finally {
					rmSync(dir, { recursive: true, force: true });
				}
			},
			scaled(30_000),
		);
	},
);
