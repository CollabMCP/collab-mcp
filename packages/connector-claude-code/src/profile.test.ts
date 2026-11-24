import { afterEach, beforeEach, expect, test } from "bun:test";
import { DispatchError, TaskError } from "@collab-mcp/client-core";
import { hookStateDir } from "@collab-mcp/connector-core";
import type { ElicitResult } from "@modelcontextprotocol/sdk/types.js";
import { type Harness, startHarness, tempRoot } from "./fixtures/harness.ts";
import { createCollabMcpServer } from "./mcp/server.ts";
import { claudeCodeProfile, mapError } from "./profile.ts";
import { readClaudeCodeEnv } from "./runtime/env.ts";

test("error texts name Claude Code", () => {
	expect(mapError(new TaskError("cannot_prompt")).message).toBe(
		"This task needs the user's approval or a result check, but this session cannot show dialogs (headless). Open it in an interactive Claude Code session.",
	);
	expect(mapError(new DispatchError("dispatch_mode_changed")).message).toBe(
		"The dispatch mode of this device changed. Restart this Claude Code session.",
	);
});

test("channels add their instructions to the server's", () => {
	const off = createCollabMcpServer({ env: {} });
	const on = createCollabMcpServer({ env: { COLLAB_CHANNELS: "1" } });
	const text = (s: typeof on) =>
		(s.mcp.server as unknown as { _instructions?: string })._instructions ?? "";
	expect(text(on).startsWith(text(off))).toBe(true);
	expect(text(on)).toContain("Live collab events arrive as <channel");
	expect(text(off)).not.toContain("<channel");
});

let root: ReturnType<typeof tempRoot>;
let harnesses: Harness[] = [];
beforeEach(() => {
	root = tempRoot();
});
afterEach(async () => {
	for (const h of harnesses) await h.close();
	harnesses = [];
	root.done();
});

async function harness(env: Record<string, string> = {}): Promise<Harness> {
	const h = await startHarness(root.dir, { env });
	harnesses.push(h);
	return h;
}

test("the session registers as a claude-code instance of its claude process", async () => {
	const h = await harness();
	const p = (await h.rt()).profile;
	expect(p?.harness).toBe("claude-code");
	expect(p?.harnessSessionId).toBe("session-1");
	expect(p?.harnessPid).toBe(process.ppid);
});

test("the hook state stays in <data dir>/claude-code/hook-state", async () => {
	const h = await harness();
	expect((await h.rt()).stateDir).toBe(hookStateDir(h.dataDir, "claude-code"));
	expect(hookStateDir("/d", claudeCodeProfile.id)).toMatch(
		/claude-code.hook-state$/,
	);
});

test("an sdk entrypoint (claude -p) is headless, and COLLAB_INTERACTIVE=1 cannot change that", async () => {
	expect(
		readClaudeCodeEnv({
			COLLAB_INTERACTIVE: "1",
			CLAUDE_CODE_ENTRYPOINT: "sdk-cli",
		}).interactive,
	).toBe(false);
	expect(readClaudeCodeEnv({ COLLAB_INTERACTIVE: "1" }).interactive).toBe(true);
	const h = await harness({ CLAUDE_CODE_ENTRYPOINT: "sdk-cli" });
	expect((await h.rt()).profile?.canPrompt).toBe(false);
	expect((await h.call("account", { action: "status" })).text).toContain(
		"not available (headless run: claude -p / SDK, or COLLAB_INTERACTIVE=0)",
	);
});

test("the fast-accept notice points at Elicitation hooks", async () => {
	const h = await startHarness(root.dir, {
		elicit: () =>
			({ action: "accept", content: { choice: "confirm" } }) as ElicitResult,
	});
	harnesses.push(h);
	await h.rt();
	const r = await h.call("policy", {
		action: "set",
		kind: "message",
		effect: "deny",
	});
	expect(r.text).toContain(
		"If an Elicitation hook answers collab dialogs, the user should remove it.",
	);
});

test("texts name Claude Code", async () => {
	const h = await harness();
	const status = await h.call("account", { action: "status" });
	expect(status.text).toContain(
		"Status line launcher: not available (not running as a Claude Code plugin)",
	);
});
