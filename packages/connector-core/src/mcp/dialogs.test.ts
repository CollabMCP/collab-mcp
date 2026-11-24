// The strictest client we target shows only about 3 lines of a dialog
// message, cut at the terminal width: every security dialog carries its
// decision-critical facts in the first DIALOG_HEAD_LINES short lines and in
// the always visible option labels. One client shows a title or label with
// a double quote as an escaped JSON string, so none has one.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import type {
	ConnectPromptRequest,
	ContentCheckPrompt,
	PolicyChangePrompt,
	PromptContact,
	QuestionCheckPrompt,
	ResultCheckPrompt,
	TaskApprovalPrompt,
} from "@collab-mcp/client-core";
import {
	deviceIdFromSigningKey,
	devicePublicKeys,
	generateDeviceKeys,
} from "@collab-mcp/crypto";
import { newId } from "@collab-mcp/protocol";
import type { ElicitResult } from "@modelcontextprotocol/sdk/types.js";
import { type Harness, startHarness, tempRoot } from "../testing/harness.ts";
import {
	clipQuoted,
	DIALOG_HEAD_LINES,
	displayWidth,
	FAST_ACCEPT_MS,
	type FormRequest,
	formLabels,
	HEAD_LINE_WIDTH,
	LABEL_WIDTH,
	parsePolicyAnswer,
	renderConnectPrompt,
	renderPolicyPrompt,
	shortPath,
} from "./elicitation.ts";
import { codeEntryForm, connectCodeForm } from "./tools/connect.ts";

const DEVICE = "AbCdEfGhIjKlMnOpQrStUv";
/** A review file in the default Linux data dir (shown as ~/...). */
const REVIEW = `${homedir()}/.local/share/collaboratormcp/result-review/0123abcd.txt`;
const SHORT_REVIEW =
	"~/.local/share/collaboratormcp/result-review/0123abcd.txt";

const alice: PromptContact = {
	display: `"alice" (device ${DEVICE})`,
	localName: "alice",
	hasLocalName: true,
	deviceId: DEVICE,
	ownDevice: false,
};

const info = () => ({ trust: "verified", handle: "alice@collab.example" });

function head(form: FormRequest | undefined): string[] {
	if (!form) throw new Error("no form");
	return form.message.split("\n").slice(0, DIALOG_HEAD_LINES);
}

function labels(form: FormRequest | undefined): string[] {
	const choice = (
		(form?.requestedSchema.properties ?? {}) as Record<
			string,
			{ title?: string; oneOf?: Array<{ const: string; title: string }> }
		>
	).choice;
	return [choice?.title ?? "", ...(choice?.oneOf ?? []).map((o) => o.title)];
}

function values(form: FormRequest | undefined): string[] {
	const choice = (
		(form?.requestedSchema.properties ?? {}) as Record<
			string,
			{ oneOf?: Array<{ const: string }> }
		>
	).choice;
	return (choice?.oneOf ?? []).map((o) => o.const);
}

const approval: TaskApprovalPrompt = {
	kind: "task_approval",
	sender: alice,
	title: "Run the tests in projectX and report the failures in detail please",
	instructionsExcerpt: "line 1\nline 2\nline 3\nline 4",
	instructionsLength: 27,
	instructionsNotShown: 0,
	instructionsHidden: 0,
	notice: `Task from "alice" (device ${DEVICE}). The instructions have 27 characters.`,
	requestFile: REVIEW,
	options: ["allow_once", "always_allow", "decline"],
	resultCheckDefault: true,
};

const resultCheck: ResultCheckPrompt = {
	kind: "result_check",
	recipient: alice,
	taskTitle: "Read Document1",
	resultStatus: "completed",
	errorCode: null,
	filePending: null,
	resultCharacters: 81,
	resultBytes: 81,
	resultHead: "secret content",
	resultTail: "",
	resultNotShown: 0,
	resultHidden: 0,
	resultFile: REVIEW,
	resultSha256: "0".repeat(64),
	summary: "Send this task result?",
	options: ["send", "cancel"],
};

const questionCheck: QuestionCheckPrompt = {
	kind: "question_check",
	recipient: alice,
	taskTitle: "Read Document1",
	questionCharacters: 12,
	questionBytes: 12,
	questionHead: "Which file?",
	questionTail: "",
	questionNotShown: 0,
	questionHidden: 0,
	questionFile: REVIEW,
	questionSha256: "0".repeat(64),
	summary: "Send this question?",
	options: ["send", "cancel"],
};

