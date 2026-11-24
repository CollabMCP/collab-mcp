import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	type Harness,
	type HarnessOptions,
	startHarness,
	tempRoot,
} from "@collab-mcp/connector-core/testing";
import { newId } from "@collab-mcp/protocol";
import type { ElicitResult } from "@modelcontextprotocol/sdk/types.js";
import { codexProfile } from "./profile.ts";
import { type CodexMcpServer, createCodexMcpServer } from "./server.ts";
import {
	type CodexSessionOptions,
	MAX_QUEUE_FAILURES,
	type QueueRunner,
} from "./session.ts";

const SENDER = "AAAAAAAAAAAAAAAAAAAAAA";
const SID = "0190f3a2-7c1d-7000-8000-00000000c0de";

let root: { dir: string; done(): void };
let harnesses: Harness[] = [];
beforeEach(() => {
	root = tempRoot();
});
afterEach(async () => {
	for (const h of harnesses) await h.close();
	harnesses = [];
	root.done();
});

/** _meta of a Codex call whose sandbox denies the data dir (or not). */
function meta(
	dataDir: string,
	options: { protect?: boolean; thread?: string } = {},
): Record<string, unknown> {
	const entries: unknown[] = [
		{ path: { type: "special", value: { kind: "root" } }, access: "read" },
	];
	if (options.protect !== false) {
		entries.push({ path: { type: "path", path: dataDir }, access: "deny" });
	}
	return {
		sessionId: SID,
		threadId: options.thread ?? SID,
		callId: `call-${Math.random()}`,
		"x-codex-turn-metadata": { session_id: SID, auto_review_enabled: false },
		"codex/sandbox-state": {
			permissionProfile: {
				type: "managed",
				file_system: { type: "restricted", entries },
				network: { type: "restricted" },
			},
		},
		"codex/sandbox-launcher": { codexExecutable: "/opt/codex/bin/codex" },
	};
}

interface Started extends Harness {
	queued: string[][];
}

async function harness(
	options: HarnessOptions & {
		session?: CodexSessionOptions;
		queueOk?: boolean;
	} = {},
): Promise<Started> {
	const queued: string[][] = [];
	const queue: QueueRunner = async (exe, args) => {
		queued.push([exe, ...args]);
		return options.queueOk !== false;
	};
	const dataDir = join(root.dir, "data");
	const h = await startHarness(root.dir, {
		profile: codexProfile,
		clientName: "codex-mcp-client",
		roots: null,
		envFor: () => ({}),
		meta: meta(dataDir),
		createServer: (o) =>
			createCodexMcpServer({
				...o,
				session: { queue, pollMs: 60_000, ...options.session },
			}),
		...options,
	});
	harnesses.push(h);
	return Object.assign(h, { queued });
}

async function deliver(
	h: Harness,
	text: string,
	kind: "message" | "task_request" = "message",
) {
	const rt = await h.rt();
	const itemId = newId();
	const threadId = newId();
	const payload =
		kind === "message"
			? { kind, threadId, text }
			: {
					kind,
					taskId: newId(),
					threadId,
					title: "Do it",
					instructions: text,
					deliveryClass: "durable" as const,
				};
	rt.store.db.transaction((tx) => {
		rt.session.inbox.insert(
			tx,
			{
				senderDeviceId: SENDER,
				itemId,
				payload: payload as never,
				deliveryClass: "durable",
				createdMs: Date.now(),
				policyEffect: kind === "message" ? "allow" : "ask",
				policyResultCheck: kind !== "message",
				needsDialog: kind !== "message",
			},
			Date.now(),
		);
	});
	rt.dispatcher.receive(
		{
			itemId,
			threadId,
			kind: kind === "message" ? "message" : "task",
			senderDeviceId: SENDER,
		},
		kind === "message"
			? { effect: "allow", resultCheck: false }
			: { effect: "ask", resultCheck: true },
	);
	return itemId;
}

/** A call from Codex's mcp_tool hook: its _meta has only the thread id. */
function hook(h: Harness, event: string, extra: Record<string, unknown> = {}) {
	return h.call(
		"session_hook",
		{ event, session_id: SID, ...extra },
		{ threadId: SID },
	);
}

