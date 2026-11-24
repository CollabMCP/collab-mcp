import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { appendHookLog } from "@collab-mcp/cli";
import type { DeviceView } from "@collab-mcp/connector-core";
import {
	collectDoctorReport,
	type DoctorOptions,
	doctorText,
} from "./doctor.ts";
import {
	runConnector,
	SESSION_ID,
	type TestDevice,
	testDevice,
} from "./fixtures/device.ts";
import { recordWatchExit } from "./hooks/watch-status.ts";
import { watcherLine } from "./profile.ts";

let dev: TestDevice;
let home: string;
beforeEach(async () => {
	dev = await testDevice();
	home = join(dev.root, "home");
	mkdirSync(home, { recursive: true });
});
afterEach(() => dev.close());

const HOOKS = {
	hooks: {
		SessionStart: [
			{
				hooks: [
					{ type: "command", command: "x", args: ["hook", "session-start"] },
					{ type: "command", command: "x", args: ["watch"], asyncRewake: true },
				],
			},
		],
		UserPromptSubmit: [
			{ hooks: [{ type: "command", command: "x", args: ["hook", "prompt"] }] },
		],
		Stop: [
			{
				hooks: [
					{ type: "command", command: "x", args: ["watch"], asyncRewake: true },
				],
			},
		],
	},
};

/** Installs a fake plugin under ~/.claude with the given hooks.json. */
function installPlugin(hooks: unknown, binary = true): void {
	const install = join(
		home,
		".claude",
		"plugins",
		"cache",
		"m",
		"collab",
		"1.2.3",
	);
	mkdirSync(join(install, "hooks"), { recursive: true });
	mkdirSync(join(install, "runtime"), { recursive: true });
	writeFileSync(join(install, "hooks", "hooks.json"), JSON.stringify(hooks));
	if (binary) writeFileSync(join(install, "runtime", "collab-claude"), "");
	writeFileSync(
		join(home, ".claude", "plugins", "installed_plugins.json"),
		JSON.stringify({
			version: 2,
			plugins: {
				"collab@m": [{ scope: "user", installPath: install, version: "1.2.3" }],
				"other@m": [{ scope: "user", installPath: "/x", version: "9" }],
			},
		}),
	);
}

function options(over: Partial<DoctorOptions> = {}): DoctorOptions {
	return {
		env: dev.env,
		platform: "linux",
		now: () => dev.clock.t,
		home,
		claudeVersion: () => "2.1.327",
		openView: async (): Promise<DeviceView> => ({ ...dev.view, close() {} }),
		alive: () => true,
		exeReplaced: () => false,
		...over,
	};
}