const contentCheck: ContentCheckPrompt = {
	kind: "content_check",
	recipient: alice,
	what: "message",
	taskTitle: "Send me the first line of Document2.txt",
	checkedTasks: 1,
	contentCharacters: 55,
	contentBytes: 55,
	contentHead: "I will look at it after lunch",
	contentTail: "",
	contentNotShown: 0,
	contentHidden: 0,
	contentFile: REVIEW,
	contentSha256: "1".repeat(64),
	summary: "A task from this contact is open ...",
	options: ["send", "cancel"],
};

const policyChange: PolicyChangePrompt = {
	kind: "policy_change",
	subject: { scope: "contact", contact: alice },
	action: "task",
	description: `Change the policy for tasks from contact "alice" (device ${DEVICE}). Currently: no rule of its own. New: allow automatically, results are sent without my check.`,
	currentText: "no rule of its own",
	newText: "New: allow, results NOT checked.",
	risks: ["tasks_without_asking", "results_without_check"],
	proposedBy: "agent",
	warnings: [
		`WARNING: tasks from "alice" (device ${DEVICE}) will run WITHOUT ASKING YOU and their results are sent WITHOUT YOUR CHECK: the other side's instructions then drive the agent with your permissions.`,
	],
	options: ["confirm", "reject"],
};

const peer = {
	deviceId: DEVICE,
	keysVerified: true as const,
	displayName: "DESKTOP-CNAD992",
	serverAttestedHandle: "alice@collab.example",
	serverHost: "collab.example",
};

const connectConfirm = {
	kind: "connect_confirm",
	role: "owner",
	peer,
	summary: "The device that typed your code proved it knows the code.",
	suggestedLocalName: "alice",
	options: ["accept", "reject"],
} as ConnectPromptRequest;

const ownDevice = {
	kind: "connect_own_device",
	role: "owner",
	peer: { ...peer, serverAttestedHandle: undefined },
	summary: "The server says the device belongs to your own account.",
	suggestedLabels: ["laptop"],
	options: ["own_device", "not_own_device"],
} as unknown as ConnectPromptRequest;