describe("session binding", () => {
	test("a call's _meta binds the instance to the Codex session", async () => {
		const h = await harness();
		const rt = await h.rt();
		expect(rt.profile?.harness).toBe("codex");
		expect(rt.profile?.harnessSessionId).toBeNull();
		expect(rt.profile?.harnessPid).toBeNull();
		await h.call("account", { action: "status" });
		expect(rt.profile?.harnessSessionId).toBe(SID);
		expect(rt.stateDir).toBe(join(h.dataDir, "codex", "hook-state"));
	});

	test("a subagent thread's process takes no items", async () => {
		const h = await harness();
		const rt = await h.rt();
		const status = await h.call(
			"account",
			{ action: "status" },
			meta(h.dataDir, { thread: "another-thread" }),
		);
		expect(rt.retired).toBeDefined();
		expect(status.text).toContain("not taking items");
		expect(
			rt.dispatcher.listInstances().map((i) => i.instanceId),
		).not.toContain(rt.instanceId);
	});

	test("a hook call binds an unbound instance from the hook's session id", async () => {
		const h = await harness();
		const rt = await h.rt();
		await hook(h, "SessionStart");
		expect(rt.harnessSessionId).toBe(SID);
		expect(rt.retired).toBeUndefined();
	});

	test("a subagent's hook (parent session id, own thread) retires the process", async () => {
		const h = await harness();
		const rt = await h.rt();
		await h.call(
			"session_hook",
			{ event: "SessionStart", session_id: SID },
			{ threadId: "subagent-thread" },
		);
		expect(rt.retired).toBeDefined();
		expect(rt.harnessSessionId).toBeUndefined();
	});

	test("the model calling the hook tool changes nothing", async () => {
		const h = await harness();
		await h.call("account", { action: "status" });
		await deliver(h, "hello");
		const r = await h.call("session_hook", {
			event: "UserPromptSubmit",
			session_id: "someone-else",
		});
		expect(r.text).toBe("");
		expect((await h.rt()).harnessSessionId).toBe(SID);
		// Still new for the real hook.
		expect((await hook(h, "UserPromptSubmit")).text).toContain("1 message");
	});

	test("hook calls (no sandbox facts) leave the dialog state alone", async () => {
		const h = await harness();
		await h.call("account", { action: "status" });
		await hook(h, "UserPromptSubmit");
		await hook(h, "Stop", { stop_hook_active: false });
		expect((await h.rt()).profile?.canPrompt).toBe(true);
		const status = await h.call("account", { action: "status" });
		expect(status.text).toContain("Dialogs: available");
		expect(status.text).not.toContain("Tell the user");
	});
});

describe("dialogs need the data dir denied to the agent", () => {
	test("protected: dialogs are available", async () => {
		const h = await harness();
		const status = await h.call("account", { action: "status" });
		expect(status.text).toContain("Dialogs: available");
		expect((await h.rt()).profile?.canPrompt).toBe(true);
	});

	test("not protected: no dialog opens, the instance takes no approvals, the user is told", async () => {
		const h = await harness({
			elicit: () =>
				({
					action: "accept",
					content: { choice: "allow_once" },
				}) as ElicitResult,
		});
		const unprotected = meta(h.dataDir, { protect: false });
		const status = await h.call("account", { action: "status" }, unprotected);
		expect(status.text).toContain(
			"Dialogs: not available (the Codex permission profile does not deny",
		);
		expect(status.text).toContain("collab-codex install");
		expect(status.text).toContain("Tell the user");
		expect((await h.rt()).profile?.canPrompt).toBe(false);
		await deliver(h, "secret request", "task_request");
		const open = await h.call("open_task", {}, unprotected);
		expect(open.text).not.toContain("secret request");
		expect(h.elicitations).toHaveLength(0);
		// Fixed: dialogs come back.
		await h.call("account", { action: "status" });
		expect((await h.rt()).profile?.canPrompt).toBe(true);
	});

	test("no sandbox state at all (older Codex): off", async () => {
		const h = await harness({
			meta: {
				sessionId: SID,
				threadId: SID,
				callId: "c1",
				"x-codex-turn-metadata": { auto_review_enabled: false },
			},
		});
		const status = await h.call("account", { action: "status" });
		expect(status.text).toContain("Codex did not report its sandbox");
	});

	test("a dialog declined at once (approval_policy never) marks the session headless", async () => {
		const h = await harness({
			elicit: () => ({ action: "decline" }) as ElicitResult,
		});
		await h.rt();
		await h.call("policy", { action: "set", kind: "message", effect: "deny" });
		expect(h.server.bridge.registeredInteractive()).toBe(false);
		const status = await h.call("account", { action: "status" });
		expect(status.text).toContain("declined at once");
	});
});

