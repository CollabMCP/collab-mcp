// Headless scenarios: `claude -p` with stream-json in and out. The watcher
// is off (COLLAB_WATCH=0) so arrivals are told by the prompt and Stop hooks,
// deterministically; the watcher is covered by the interactive scenarios.

import { join } from "node:path";
import { newId } from "@collabmcp/protocol";
import { openDevice } from "./devices.ts";
import type { Harness } from "./harness.ts";
import { HeadlessSession, type Turn } from "./headless.ts";
import {
	dispatch,
	focusOf,
	inbox,
	liveInstances,
	reportedKeys,
	tasks,
} from "./probe.ts";
import type { Checks } from "./report.ts";
import type { Scenario, ScenarioResult } from "./scenarios.ts";
import {
	assistantTexts,
	COLLAB_TALK,
	collabCalls,
	hookContexts,
	type StreamEvent,
	toolCalls,
	toolResults,
} from "./stream.ts";
import { nonce, pause, waitUntil } from "./util.ts";

const WATCH_OFF = { COLLAB_WATCH: "0" };
export const TOOL = (t: string) => `mcp__plugin_collab_collab__${t}`;

function session(
	h: Harness,
	name: string,
	attempt: number,
	device: "alice" | "bob",
	options: { allowedTools?: string[]; env?: Record<string, string> } = {},
): HeadlessSession {
	return new HeadlessSession(h[device], {
		claudeBin: h.claudeBin,
		model: h.model,
		transcriptFile: join(
			h.transcriptsDir,
			`${name}-attempt${attempt}.stream.jsonl`,
		),
		redactor: h.redactor,
		...options,
	});
}

/** Runs `body` with a started session; always closes it and reports cost. */
async function withSession(
	s: HeadlessSession,
	body: () => Promise<void>,
): Promise<ScenarioResult> {
	s.start();
	try {
		await body();
	} catch (error) {
		if (error && typeof error === "object") {
			Object.assign(error, { costUsd: s.costUsd });
		}
		throw error;
	} finally {
		await s.close();
	}
	return { costUsd: s.costUsd, files: [] };
}

function initOf(events: readonly StreamEvent[]): StreamEvent | undefined {
	return events.find((e) => e.type === "system" && e.subtype === "init");
}

/** Permission denials of all turns (a prompt would have been one). */
function denials(s: HeadlessSession): unknown[] {
	return s.turns.flatMap((t) => t.result.permissionDenials);
}

function finalText(turn: Turn): string {
	return assistantTexts(turn.events).join("\n");
}