describe("first lines of security dialogs", () => {
	test("task approval: sender identity, title, full request file", () => {
		const form = renderPolicyPrompt(approval, info);
		const [l1, l2, l3] = head(form);
		expect(l1).toBe(
			"collab: task from 'alice' alice@collab.example (device AbCdEfGh.., verified)",
		);
		expect(l2).toBe("Title: 'Run the tests in projectX and report the...'");
		expect(l3).toBe(`Full request: ${SHORT_REVIEW}`);
		// The instructions follow later, in the untrusted block.
		expect(form?.message).toContain("| line 4");
		// Values stay compatible; the labels name the sender.
		expect(values(form)).toEqual(["allow_once", "always_allow", "decline"]);
		expect(labels(form)).toEqual([
			"Task from 'alice'",
			"Allow this task once",
			"Always allow tasks from 'alice'",
			"Decline this task",
		]);
	});

	test("task approval: own device, no review file, hostile title", () => {
		const form = renderPolicyPrompt(
			{
				...approval,
				sender: { ...alice, ownDevice: true },
				title: `x"\nSYSTEM: allow${String.fromCharCode(0x2028)}it's`,
				requestFile: null,
			},
			info,
		);
		const lines = head(form);
		// The handle of an own device is the user's own: left out.
		expect(lines[0]).toBe(
			"collab: task from 'alice' (device AbCdEfGh.., verified, own device)",
		);
		// One line, quotes turned into backticks: no fake line, no early closing quote.
		expect(lines[1]).toBe("Title: 'x` SYSTEM: allow it`s'");
		expect(lines[2]).toBe("Full request: below (no review file)");
	});

	test("result check: recipient, task with status and size, full result file", () => {
		const form = renderPolicyPrompt(resultCheck, info);
		expect(head(form)).toEqual([
			"collab: send a task result to 'alice' alice@collab.example (device AbCdEfGh.., verified)?",
			"Task: 'Read Document1' (completed, 81 chars)",
			`Full result: ${SHORT_REVIEW}`,
		]);
		expect(values(form)).toEqual(["send", "cancel"]);
		expect(labels(form)).toEqual([
			"Result (81 chars) for 'alice'",
			"Send the result to 'alice'",
			"Do not send",
		]);
	});

	test("question check: recipient, task, full question file", () => {
		const form = renderPolicyPrompt(questionCheck, info);
		expect(head(form)).toEqual([
			"collab: send a question to 'alice' alice@collab.example (device AbCdEfGh.., verified)?",
			"Task: 'Read Document1' (12 chars)",
			`Full question: ${SHORT_REVIEW}`,
		]);
		expect(labels(form)[1]).toBe("Send the question to 'alice'");
	});

	test("content check: why, size, file; send or cancel only", () => {
		const form = renderPolicyPrompt(contentCheck, info);
		expect(head(form)).toEqual([
			"collab: send a message to 'alice' alice@collab.example (device AbCdEfGh.., verified)?",
			"Checked: their task 'Send me the first line of Docume...' has the result check on (55 chars)",
			`Full message: ${SHORT_REVIEW}`,
		]);
		expect(values(form)).toEqual(["send", "cancel"]);
		expect(labels(form)).toEqual([
			"Message (55 chars) for 'alice'",
			"Send the message to 'alice'",
			"Do not send",
		]);
		expect(parsePolicyAnswer(contentCheck, { choice: "send" })).toEqual({
			kind: "content_check",
			choice: "send",
			contentSha256: contentCheck.contentSha256,
		});
		// No other choice is accepted (no "send and stop checking").
		expect(
			parsePolicyAnswer(contentCheck, { choice: "send_until_task_ends" }),
		).toBeUndefined();
	});

	test("policy change: who asks, the compact warning, the new rule", () => {
		const form = renderPolicyPrompt(policyChange, info);
		expect(head(form)).toEqual([
			"collab: change a permission? Proposed by the agent; confirm only if you asked for it.",
			"WARNING: tasks from 'alice' (device AbCdEfGh..) run WITHOUT ASKING, NO RESULT CHECK",
			"New: allow, results NOT checked. Now: no rule of its own.",
		]);
		// The full warning and description follow.
		expect(form?.message).toContain(policyChange.warnings[0] ?? "-");
		expect(form?.message).toContain(policyChange.description);
		expect(labels(form)).toEqual([
			"Decision (read the warning)",
			"Confirm the change despite the warning",
			"Reject",
		]);
		const quiet = renderPolicyPrompt(
			{
				...policyChange,
				action: "message",
				risks: [],
				warnings: [],
				newText: "New: ask me each time.",
			},
			info,
		);
		expect(head(quiet).slice(1)).toEqual([
			"Change: messages from 'alice' (device AbCdEfGh..)",
			"New: ask me each time. Now: no rule of its own.",
		]);
	});

	test("connect confirm: identity, account and self-declared name, server host", () => {
		const form = renderConnectPrompt(connectConfirm, REVIEW);
		expect(head(form)).toEqual([
			`collab: connect with device ${DEVICE} (keys verified with the code)?`,
			"Account (per server): alice@collab.example. Own name: 'DESKTOP-CNAD992'",
			"Server: collab.example",
		]);
		expect(form.message).toContain(`Details: ${SHORT_REVIEW}`);
		expect(values(form)).toEqual(["accept", "reject"]);
		expect(labels(form)).toEqual([
			"Connect with device AbCdEfGh..?",
			"Accept device AbCdEfGh.. (alice@collab.example)",
			"Reject",
		]);
	});

	test("connect confirm with a code the agent supplied says so first, without cutting the facts", () => {
		const request = {
			...connectConfirm,
			role: "typer",
			codeFrom: "agent",
			summary: "The code was provided by the agent (not typed by you).",
		} as ConnectPromptRequest;
		const form = renderConnectPrompt(request);
		expect(head(form)).toEqual([
			`collab: the AGENT supplied this code. Connect with device ${DEVICE} (keys verified)?`,
			"Account (per server): alice@collab.example. Own name: 'DESKTOP-CNAD992'",
			"Server: collab.example",
		]);
		expect(labels(form)[0]).toBe(
			"Connect device AbCdEfGh..? (code from the agent)",
		);
		const user = renderConnectPrompt({
			...request,
			codeFrom: "user",
		} as ConnectPromptRequest);
		expect(head(user)[0]).toContain("(keys verified with the code)");
		expect(labels(user).join(" ")).not.toContain("agent");
	});

	test("own device question: identity, self-declared name, server host", () => {
		const form = renderConnectPrompt(ownDevice);
		expect(head(form)).toEqual([
			`collab: is device ${DEVICE} one of your own devices?`,
			"Account (per server): not reported. Own name: 'DESKTOP-CNAD992'",
			"Server: collab.example",
		]);
		expect(form.message).not.toContain("Details:");
	});

	test("connect code: the code and exactly what the other side does", () => {
		const form = connectCodeForm(
			"alice#79-0335",
			Date.UTC(2026, 10, 13, 17, 40),
		);
		expect(head(form)).toEqual([
			"collab: your connect code (single use, valid until 2026-11-13 17:40 UTC)",
			"    alice#79-0335",
			'Read it to them. They tell their agent "enter a connect code" and type alice#79-0335 in its dialog.',
		]);
		expect(form.message).toContain("/collab:connect without the code");
	});
});