describe("hooks", () => {
	test("a prompt hook reports new items as Codex hook context", async () => {
		const h = await harness();
		await h.call("account", { action: "status" });
		await deliver(h, "SECRET text never in hooks");
		const r = await hook(h, "UserPromptSubmit", { cwd: h.projectDir });
		const out = JSON.parse(r.text) as {
			hookSpecificOutput: { hookEventName: string; additionalContext: string };
		};
		expect(out.hookSpecificOutput.hookEventName).toBe("UserPromptSubmit");
		expect(out.hookSpecificOutput.additionalContext).toContain(
			"collab: new for this session",
		);
		expect(r.text).not.toContain("SECRET");
		// Reported once.
		expect((await hook(h, "UserPromptSubmit")).text).toBe("");
	});

	test("Stop continues the turn once with Codex's block decision", async () => {
		const h = await harness();
		await h.call("account", { action: "status" });
		await hook(h, "UserPromptSubmit");
		await deliver(h, "hello");
		const again = await hook(h, "Stop", { stop_hook_active: true });
		expect(again.text).toBe("");
		const r = await hook(h, "Stop", { stop_hook_active: false });
		const out = JSON.parse(r.text) as { decision: string; reason: string };
		expect(out.decision).toBe("block");
		expect(out.reason).toContain(
			"new items arrived for this session during this turn",
		);
		expect((await hook(h, "Stop", { stop_hook_active: true })).text).toBe("");
	});

	test("nothing new: empty output", async () => {
		const h = await harness();
		expect((await hook(h, "SessionStart", { cwd: h.projectDir })).text).toBe(
			"",
		);
		expect((await hook(h, "Interrupt")).text).toBe("");
	});
});

describe("idle watcher", () => {
	const watcherHarness = (queueOk = true) => harness({ queueOk });

	test("queues one message with our text for the idle session", async () => {
		const h = await watcherHarness();
		await h.call("account", { action: "status" });
		await deliver(h, "SECRET text");
		const session = (h.server as unknown as CodexMcpServer).codex;
		expect(session).toBeDefined();
		await session?.pollOnce();
		expect(h.queued).toHaveLength(1);
		const [exe, ...args] = h.queued[0] ?? [];
		expect(exe).toBe("/opt/codex/bin/codex");
		expect(args.slice(0, 3)).toEqual(["queue", "--thread", SID]);
		expect(args[3]).toBe("--message");
		expect(args[4]).toContain("collab: new for this session: 1 message");
		expect(args.join(" ")).not.toContain("SECRET");
		// Claimed: hooks do not report it again.
		expect((await hook(h, "UserPromptSubmit")).text).toBe("");
		await session?.pollOnce();
		expect(h.queued).toHaveLength(1);
	});

	test("nothing is queued while a turn runs; the turn's Stop reports it", async () => {
		const h = await watcherHarness();
		await h.call("account", { action: "status" });
		await hook(h, "UserPromptSubmit");
		await deliver(h, "hello");
		const session = (h.server as unknown as CodexMcpServer).codex;
		await session?.pollOnce();
		expect(h.queued).toHaveLength(0);
		expect(
			JSON.parse((await hook(h, "Stop", { stop_hook_active: false })).text)
				.decision,
		).toBe("block");
	});

	test("a failed queue leaves the items for the hooks", async () => {
		const h = await watcherHarness(false);
		await h.call("account", { action: "status" });
		await deliver(h, "hello");
		const session = (h.server as unknown as CodexMcpServer).codex;
		await session?.pollOnce();
		expect(h.queued).toHaveLength(1);
		const r = await hook(h, "UserPromptSubmit");
		expect(r.text).toContain("1 message");
	});

	test("a watcher that gives up after failed queues says so in the hook log", async () => {
		const h = await watcherHarness(false);
		await h.call("account", { action: "status" });
		const session = (h.server as unknown as CodexMcpServer).codex;
		for (let i = 0; i < MAX_QUEUE_FAILURES; i++) {
			await deliver(h, "SECRET hello");
			await session?.pollOnce();
		}
		const log = readFileSync(join(root.dir, "data", "hook-errors.log"), "utf8");
		expect(log).toContain(`watch queue_failed session=${SID.slice(0, 8)} ran=`);
		expect(log).not.toContain("SECRET");
	});
});