describe("doctor", () => {
	test("a healthy setup: no problems; output without names or paths of the user", async () => {
		installPlugin(HOOKS);
		writeFileSync(join(home, ".claude", "settings.json"), "{}");
		dev.view.dispatcher.register({
			instanceId: dev.instanceId,
			canPrompt: true,
			harness: "claude-code",
			harnessSessionId: SESSION_ID,
			harnessPid: 4242,
			displayName: "secret-project",
			workspace: { folders: [join(dev.root, "secret-project")] },
		});
		mkdirSync(dev.stateDir, { recursive: true });
		writeFileSync(join(dev.stateDir, `watch-${SESSION_ID}.pid`), "777");
		const r = await collectDoctorReport(options());
		expect(r.problems).toEqual([]);
		expect(r.plugins).toHaveLength(1);
		expect(r.plugins[0]?.hooks).toEqual({
			readable: true,
			sessionStartWatcher: true,
			stopWatcher: true,
			promptHook: true,
		});
		expect(r.plugins[0]?.path).toBe("~/.claude/plugins/cache/m/collab/1.2.3");
		expect(r.sessions).toEqual([
			expect.objectContaining({
				session: SESSION_ID.slice(0, 8),
				watcher: "active",
				claudeRunning: true,
			}),
		]);
		const text = doctorText(r).join("\n");
		expect(text).toContain("Problems:     none found");
		expect(text).not.toContain("secret-project");
		expect(text).not.toContain(dev.root);
		expect(text).not.toContain(SESSION_ID);
	});

	test("finds an outdated hooks.json, an old Claude Code, disabled hooks and abnormal watcher ends", async () => {
		installPlugin({ hooks: { SessionStart: [], Stop: [] } }, false);
		writeFileSync(
			join(home, ".claude", "settings.json"),
			JSON.stringify({ disableAllHooks: true }),
		);
		dev.view.dispatcher.register({
			instanceId: dev.instanceId,
			canPrompt: true,
			harness: "claude-code",
			harnessSessionId: SESSION_ID,
			harnessPid: 4242,
			workspace: { folders: [dev.root] },
		});
		recordWatchExit(dev.stateDir, SESSION_ID, {
			reason: "old_claude_code",
			at: dev.clock.t,
			ranMs: 0,
			claudeCode: "2.1.325",
		});
		appendHookLog(
			{
				event: "watch",
				code: "old_claude_code",
				detail: "session=6a1c2a8e ran=0s claude_code=2.1.325",
			},
			{ env: dev.env, now: () => new Date(dev.clock.t - 60_000) },
		);
		appendHookLog(
			{ event: "watch", code: "harness_gone", detail: "session=x ran=1s" },
			{ env: dev.env, now: () => new Date(dev.clock.t - 3 * 86_400_000) },
		);
		const r = await collectDoctorReport(
			options({
				claudeVersion: () => "2.1.300",
				exeReplaced: () => true,
				env: { ...dev.env, COLLAB_WATCH: "0" },
			}),
		);
		const text = r.problems.join("\n");
		expect(text).toContain(
			"does not start the watcher at SessionStart and Stop",
		);
		expect(text).toContain("runtime/collab-claude is missing");
		expect(text).toContain("Claude Code 2.1.300 is older than 2.1.326");
		expect(text).toContain("disableAllHooks");
		expect(text).toContain("COLLAB_WATCH=0");
		expect(text).toContain("updated on disk after this session started");
		expect(text).toContain("ended abnormally: old_claude_code");
		// Only the last 24 h of the log.
		expect(r.recentExits.map((e) => e.reason)).toEqual(["old_claude_code"]);
		expect(doctorText(r).join("\n")).toContain(
			"last ended: old_claude_code (Claude Code 2.1.325)",
		);
	});

	test("no plugin listed and no store", async () => {
		const r = await collectDoctorReport(
			options({ openView: async () => undefined }),
		);
		expect(r.store).toBe(false);
		expect(r.problems.join("\n")).toContain("No collab plugin is listed");
	});

	test("status inside a Claude Code session shows its watcher; account status too", async () => {
		recordWatchExit(dev.stateDir, SESSION_ID, {
			reason: "harness_unknown",
			at: dev.clock.t,
			ranMs: 120_000,
		});
		const out = await runConnector(["status"], {
			env: { ...dev.env, CLAUDE_CODE_SESSION_ID: SESSION_ID },
		});
		expect(out.code).toBe(0);
		expect(out.stdout).toContain(
			`Idle watcher (Claude Code session ${SESSION_ID.slice(0, 8)}): not running; the last one ended abnormally: harness_unknown`,
		);
		const plain = await runConnector(["status"], { env: dev.env });
		expect(plain.stdout).not.toContain("Idle watcher");
		expect(
			watcherLine({ stateDir: dev.stateDir, sessionId: SESSION_ID, now: 0 }),
		).toContain("Idle watcher: not running; the last one ended abnormally");
		expect(watcherLine(undefined)).toContain("unknown");
	});

	test("the command prints the report (and JSON with --json), read-only", async () => {
		const out = await runConnector(["doctor", "--json"], {
			env: { ...dev.env, HOME: home, PATH: "" },
		});
		expect(out.code).toBe(0);
		const report = JSON.parse(out.stdout) as { store: boolean };
		expect(report.store).toBe(true);
	});
});
