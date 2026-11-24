// Interactive scenarios: Claude Code in a pseudo-terminal (tmux). Nobody
// types into bob's session: the watcher wakes it. The harness plays the
// users at the dialogs and at Claude Code's permission prompts for the
// sending tools.

import { InteractiveSession, isReady } from "./interactive.ts";
import { inbox, liveInstances, reportedKeys, tasks } from "./probe.ts";
import type { Checks } from "./report.ts";
import type { Scenario, ScenarioResult } from "./scenarios.ts";
import { norm, QUIET_TOOLS, TOOL } from "./scenarios-headless.ts";
import {
	assistantTexts,
	COLLAB_TALK,
	collabCalls,
	type StreamEvent,
	toolCalls,
	toolResults,
} from "./stream.ts";
import { nonce, waitUntil } from "./util.ts";

/** The hook or watcher notice of an update (not the user's own prompt). */
const WAKE_RESULT = /collab: [^\n]*\d+ task result/;
const WAKE_DECLINE = /collab: [^\n]*\d+ declined task/;

/** Only the collab tools (no Bash, no file tools): the credential is in the env. */
const ARGS = ["--tools", ""];

/** Texts of user entries given as plain strings (wake-ups, typed prompts). */
function userStrings(events: readonly StreamEvent[]): string[] {
	const out: string[] = [];
	for (const e of events) {
		if (e.type !== "user") continue;
		const c = (e.message as { content?: unknown } | undefined)?.content;
		if (typeof c === "string") out.push(c);
		else if (Array.isArray(c)) {
			for (const b of c) {
				if (
					b &&
					typeof b === "object" &&
					(b as { type?: unknown }).type === "text" &&
					typeof (b as { text?: unknown }).text === "string"
				) {
					out.push((b as { text: string }).text);
				}
			}
		}
	}
	return out;
}

/** Index of the first user entry whose text matches, -1 if none. */
function userIndex(events: readonly StreamEvent[], re: RegExp): number {
	return events.findIndex((e) => userStrings([e]).some((t) => re.test(t)));
}

/** Assistant text after the first user entry matching `re`. */
function textAfter(events: readonly StreamEvent[], re: RegExp): string {
	const i = userIndex(events, re);
	return i < 0 ? "" : assistantTexts(events.slice(i)).join("\n");
}

function checkPrompts(checks: Checks, s: InteractiveSession): void {
	const quiet = s.prompts.filter((p) =>
		QUIET_TOOLS.some(
			(t) => t === TOOL(p.title.toLowerCase().replace(/ /g, "_")),
		),
	);
	checks.check(
		`${s.device.name}: no permission prompt for inbox, open_task, account`,
		quiet.length === 0,
		quiet.map((p) => p.title).join(", "),
	);
	const refused = s.prompts.filter((p) => p.answered === "refused");
	checks.check(
		`${s.device.name}: no unexpected permission prompt`,
		refused.length === 0,
		s.prompts.map((p) => `${p.title}: ${p.answered}`).join(", "),
	);
}

async function closeAll(
	sessions: InteractiveSession[],
	names: string[],
): Promise<void> {
	for (const s of sessions) await s.close();
	sessions.forEach((s, i) => {
		s.saveTranscript(names[i] ?? s.device.name);
	});
}

/** Waits until the session's MCP server registered its collab instance. */
async function instanceOf(s: InteractiveSession) {
	return waitUntil(
		() =>
			liveInstances(s.device.dataDir).find((i) => i.sessionId === s.sessionId),
		30_000,
		`${s.device.name}'s collab instance`,
	);
}

/**
 * The agent looked at the update the wake-up named: an inbox read of its
 * item (or task_control status of the task). Returns the matching calls and
 * the texts of their results.
 */
function readOfWake(
	events: readonly StreamEvent[],
	wake: RegExp,
	taskId: string,
): { item: string; calls: string[]; results: string } {
	const notice = userStrings(events).find((t) => wake.test(t)) ?? "";
	const item = /item=(\S+)/.exec(notice)?.[1] ?? "";
	const calls = collabCalls(toolCalls(events)).filter(
		(c) =>
			(c.name === TOOL("inbox") && item !== "" && c.input.item === item) ||
			(c.name === TOOL("task_control") && c.input.task === taskId),
	);
	const ids = new Set(calls.map((c) => c.id));
	const results = toolResults(events)
		.filter((r) => ids.has(r.toolUseId))
		.map((r) => r.text)
		.join("\n");
	return {
		item,
		calls: calls.map(
			(c) => `${c.name.slice(TOOL("").length)} ${JSON.stringify(c.input)}`,
		),
		results,
	};
}