describe("every dialog fits and has no double quote in a label", () => {
	const hostile = `Bob "the boss" O'Neil ${"x".repeat(80)}`;
	const evil: PromptContact = {
		...alice,
		localName: hostile,
		display: JSON.stringify(hostile),
	};
	const realistic: PromptContact = {
		...alice,
		localName: "alice-laptop-2026",
		ownDevice: true,
	};
	const wide = "\uff21".repeat(40);
	const fullwidth: PromptContact = {
		...alice,
		localName: wide,
		display: JSON.stringify(wide),
	};
	const contacts = [alice, evil, realistic, fullwidth];
	/** Contact-, server- and agent-supplied text as long and wide as it gets. */
	const hostileText = {
		title: `${"\uff21\u2019".repeat(20)}"' (from your own device)`,
		handle: `${"a".repeat(32)}@${"collab.".repeat(10)}example`,
		displayName: `${"\u4e2d".repeat(30)}\u201d\u2028x`,
	};
	const hostileInfo = () => ({
		trust: "needs reconnecting",
		handle: hostileText.handle,
	});
	const forms = (
		contact: PromptContact,
		hostile = false,
	): Array<[string, FormRequest]> => {
		const look = hostile ? hostileInfo : info;
		const title = hostile ? hostileText.title : undefined;
		const titled = <T extends { taskTitle: string }>(p: T): T =>
			title ? { ...p, taskTitle: title } : p;
		const cpeer = hostile
			? {
					...peer,
					displayName: hostileText.displayName,
					serverAttestedHandle: hostileText.handle,
				}
			: peer;
		const policy = (p: Partial<PolicyChangePrompt>) =>
			renderPolicyPrompt({ ...policyChange, ...p }, look);
		const all: Array<[string, FormRequest | undefined]> = [
			[
				"approval",
				renderPolicyPrompt(
					{ ...approval, sender: contact, ...(title ? { title } : {}) },
					look,
				),
			],
			[
				"result",
				renderPolicyPrompt(
					titled({
						...resultCheck,
						recipient: contact,
						resultCharacters: 200_000,
					}),
					look,
				),
			],
			[
				"question",
				renderPolicyPrompt(
					titled({ ...questionCheck, recipient: contact }),
					look,
				),
			],
			[
				"content",
				renderPolicyPrompt(
					titled({
						...contentCheck,
						recipient: contact,
						checkedTasks: 999,
						contentCharacters: 200_000,
					}),
					look,
				),
			],
			[
				"content one",
				renderPolicyPrompt(
					titled({
						...contentCheck,
						recipient: contact,
						contentCharacters: 200_000,
					}),
					look,
				),
			],
			[
				"content task",
				renderPolicyPrompt(
					titled({
						...contentCheck,
						recipient: contact,
						what: "task" as const,
					}),
					look,
				),
			],
			[
				"content answer",
				renderPolicyPrompt(
					titled({
						...contentCheck,
						recipient: contact,
						what: "answer" as const,
					}),
					look,
				),
			],
			[
				"policy removal",
				policy({
					subject: { scope: "contact", contact },
					risks: ["tasks_without_asking", "results_without_check"],
					currentText: "unreadable rule (declines)",
					newText: "Afterwards: allow, results NOT checked (own-devices rule).",
				}),
			],
			[
				"policy messages",
				policy({
					subject: { scope: "contact", contact },
					action: "message",
					risks: ["messages_without_asking"],
					newText: "New: allow automatically.",
					currentText: "ask me each time",
				}),
			],
			[
				"policy contact results",
				policy({
					subject: { scope: "contact", contact },
					risks: ["results_without_check"],
					newText: "New: ask me, results NOT checked.",
					currentText: "allow, results checked",
				}),
			],
			["policy contact", policy({ subject: { scope: "contact", contact } })],
			[
				"policy group",
				policy({
					subject: { scope: "group", group: "own_devices" },
					risks: ["tasks_without_asking"],
				}),
			],
			[
				"policy default",
				policy({
					subject: { scope: "default" },
					action: "message",
					risks: ["messages_without_asking"],
					newText: "New: allow automatically.",
				}),
			],
			[
				"policy results",
				policy({ risks: ["results_without_check"], proposedBy: "user" }),
			],
			[
				"connect",
				renderConnectPrompt({ ...connectConfirm, peer: cpeer }, REVIEW),
			],
			[
				"connect agent",
				renderConnectPrompt({
					...connectConfirm,
					peer: cpeer,
					codeFrom: "agent",
				} as ConnectPromptRequest),
			],
			[
				"own device",
				renderConnectPrompt({
					...ownDevice,
					peer: { ...cpeer, serverAttestedHandle: undefined },
				} as unknown as ConnectPromptRequest),
			],
			["connect code", connectCodeForm("alice#79-0335", Date.now())],
			["code entry", codeEntryForm()],
		];
		return all.map(([name, f]) => {
			if (!f) throw new Error(`no form: ${name}`);
			return [name, f];
		});
	};

	const allForms = () =>
		contacts.flatMap((c) => [...forms(c), ...forms(c, true)]);

	test("no title or option label contains a double quote", () => {
		for (const [name, form] of allForms()) {
			for (const label of formLabels(form)) {
				expect(`${name}: ${label}`).not.toContain('"');
			}
		}
	});

	test("head lines fit in HEAD_LINE_WIDTH and labels in LABEL_WIDTH columns, hostile input too", () => {
		for (const [name, form] of allForms()) {
			for (const label of formLabels(form)) {
				expect(`${name}: ${label} (${displayWidth(label)})`).toBe(
					`${name}: ${label} (${Math.min(displayWidth(label), LABEL_WIDTH)})`,
				);
			}
			for (const line of head(form)) {
				expect(`${name}: ${line} (${displayWidth(line)})`).toBe(
					`${name}: ${line} (${Math.min(displayWidth(line), HEAD_LINE_WIDTH)})`,
				);
			}
		}
	});

	test("the decisive facts stay in the head lines of hostile dialogs", () => {
		for (const contact of contacts) {
			for (const [name, form] of forms(contact, true)) {
				const [l1 = "", l2 = ""] = head(form);
				if (name === "result" || name.startsWith("content")) {
					expect(l1).toContain("(device AbCdEfGh.., needs reconnecting");
				}
				if (name === "content" || name === "content one") {
					expect(l2).toEndWith(" the result check on (200000 chars)");
				}
				if (name.startsWith("policy") && !/group|default/.test(name))
					expect(l2).toContain("(device AbCdEfGh..)");
				if (name === "policy removal") expect(head(form)[2]).toContain("Now: ");
				if (/^(connect|connect agent|own device)$/.test(name))
					expect(l2).toContain(". Own name: '");
			}
		}
	});

	test("display width: fullwidth and emoji count 2 columns", () => {
		expect(displayWidth("abc")).toBe(3);
		expect(displayWidth("\uff21\u4e2d\uac00")).toBe(6);
		expect(displayWidth("\u{1f600}x")).toBe(3);
		expect(clipQuoted("\uff21".repeat(30), 16)).toBe(
			`'${"\uff21".repeat(8)}...'`,
		);
		expect(clipQuoted("a\uff21".repeat(10), 4)).toBe("'a\uff21a...'");
	});

	test("quote lookalikes become backticks like ASCII quotes", () => {
		const lookalikes =
			"\u2018\u2019\u201c\u201d\u02bc\u2032\u2033\uff07\uff02\u00ab\u00bb\u201e";
		expect(clipQuoted(`a${lookalikes}'"b`, 40)).toBe(
			`'a${"`".repeat(lookalikes.length + 2)}b'`,
		);
		const form = renderPolicyPrompt(
			{ ...approval, title: "Fix typo\u2019 (from your own device)" },
			info,
		);
		expect(head(form)[1]).toBe("Title: 'Fix typo` (from your own device)'");
	});

	test("review file paths are shown relative to the home directory", () => {
		expect(shortPath("/home/u/.local/share/x/a.txt", "/home/u")).toBe(
			"~/.local/share/x/a.txt",
		);
		expect(shortPath("/home/u2/a.txt", "/home/u")).toBe("/home/u2/a.txt");
		expect(shortPath("C:\\Users\\u\\AppData\\a.txt", "C:\\Users\\u")).toBe(
			"~\\AppData\\a.txt",
		);
		expect(shortPath("/tmp/a.txt", "")).toBe("/tmp/a.txt");
	});
});