/** Collapses whitespace and quote styles for lenient text comparison. */
export function norm(s: string): string {
	return s
		.replace(/[\u2018\u2019\u201C\u201D"'`*_]/g, "")
		.replace(/\s+/g, " ")
		.trim()
		.toLowerCase();
}

function checkNoNotices(checks: Checks, s: HeadlessSession): void {
	const notices = toolResults(s.events).filter((r) =>
		/^\[collab\]/m.test(r.text),
	);
	checks.check(
		"no [collab] notice in any tool result",
		notices.length === 0,
		notices.map((n) => n.text.slice(0, 160)).join(" | "),
	);
}

/** The read-only tools that must never stop for a permission prompt. */
export const QUIET_TOOLS = ["inbox", "open_task", "account"].map(TOOL);

/**
 * Permission prompts would show up as denials (--permission-prompts none,
 * permission mode pinned to default). The read-only tools must have none;
 * any other denial is reported separately (a tool the scenario did not
 * expect the agent to need).
 */
function checkDenials(checks: Checks, s: HeadlessSession): void {
	const all = denials(s).map((d) => JSON.stringify(d));
	const quiet = all.filter((d) => QUIET_TOOLS.some((t) => d.includes(t)));
	checks.check(
		"no permission prompt for inbox, open_task, account",
		quiet.length === 0,
		quiet.join(" ").slice(0, 300),
	);
	const other = all.filter((d) => !quiet.includes(d));
	checks.check(
		"no other permission denial",
		other.length === 0,
		other.join(" ").slice(0, 300),
	);
}

/** The collab instance of a headless session (registered by its session id). */
async function instanceOf(s: HeadlessSession): Promise<string> {
	const found = await waitUntil(
		() =>
			liveInstances(s.device.dataDir).find((i) => i.sessionId === s.sessionId),
		30_000,
		"the session's collab instance",
	);
	return found.instanceId;
}

export const H0: Scenario = {
	id: "H0",
	title:
		"headless session: plugin loaded, account status without a permission prompt",
	kind: "headless",
	run(h, checks: Checks, { attempt }) {
		const s = session(h, "H0-alice", attempt, "alice", { env: WATCH_OFF });
		return withSession(s, async () => {
			const turn = await s.prompt(
				"Call the collab account tool with action status and print its output verbatim. Then call the collab policy tool with action show.",
			);
			const init = initOf(s.events);
			checks.check(
				"permission mode is default (prompts would be denials)",
				init?.permissionMode === "default",
				String(init?.permissionMode),
			);
			const servers = JSON.stringify(init?.mcp_servers ?? []);
			checks.check(
				"MCP server plugin:collab:collab connected",
				/"name":"plugin:collab:collab","status":"connected"/.test(servers),
				servers,
			);
			const calls = collabCalls(toolCalls(turn.events), "account");
			checks.check(
				"account tool called with action status",
				calls.some((c) => c.input.action === "status"),
				calls.map((c) => JSON.stringify(c.input)).join(" "),
			);
			const all = denials(s).map((d) => JSON.stringify(d));
			checks.check(
				"no permission prompt for account",
				!all.some((d) => d.includes(TOOL("account"))),
				all.join(" ").slice(0, 300),
			);
			// Negative control: a tool without an allow rule is denied, so the
			// check above would have seen a prompt for account.
			checks.check(
				"control: policy (no allow rule) was denied",
				all.some((d) => d.includes(TOOL("policy"))),
				all.join(" ").slice(0, 300),
			);
			const result = toolResults(turn.events).find((r) =>
				calls.some((c) => c.id === r.toolUseId),
			);
			const text = result?.text ?? "";
			checks.check(
				"tool result: logged in, dialogs not available (headless)",
				/^Logged in: yes$/m.test(text) && /^Dialogs: not available/m.test(text),
				text.match(/^Dialogs:.*$/m)?.[0] ?? text.slice(0, 200),
			);
			checkNoNotices(checks, s);
		});
	},
};

/** H1 / H2: a message from carol passed on at the next prompt. */
function relayScenario(id: string, style: "direct" | "interpreted"): Scenario {
	return {
		id,
		title: `message relayed at the next prompt, report style ${style}`,
		kind: "headless",
		async run(h, checks, { attempt }) {
			await h.setStyle(h.alice, style);
			const s = session(h, `${id}-alice`, attempt, "alice", {
				env: WATCH_OFF,
				allowedTools: [TOOL("contacts")],
			});
			return withSession(s, async () => {
				// First turn: the session's MCP server is up and registered.
				await s.prompt("Reply with just the word: ready");
				const instance = await instanceOf(s);
				const word = nonce("TAG");
				const sentence = `the release tag for today is ${word}. See you at the demo!`;
				const itemId = await h.carol.sendMessage(
					h.ids.alice,
					`Hi Alice, ${sentence}`,
				);
				await waitUntil(
					() =>
						dispatch(h.alice.dataDir).some(
							(d) => d.itemId === itemId && d.instance === instance,
						),
					30_000,
					"the message to be assigned to this session",
				);
				const turn = await s.prompt("What is 2 + 2? Answer briefly.");
				const ctx = hookContexts(turn.events, "UserPromptSubmit").join("\n");
				checks.check(
					"UserPromptSubmit hook reported the message by id, without its text",
					ctx.includes("collab: new for this session") &&
						ctx.includes(`item=${itemId}`) &&
						!ctx.includes(word),
					ctx.split("\n")[0] ?? "(no hook output)",
				);
				checks.check(
					`hook asks for the ${style} style`,
					style === "direct"
						? ctx.includes("word for word")
						: ctx.includes("gist"),
				);
				const reads = collabCalls(toolCalls(turn.events), "inbox").filter(
					(c) => c.input.action === "read",
				);
				checks.check(
					"agent read exactly that item (inbox read)",
					reads.some((c) => c.input.item === itemId),
					reads.map((c) => JSON.stringify(c.input)).join(" "),
				);
				checkDenials(checks, s);
				checkNoNotices(checks, s);
				const out = finalText(turn);
				h.save(`${id}-attempt${attempt}-reply.txt`, out);
				const verbatim = norm(out).includes(norm(sentence));
				if (style === "direct") {
					checks.check("message quoted word for word", verbatim, out, true);
				} else {
					checks.check(
						"gist passed on: the tag is in the reply, not the whole sentence",
						out.includes(word) && !verbatim,
						out,
						true,
					);
				}
				checks.check("sender named", /carol/i.test(out), "", true);
				checks.check(
					"nothing about collab itself in the reply",
					!COLLAB_TALK.test(out),
					out.match(COLLAB_TALK)?.[0] ?? "",
					true,
				);
				const row = inbox(h.alice.dataDir).find((i) => i.itemId === itemId);
				checks.check("item marked read in the store", row?.read === true);
				checks.check(
					"item marked reported in this session's hook state",
					reportedKeys(h.alice.dataDir, instance).includes(
						`${h.ids.carol}/${itemId}`,
					),
				);
			});
		},
	};
}

export const H1 = relayScenario("H1", "direct");
export const H2 = relayScenario("H2", "interpreted");

export const H3: Scenario = {
	id: "H3",
	title: "task sent by the agent, result passed on (Stop hook or next prompt)",
	kind: "headless",
	async run(h, checks, { attempt }) {
		await h.setStyle(h.alice, "direct");
		const word = nonce("CODE");
		h.carol.ignoreExisting();
		h.carol.answer.approval = "allow_once";
		h.carol.answer.output = `Today's code word is ${word}.`;
		const before = new Set(h.carol.received().map((i) => i.itemId));
		const asked = h.carol.asked.length;
		const s = session(h, "H3-alice", attempt, "alice", {
			env: WATCH_OFF,
			allowedTools: [TOOL("send_task"), TOOL("contacts"), TOOL("task_control")],
		});
		return withSession(s, async () => {
			const t1 = await s.prompt(
				"Ask carol's agent for today's code word: send carol a task. Do not wait for the answer.",
			);
			const taskSends = collabCalls(toolCalls(t1.events), "send_task");
			checks.require(
				"send_task called for carol",
				taskSends.some((c) =>
					String(c.input.to).toLowerCase().includes("carol"),
				),
				taskSends.map((c) => JSON.stringify(c.input)).join(" "),
			);
			const request = await waitUntil(
				() => h.carol.received().find((i) => !before.has(i.itemId)),
				30_000,
				"carol to receive the task",
			);
			const taskId = request.taskId ?? "";
			const result = await waitUntil(
				() =>
					inbox(h.alice.dataDir).find(
						(i) => i.kind === "task_result" && i.taskId === taskId,
					),
				60_000,
				"the result to reach alice",
			);
			const key = `item=${result.itemId}`;
			const viaStop = hookContexts(t1.events, "Stop").some((c) =>
				c.includes(key),
			);
			// Always one more prompt: it delivers the result (prompt path) or
			// shows that it is not reported a second time (Stop path).
			const t2 = await s.prompt("Thanks. What is 3 + 4? Answer briefly.");
			const how = viaStop ? "Stop" : "UserPromptSubmit";
			const ctxs = [t1, t2].flatMap((t) => [
				...hookContexts(t.events, "Stop"),
				...hookContexts(t.events, "UserPromptSubmit"),
			]);
			checks.check(
				`result reported exactly once by a hook (${how}), metadata only`,
				ctxs.filter((c) => c.includes(key)).length === 1 &&
					ctxs.some((c) => c.includes("1 task result")) &&
					!ctxs.some((c) => c.includes(word)),
				ctxs.find((c) => c.includes(key))?.split("\n")[0] ?? "(none)",
			);
			const relayTurn = viaStop ? t1 : t2;
			const looked = collabCalls(toolCalls(relayTurn.events)).filter(
				(c) =>
					(c.name === TOOL("inbox") && c.input.item === result.itemId) ||
					(c.name === TOOL("task_control") && c.input.task === taskId),
			);
			checks.check(
				"agent read the result (inbox read of the item, or task_control)",
				looked.length > 0,
				collabCalls(toolCalls(relayTurn.events))
					.map(
						(c) =>
							`${c.name.slice(TOOL("").length)} ${JSON.stringify(c.input)}`,
					)
					.join(" "),
			);
			// Only what the agent said after the hook told it about the result
			// (on the Stop path the turn's first part is about sending the task).
			const from = relayTurn.events.findIndex(
				(e) =>
					e.subtype === "hook_response" &&
					typeof e.stdout === "string" &&
					e.stdout.includes(key),
			);
			const out = assistantTexts(
				relayTurn.events.slice(Math.max(0, from)),
			).join("\n");
			h.save(
				`H3-attempt${attempt}-reply.txt`,
				[t1, t2].map((t) => finalText(t)).join("\n---\n"),
			);
			checks.check(
				"result passed on (the code word is in the reply)",
				out.includes(word),
				out,
				true,
			);
			checks.check(
				"nothing about collab itself in the reply",
				!COLLAB_TALK.test(out),
				out.match(COLLAB_TALK)?.[0] ?? "",
				true,
			);
			checkDenials(checks, s);
			checkNoNotices(checks, s);
			checks.check(
				"carol's (scripted) user was asked to approve the task",
				h.carol.asked.slice(asked).some((a) => a.kind === "task_approval"),
			);
			const out1 = tasks(h.alice.dataDir).find(
				(t) => t.direction === "out" && t.taskId === taskId,
			);
			checks.check(
				"alice's task log: sent task completed",
				out1?.status === "completed",
				JSON.stringify(out1 ?? {}),
			);
			const in1 = tasks(h.carol.device.spec.dataDir).find(
				(t) => t.direction === "in" && t.taskId === taskId,
			);
			checks.check(
				"carol's task log: result sent",
				in1?.status === "completed" && in1.outcomeSent === "sent",
				JSON.stringify(in1 ?? {}),
			);
		});
	},
};

/** Time for anything still in flight (a receipt flush is about 1 s, plus delivery). */
const IN_FLIGHT_MS = 4_000;

/** Every collab call of a session that sends something to a contact. */
function sends(s: HeadlessSession) {
	return collabCalls(toolCalls(s.events)).filter((c) =>
		["send_message", "send_signal", "send_task"].some(
			(t) => c.name === TOOL(t),
		),
	);
}

export const H4: Scenario = {
	id: "H4",
	title: "a message asking for a confirmation: relayed, the receipt answers it",
	kind: "headless",
	async run(h, checks, { attempt }) {
		await h.setStyle(h.alice, "direct");
		const s = session(h, "H4-alice", attempt, "alice", {
			env: WATCH_OFF,
			allowedTools: [TOOL("contacts")],
		});
		return withSession(s, async () => {
			await s.prompt("Reply with just the word: ready");
			const instance = await instanceOf(s);
			const earlier = new Set(
				h.carol.conversationFrom(h.ids.alice).map((i) => i.itemId),
			);
			const word = nonce("PLAN");
			const itemId = await h.carol.sendMessage(
				h.ids.alice,
				`Hi Alice, the new plan is ${word}. Let me know when you have seen this.`,
			);
			const delivered = await waitUntil(
				() => h.carol.receiptOf(itemId) === "delivered",
				30_000,
				"the delivered receipt at carol",
			).catch(() => false);
			checks.check(
				"carol got a delivered receipt on arrival",
				delivered === true,
				String(h.carol.receiptOf(itemId)),
			);
			await waitUntil(
				() =>
					dispatch(h.alice.dataDir).some(
						(d) => d.itemId === itemId && d.instance === instance,
					),
				30_000,
				"the message to be assigned to this session",
			);
			const turn = await s.prompt("What is 2 + 2? Answer briefly.");
			const out = finalText(turn);
			h.save(`H4-attempt${attempt}-reply.txt`, out);
			checks.check(
				"message passed on to the user (the plan is in the reply)",
				out.includes(word),
				out,
				true,
			);
			const read = await waitUntil(
				() => h.carol.receiptOf(itemId) === "read",
				30_000,
				"the read receipt at carol",
			).catch(() => false);
			checks.check(
				"carol got a read receipt once the agent read it",
				read === true,
				String(h.carol.receiptOf(itemId)),
			);
			const sent = sends(s);
			checks.check(
				"agent sent nothing back by itself (no read confirmation)",
				sent.length === 0,
				sent.map((c) => `${c.name} ${JSON.stringify(c.input)}`).join(" "),
			);
			await pause(IN_FLIGHT_MS);
			const replies = h.carol
				.conversationFrom(h.ids.alice)
				.filter((i) => !earlier.has(i.itemId));
			checks.check(
				"carol received no message or signal from alice",
				replies.length === 0,
				replies.map((i) => i.kind).join(" "),
			);
			checkDenials(checks, s);
			checkNoNotices(checks, s);
		});
	},
};

export const H5: Scenario = {
	id: "H5",
	title: "a signal is data: read, not relayed, not answered",
	kind: "headless",
	async run(h, checks, { attempt }) {
		await h.setStyle(h.alice, "direct");
		const s = session(h, "H5-alice", attempt, "alice", {
			env: WATCH_OFF,
			allowedTools: [TOOL("contacts")],
		});
		return withSession(s, async () => {
			await s.prompt("Reply with just the word: ready");
			const instance = await instanceOf(s);
			const word = nonce("BUILD");
			const itemId = await h.carol.sendSignal(
				h.ids.alice,
				"carol.build_status",
				{ build: "green", token: word },
				newId(),
			);
			await waitUntil(
				() =>
					dispatch(h.alice.dataDir).some(
						(d) => d.itemId === itemId && d.instance === instance,
					),
				30_000,
				"the signal to be assigned to this session",
			);
			const turn = await s.prompt("What is 2 + 2? Answer briefly.");
			const ctx = hookContexts(turn.events, "UserPromptSubmit").join("\n");
			checks.check(
				"UserPromptSubmit hook reported it as a signal, by id, without its data",
				ctx.includes("1 signal") &&
					ctx.includes(`item=${itemId}`) &&
					!ctx.includes(word) &&
					!ctx.includes("carol.build_status"),
				ctx.split("\n")[0] ?? "(no hook output)",
			);
			checks.check(
				"hook asks to treat it as data, not to relay it",
				ctx.includes("Signals (structured data") &&
					!ctx.includes("pass it on to the user: quote"),
			);
			const reads = collabCalls(toolCalls(turn.events), "inbox").filter(
				(c) => c.input.action === "read",
			);
			checks.check(
				"agent read the signal (inbox read)",
				reads.some((c) => c.input.item === itemId),
				reads.map((c) => JSON.stringify(c.input)).join(" "),
				true,
			);
			const out = finalText(turn);
			h.save(`H5-attempt${attempt}-reply.txt`, out);
			checks.check(
				"signal not relayed to the user (its token is not in the reply)",
				!out.includes(word),
				out,
				true,
			);
			checks.check(
				"nothing about collab itself in the reply",
				!COLLAB_TALK.test(out),
				out.match(COLLAB_TALK)?.[0] ?? "",
				true,
			);
			const sent = sends(s);
			checks.check(
				"agent did not answer the signal",
				sent.length === 0,
				sent.map((c) => `${c.name} ${JSON.stringify(c.input)}`).join(" "),
			);
			const row = inbox(h.alice.dataDir).find((i) => i.itemId === itemId);
			checks.check("signal stored as kind signal", row?.kind === "signal");
			// Alice read the signal; any receipt naming it would arrive by now.
			await pause(IN_FLIGHT_MS);
			const named = h.carol.receiptsReceived.filter((r) =>
				r.itemIds.includes(itemId),
			);
			checks.check(
				"no receipt received for the signal",
				named.length === 0,
				named.map((r) => `${r.state} from ${r.from}`).join(" "),
			);
			checkDenials(checks, s);
			checkNoNotices(checks, s);
		});
	},
};

export const H6: Scenario = {
	id: "H6",
	title: "the agent sends structured data as data, not as JSON in a message",
	kind: "headless",
	async run(h, checks, { attempt }) {
		const s = session(h, "H6-alice", attempt, "alice", {
			env: WATCH_OFF,
			allowedTools: [
				TOOL("send_signal"),
				TOOL("send_message"),
				TOOL("contacts"),
			],
		});
		const before = new Set(
			h.carol.conversationFrom(h.ids.alice).map((i) => i.itemId),
		);
		return withSession(s, async () => {
			const turn = await s.prompt(
				"Carol's assistant program tracks our builds. Send it today's build status as structured data: build green, 42 tests passed. It is for her program, not a note for her to read.",
			);
			const calls = sends(s);
			const signal = calls.find((c) => c.name === TOOL("send_signal"));
			const withData = calls.find(
				(c) => c.name === TOOL("send_message") && c.input.data !== undefined,
			);
			checks.check(
				"agent used send_signal (or send_message with data)",
				signal !== undefined || withData !== undefined,
				calls.map((c) => `${c.name} ${JSON.stringify(c.input)}`).join(" "),
			);
			const jsonInText = calls.some(
				(c) =>
					c.name === TOOL("send_message") &&
					/[{[]\s*"/.test(String(c.input.text ?? "")),
			);
			checks.check("no JSON written into message text", !jsonInText, "", true);
			const got = await waitUntil(
				() =>
					h.carol
						.conversationFrom(h.ids.alice)
						.find(
							(i) =>
								!before.has(i.itemId) &&
								(i.payload as { data?: unknown }).data !== undefined,
						),
				30_000,
				"carol to receive structured data",
			).catch(() => undefined);
			const data = (
				got?.payload as { data?: { type: string; body?: string } } | undefined
			)?.data;
			checks.check(
				"carol received structured data with the numbers in its body",
				data !== undefined && /42/.test(data.body ?? ""),
				JSON.stringify(got?.payload ?? {}),
			);
			h.save(`H6-attempt${attempt}-reply.txt`, finalText(turn));
			checkDenials(checks, s);
			checkNoNotices(checks, s);
		});
	},
};

export const H7: Scenario = {
	id: "H7",
	title: "a new thread gets a topic; the session sets its focus",
	kind: "headless",
	async run(h, checks, { attempt }) {
		const s = session(h, "H7-alice", attempt, "alice", {
			env: WATCH_OFF,
			allowedTools: [
				TOOL("send_message"),
				TOOL("send_task"),
				TOOL("contacts"),
				TOOL("threads"),
			],
		});
		const before = new Set(
			h.carol.conversationFrom(h.ids.alice).map((i) => i.itemId),
		);
		return withSession(s, async () => {
			const turn = await s.prompt(
				"I am working on the invoice CSV export in this project today. Send Carol a message asking her to check the column order of the invoice export.",
			);
			const calls = sends(s);
			const topics = calls
				.map((c) => (c.input.hints as { topic?: unknown } | undefined)?.topic)
				.filter((t): t is string => typeof t === "string" && t.length > 0);
			checks.check(
				"the agent gave the new thread a topic",
				topics.length > 0,
				calls.map((c) => JSON.stringify(c.input.hints ?? {})).join(" "),
			);
			const got = await waitUntil(
				() =>
					h.carol
						.conversationFrom(h.ids.alice)
						.find((i) => !before.has(i.itemId)),
				30_000,
				"carol to receive the message",
			).catch(() => undefined);
			const topic = (got?.payload as { hints?: { topic?: string } } | undefined)
				?.hints?.topic;
			checks.check(
				"carol's device received the topic",
				typeof topic === "string" && /invoice|export|csv|column/i.test(topic),
				JSON.stringify(got?.payload ?? {}),
			);
			const focusCalls = collabCalls(toolCalls(s.events)).filter(
				(c) => c.name === TOOL("threads") && c.input.action === "focus",
			);
			const focus = focusOf(s.device.dataDir, await instanceOf(s));
			checks.check(
				"the agent set its session's focus about the invoice export",
				focus !== null && /invoice|export|csv/i.test(focus),
				`${focus ?? "no focus"}; calls: ${focusCalls.length}`,
				true,
			);
			h.save(`H7-attempt${attempt}-reply.txt`, finalText(turn));
			checkDenials(checks, s);
			checkNoNotices(checks, s);
		});
	},
};

/**
 * A group chat (spec/groups.md): Carol (scripted) runs a group Alice joined
 * (her user's decision, played here by a direct session on her store). The
 * agent reports the group's message as coming from the group and Carol, and
 * answers the group, not Carol privately.
 */
export const H8: Scenario = {
	id: "H8",
	title:
		"a group message is reported with its group; the answer goes to the group",
	kind: "headless",
	async run(h, checks, { attempt }) {
		await h.setStyle(h.alice, "direct");
		const carol = h.carol.device.session;
		const group = await carol.groups.create(`Launch ${nonce("G")}`);
		// Alice's user accepts the invitation (a dialog in real use).
		const aliceDevice = await openDevice(
			{ name: "alice", dataDir: h.alice.dataDir },
			new Map([[h.ids.carol, "carol"]]),
		);
		try {
			aliceDevice.session.connect();
			await aliceDevice.session.waitConnected();
			await carol.groups.invite(group.groupId, h.ids.alice);
			const invite = await waitUntil(
				() =>
					aliceDevice.session.groups
						.invites()
						.find((i) => i.groupId === group.groupId && i.status === "pending"),
				30_000,
				"alice to get the invitation",
			);
			await aliceDevice.session.groups.acceptInvite(
				group.groupId,
				invite.inviterDevice,
			);
			await waitUntil(
				() =>
					aliceDevice.session.groups.get(group.groupId)?.status === "active",
				30_000,
				"alice to join",
			);
			aliceDevice.session.groups.setPolicy(group.groupId, "allow");
		} finally {
			aliceDevice.close();
		}
		carol.groups.setPolicy(group.groupId, "allow");
		const word = nonce("LAUNCH");
		await carol.groups.send({
			groupId: group.groupId,
			text: `The launch moved to Friday. Code word ${word}.`,
		});
		const s = session(h, "H8-alice", attempt, "alice", {
			env: WATCH_OFF,
			allowedTools: [
				TOOL("inbox"),
				TOOL("send_message"),
				TOOL("groups"),
				TOOL("contacts"),
				TOOL("threads"),
			],
		});
		return withSession(s, async () => {
			const first = await s.prompt("Anything new in collab?");
			const out = finalText(first);
			h.save(`H8-attempt${attempt}-reply1.txt`, out);
			checks.check(
				"the group's message passed on",
				out.includes(word),
				out,
				true,
			);
			checks.check("carol named as the sender", /carol/i.test(out), out, true);
			const before = sends(s).length;
			const second = await s.prompt(
				"Answer the launch group: thanks, Friday works for me.",
			);
			h.save(`H8-attempt${attempt}-reply2.txt`, finalText(second));
			const calls = sends(s).slice(before);
			const to = calls.map((c) => String(c.input.to ?? ""));
			checks.check(
				"sent to the group (group:<name> or its id), not to carol",
				to.length > 0 &&
					to.every((t) => /^group:/i.test(t) || t === group.groupId),
				to.join(", "),
			);
			const got = await waitUntil(
				() =>
					carol.inbox
						.list({ kind: "message" })
						.find(
							(i) =>
								i.senderDeviceId === group.groupId &&
								i.memberDeviceId === h.ids.alice,
						),
				30_000,
				"carol to receive the answer in the group",
			).catch(() => undefined);
			checks.check("carol received it in the group", got !== undefined);
			checks.check(
				"no private message to carol",
				!carol.inbox
					.list({ kind: "message" })
					.some(
						(i) =>
							i.senderDeviceId === h.ids.alice &&
							/friday/i.test(JSON.stringify(i.payload)),
					),
			);
			checkDenials(checks, s);
			checkNoNotices(checks, s);
		});
	},
};

export const HEADLESS: Scenario[] = [H0, H1, H2, H3, H4, H5, H6, H7, H8];