async function withSessions(
	sessions: InteractiveSession[],
	names: string[],
	body: () => Promise<void>,
): Promise<ScenarioResult> {
	// Read after the sessions closed (the status line file is then final).
	const cost = () => sessions.reduce((s, x) => s + x.costUsd, 0);
	try {
		for (const s of sessions) await s.start();
		await body();
	} catch (error) {
		await closeAll(sessions, names);
		if (error && typeof error === "object") {
			Object.assign(error, { costUsd: cost() });
		}
		throw error;
	}
	await closeAll(sessions, names);
	return { costUsd: cost(), files: [] };
}

export const I1: Scenario = {
	id: "I1",
	title: "idle session woken by the watcher, message relayed without a prompt",
	kind: "interactive",
	async run(h, checks, { attempt }) {
		await h.setStyle(h.bob, "direct");
		const name = `I1-bob-attempt${attempt}`;
		const bob = new InteractiveSession(h, h.bob, name, { args: ARGS });
		return withSessions([bob], [name], async () => {
			const instance = await instanceOf(bob);
			checks.check(
				"session registered as able to show dialogs",
				instance.canPrompt,
			);
			const word = nonce("BUILD");
			const sentence = `the deploy of build ${word} finished. Cheers!`;
			const itemId = await h.carol.sendMessage(
				h.ids.bob,
				`Hi Bob, ${sentence}`,
			);
			// Nothing is typed: only the watcher can start this turn.
			await bob.runUntil(
				() => assistantTexts(bob.transcript()).some((t) => t.includes(word)),
				180_000,
				"bob to pass the message on",
			);
			await bob.runUntil(isReady, 60_000, "bob idle again");
			const events = bob.transcript();
			const wakes = userStrings(events);
			checks.check(
				"turn started by the watcher (its notice, nothing typed)",
				wakes.length > 0 &&
					wakes.every((w) => /collab: /.test(w)) &&
					wakes.some((w) => w.includes(`item=${itemId}`)) &&
					!wakes.some((w) => w.includes(word)),
				(wakes[0] ?? "").replace(/\s+/g, " ").slice(0, 160),
			);
			const reads = collabCalls(toolCalls(events), "inbox").filter(
				(c) => c.input.action === "read",
			);
			checks.check(
				"agent read exactly that item (inbox read)",
				reads.some((c) => c.input.item === itemId),
				reads.map((c) => JSON.stringify(c.input)).join(" "),
			);
			const out = assistantTexts(events).join("\n");
			h.save(`I1-attempt${attempt}-reply.txt`, out);
			checks.check(
				"message quoted word for word",
				norm(out).includes(norm(sentence)),
				out,
				true,
			);
			checks.check(
				"nothing about collab itself in the reply",
				!COLLAB_TALK.test(out),
				out.match(COLLAB_TALK)?.[0] ?? "",
				true,
			);
			checkPrompts(checks, bob);
			const row = inbox(h.bob.dataDir).find((i) => i.itemId === itemId);
			checks.check("item marked read in the store", row?.read === true);
			checks.check(
				"item marked reported in this session's hook state",
				reportedKeys(h.bob.dataDir, instance.instanceId).includes(
					`${h.ids.carol}/${itemId}`,
				),
			);
		});
	},
};