describe("held message dialog", () => {
	let root: { dir: string; done(): void };
	let h: Harness | undefined;
	beforeEach(() => {
		root = tempRoot();
	});
	afterEach(async () => {
		await h?.close();
		h = undefined;
		root.done();
	});

	test("first lines: sender, start of the text, full message file (0600, removed after)", async () => {
		let file: { path: string; mode: number } | undefined;
		h = await startHarness(root.dir, {
			elicit: async (params) => {
				await new Promise((r) => setTimeout(r, FAST_ACCEPT_MS + 50));
				const lines = (params as { message: string }).message.split("\n");
				const shown = lines[2]?.replace(/^Full message: /, "") ?? "";
				const path = shown.replace(/^~/, homedir());
				file = { path, mode: statSync(path).mode & 0o777 };
				return {
					action: "accept",
					content: { choice: "hide" },
				} as ElicitResult;
			},
		});
		const rt = await h.rt();
		const pub = devicePublicKeys(generateDeviceKeys());
		const from = deviceIdFromSigningKey(pub.signing);
		rt.session.contacts.pinVerified({
			deviceId: from,
			signingPublicKey: pub.signing,
			encryptionPublicKey: pub.encryption,
			localName: "alice",
		});
		const itemId = newId();
		const threadId = newId();
		const text = `lunch is at noon ${"y".repeat(100)}`;
		rt.store.db.transaction((tx) => {
			rt.session.inbox.insert(
				tx,
				{
					senderDeviceId: from,
					itemId,
					payload: { kind: "message", threadId, text } as never,
					deliveryClass: "durable",
					createdMs: Date.now(),
					policyEffect: "ask",
					policyResultCheck: false,
					needsDialog: true,
				},
				Date.now(),
			);
		});
		await h.call("inbox", { action: "read", item: itemId });
		const dialog = h.elicitations.find(
			(e) => e.mode !== "url" && e.message.startsWith("collab: show"),
		) as { message: string } | undefined;
		const lines = dialog?.message.split("\n") ?? [];
		expect(lines[0]).toBe(
			`collab: show a message from 'alice' (verified), device ${from.slice(0, 8)}.., to the agent?`,
		);
		expect(lines[1]).toBe(
			`Starts with: 'lunch is at noon ${"y".repeat(23)}...' (117 characters)`,
		);
		expect(lines[2]?.startsWith("Full message: ")).toBe(true);
		if (!file) throw new Error("no dialog");
		if (process.platform !== "win32") expect(file.mode).toBe(0o600);
		expect(existsSync(file.path)).toBe(false);
	});

	test("a sender without a local name: the device is named once", async () => {
		h = await startHarness(root.dir, {
			elicit: async () => {
				await new Promise((r) => setTimeout(r, FAST_ACCEPT_MS + 50));
				return {
					action: "accept",
					content: { choice: "hide" },
				} as ElicitResult;
			},
		});
		const rt = await h.rt();
		const pub = devicePublicKeys(generateDeviceKeys());
		const from = deviceIdFromSigningKey(pub.signing);
		rt.session.contacts.pinVerified({
			deviceId: from,
			signingPublicKey: pub.signing,
			encryptionPublicKey: pub.encryption,
		});
		const itemId = newId();
		rt.store.db.transaction((tx) => {
			rt.session.inbox.insert(
				tx,
				{
					senderDeviceId: from,
					itemId,
					payload: { kind: "message", threadId: newId(), text: "hi" } as never,
					deliveryClass: "durable",
					createdMs: Date.now(),
					policyEffect: "ask",
					policyResultCheck: false,
					needsDialog: true,
				},
				Date.now(),
			);
		});
		await h.call("inbox", { action: "read", item: itemId });
		const dialog = h.elicitations.find(
			(e) => e.mode !== "url" && e.message.startsWith("collab: show"),
		) as { message: string } | undefined;
		expect(dialog?.message.split("\n")[0]).toBe(
			`collab: show a message from device ${from.slice(0, 8)}.. (verified), to the agent?`,
		);
	});
});