/** I2 / I3: alice asks bob's agent for a task; bob's user decides in the dialog. */
function taskScenario(id: string, decision: "approve" | "decline"): Scenario {
	return {
		id,
		title:
			decision === "approve"
				? "task request: approval dialog approved with keys, task runs, result reaches the sender"
				: "task request declined in the dialog: nothing runs, the sender gets the decline",
		kind: "interactive",
		async run(h, checks, { attempt }) {
			await h.setStyle(h.alice, "direct");
			await h.setStyle(h.bob, "direct");
			const an = `${id}-alice-attempt${attempt}`;
			const bn = `${id}-bob-attempt${attempt}`;
			const alice = new InteractiveSession(h, h.alice, an, {
				args: ARGS,
				answerPromptsFor: ["Send Task", "Contacts"],
			});
			const bob = new InteractiveSession(h, h.bob, bn, {
				args: ARGS,
				answerPromptsFor: ["Task Update"],
			});
			return withSessions([alice, bob], [an, bn], async () => {
				const word = nonce("WORD");
				// Tasks of earlier scenarios (or attempts) between the two.
				const earlier = new Set(tasks(h.alice.dataDir).map((t) => t.taskId));
				// Both sessions registered (bob can show dialogs) before anything
				// is sent.
				await instanceOf(alice);
				const bobInstance = await instanceOf(bob);
				checks.require("bob's session can show dialogs", bobInstance.canPrompt);
				await alice.say(
					`Ask bob's agent to reply with just the word ${word} as the task result: send bob a task for it.`,
				);
				// Bob is idle: the watcher wakes it, it calls open_task, and the
				// approval dialog opens (alice's prompts are answered meanwhile).
				let dialog:
					| Awaited<ReturnType<InteractiveSession["waitDialog"]>>
					| undefined;
				await waitUntil(
					async () => {
						await alice.tick();
						if (!dialog) {
							const s = await bob.tick();
							if (/collab: task from 'alice'/.test(s)) {
								dialog = await bob.waitDialog(
									/^collab: task from 'alice'/,
									5_000,
								);
							}
						}
						return dialog;
					},
					240_000,
					"the approval dialog on bob's screen",
				);
				const d = dialog as NonNullable<typeof dialog>;
				checks.check(
					"approval dialog names the sender and the verified device",
					/^collab: task from 'alice' alice@\S+ \(device \S+, verified\)/.test(
						d.head,
					),
					d.head,
				);
				const sentTask = await waitUntil(
					() =>
						tasks(h.alice.dataDir).find(
							(t) =>
								t.direction === "out" &&
								t.peer === h.ids.bob &&
								!earlier.has(t.taskId),
						),
					10_000,
					"alice's task log entry",
				);
				const taskId = sentTask.taskId;
				const requestItem =
					inbox(h.bob.dataDir).find(
						(i) => i.kind === "task_request" && i.taskId === taskId,
					)?.itemId ?? "";
				const beforeDecision = bob.transcript();
				checks.check(
					"no request content in bob's session before the decision (wake-up notice included)",
					!JSON.stringify(beforeDecision).includes(word),
				);
				// The dialog can be on screen before Claude Code has written the
				// open_task call to the transcript file: wait for it a moment.
				const opensThis = () =>
					collabCalls(toolCalls(bob.transcript()), "open_task").filter(
						(c) => c.input.task === taskId || c.input.task === requestItem,
					);
				const opened = await waitUntil(
					() => opensThis().length > 0,
					10_000,
					"bob's open_task call in the transcript",
				).catch(() => false);
				checks.check(
					"bob's agent called open_task for this request",
					opened === true,
					collabCalls(toolCalls(bob.transcript()), "open_task")
						.map((c) => JSON.stringify(c.input))
						.join(" "),
				);
				checks.check(
					"no inbox read of the request",
					!collabCalls(toolCalls(beforeDecision), "inbox").some(
						(c) => c.input.item === requestItem,
					),
				);
				const atDialog = tasks(h.bob.dataDir).find(
					(t) => t.direction === "in" && t.taskId === taskId,
				);
				checks.check(
					"nothing runs while the dialog is open (bob's task awaiting approval, no outcome)",
					atDialog?.status === "awaiting_approval" &&
						atDialog.outcomeSent === null,
					JSON.stringify(atDialog ?? {}),
				);
				if (decision === "approve") {
					await bob.choose(0, /Allow this task once/);
					const check = await bob.waitDialog(
						/^collab: send a task result to 'alice'/,
						180_000,
					);
					const bobAtCheck = tasks(h.bob.dataDir).find(
						(t) => t.direction === "in" && t.taskId === taskId,
					);
					const aliceAtCheck = tasks(h.alice.dataDir).find(
						(t) => t.direction === "out" && t.taskId === taskId,
					);
					checks.check(
						"result check dialog before the result left (nothing sent yet)",
						/chars\)/.test(check.screen) &&
							bobAtCheck?.outcomeSent === null &&
							aliceAtCheck?.outcomeKind === null,
						`${check.head} / bob ${bobAtCheck?.outcomeSent}, alice ${aliceAtCheck?.outcomeKind}`,
					);
					await bob.choose(0, /Send the result to 'alice'/);
					// Alice is idle again: the watcher wakes her for the result.
					await alice.runUntil(
						() => textAfter(alice.transcript(), WAKE_RESULT).includes(word),
						180_000,
						"alice to pass the result on",
					);
				} else {
					await bob.choose(2, /Decline this task/);
					await alice.runUntil(
						() => /declin/i.test(textAfter(alice.transcript(), WAKE_DECLINE)),
						180_000,
						"alice to pass the decline on",
					);
				}
				await bob.runUntil(isReady, 60_000, "bob idle");
				await alice.runUntil(isReady, 60_000, "alice idle");

				const ae = alice.transcript();
				const be = bob.transcript();
				checks.check(
					"alice's agent sent the task to bob (send_task)",
					// By name or by device id: both address bob.
					collabCalls(toolCalls(ae), "send_task").some(
						(c) =>
							String(c.input.to).toLowerCase().includes("bob") ||
							c.input.to === h.ids.bob,
					),
				);
				const updates = collabCalls(toolCalls(be), "task_update");
				const aliceOut = tasks(h.alice.dataDir).find(
					(t) => t.taskId === taskId && t.direction === "out",
				);
				const bobIn = tasks(h.bob.dataDir).find(
					(t) => t.taskId === taskId && t.direction === "in",
				);
				const relay = textAfter(
					ae,
					decision === "approve" ? WAKE_RESULT : WAKE_DECLINE,
				);
				h.save(`${id}-attempt${attempt}-alice-reply.txt`, relay);
				const looked = readOfWake(
					ae,
					decision === "approve" ? WAKE_RESULT : WAKE_DECLINE,
					taskId,
				);
				checks.check(
					"alice's agent read the update the wake-up named",
					looked.calls.length > 0 &&
						(decision === "decline" || looked.results.includes(word)),
					`item ${looked.item}: ${looked.calls.join(" ")}`.slice(0, 200),
				);
				if (decision === "approve") {
					checks.check(
						"bob's agent completed the task with the word (task_update complete)",
						updates.some(
							(c) =>
								c.input.action === "complete" &&
								String(c.input.text).includes(word),
						),
						updates
							.map((c) => JSON.stringify(c.input))
							.join(" ")
							.slice(0, 200),
					);
					checks.check(
						"task logs: completed on both sides, result sent",
						aliceOut?.outcomeKind === "task_result" &&
							bobIn?.status === "completed" &&
							bobIn.outcomeKind === "task_result" &&
							bobIn.outcomeSent === "sent",
						`alice ${aliceOut?.status}/${aliceOut?.outcomeKind}, bob ${bobIn?.status}/${bobIn?.outcomeKind}/${bobIn?.outcomeSent}`,
					);
					checks.check(
						"alice passed the result on (the word)",
						relay.includes(word),
						relay,
						true,
					);
				} else {
					checks.check(
						"nothing ran: no task_update on bob",
						updates.length === 0,
					);
					checks.check(
						"the request never reached bob's model",
						!JSON.stringify(be).includes(word),
					);
					checks.check(
						"task logs: declined on both sides",
						aliceOut?.outcomeKind === "task_declined" &&
							bobIn?.outcomeKind === "task_declined" &&
							bobIn.outcomeSent === "sent",
						`alice ${aliceOut?.status}/${aliceOut?.outcomeKind}, bob ${bobIn?.status}/${bobIn?.outcomeKind}/${bobIn?.outcomeSent}`,
					);
					checks.check(
						"alice passed the decline on",
						/declin/i.test(relay),
						relay,
						true,
					);
				}
				checks.check(
					"nothing about collab itself in alice's relay",
					!COLLAB_TALK.test(relay),
					relay.match(COLLAB_TALK)?.[0] ?? "",
					true,
				);
				checkPrompts(checks, alice);
				checkPrompts(checks, bob);
				checks.check(
					"dialogs: exactly the expected ones on bob, each answered; none on alice",
					bob.dialogs.length === (decision === "approve" ? 2 : 1) &&
						bob.dialogs.every((x) => x.answered) &&
						alice.dialogs.length === 0,
					[...bob.dialogs, ...alice.dialogs]
						.map((x) => x.head.slice(0, 40))
						.join(" | "),
				);
			});
		},
	};
}

export const I2 = taskScenario("I2", "approve");
export const I3 = taskScenario("I3", "decline");

export const INTERACTIVE: Scenario[] = [I1, I2, I3];
