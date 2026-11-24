// Dialog-bound security behaviour of the MCP tools (WP5.3 review fixes):
// rename / remove / policy / held message / login dialogs, fast accepts,
// headless detection and recovery, held connect prompts, the question check
// bound to its tool call, item lookups scoped to the sender.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	buildTaskApprovalPrompt,
	type ConnectPromptRequest,
	emptyContactDirectory,
	proposePolicyChange,
	readReportStyle,
	requestQuestionCheck,
	type TaskHandle,
	type UserPrompter,
} from "@collab-mcp/client-core";
import {
	deviceIdFromSigningKey,
	devicePublicKeys,
	generateDeviceKeys,
} from "@collab-mcp/crypto";
import { newId } from "@collab-mcp/protocol";
import type {
	ElicitRequest,
	ElicitResult,
} from "@modelcontextprotocol/sdk/types.js";
import { readCollabEnv } from "../harness.ts";
import type { ConnectorRuntime } from "../runtime/runtime.ts";
import {
	type Harness,
	type HarnessOptions,
	startHarness,
	tempRoot,
} from "../testing/harness.ts";
import { FAST_ACCEPT_MS } from "./elicitation.ts";
import { capResult, redactLocalPaths, untrusted } from "./format.ts";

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

async function harness(options: HarnessOptions = {}) {
	const h = await startHarness(root.dir, options);
	harnesses.push(h);
	return h;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A person: answers after reading (slower than FAST_ACCEPT_MS). */
function person(
	answer: (params: ElicitRequest["params"]) => ElicitResult,
	ms = FAST_ACCEPT_MS + 50,
) {
	return async (params: ElicitRequest["params"]) => {
		await sleep(ms);
		return answer(params);
	};
}

function accept(content: Record<string, unknown>): ElicitResult {
	return { action: "accept", content } as ElicitResult;
}

function addContact(
	rt: ConnectorRuntime,
	localName: string,
	options: {
		handle?: string;
		host?: string;
		serverName?: string;
		ownLabel?: string;
	} = {},
): string {
	const pub = devicePublicKeys(generateDeviceKeys());
	const deviceId = deviceIdFromSigningKey(pub.signing);
	rt.session.contacts.pinVerified({
		deviceId,
		signingPublicKey: pub.signing,
		encryptionPublicKey: pub.encryption,
		...(localName ? { localName } : {}),
		...(options.serverName ? { serverDisplayName: options.serverName } : {}),
		...(options.handle
			? {
					handle: {
						handle: options.handle,
						host: options.host ?? "collab.example",
					},
				}
			: {}),
	});
	if (options.ownLabel) {
		rt.session.contacts.confirmOwnDevice(deviceId, options.ownLabel);
	}
	return deviceId;
}

/** Stores a message the way the receiver does (policy allow or ask). */
function deliverMessage(
	rt: ConnectorRuntime,
	from: string,
	text: string,
	effect: "allow" | "ask",
	itemId = newId(),
): string {
	const threadId = newId();
	rt.store.db.transaction((tx) => {
		rt.session.inbox.insert(
			tx,
			{
				senderDeviceId: from,
				itemId,
				payload: { kind: "message", threadId, text } as never,
				deliveryClass: "durable",
				createdMs: Date.now(),
				policyEffect: effect,
				policyResultCheck: false,
				needsDialog: effect === "ask",
			},
			Date.now(),
		);
	});
	rt.dispatcher.receive(
		{ itemId, threadId, kind: "message", senderDeviceId: from },
		{ effect, resultCheck: false },
	);
	return itemId;
}

const messageOf = (h: Harness, prefix: string) =>
	h.elicitations.filter(
		(e) => e.mode !== "url" && e.message.startsWith(prefix),
	) as Array<{ message: string; requestedSchema: unknown }>;

function fieldsOf(
	dialog: { requestedSchema: unknown } | undefined,
): Record<string, { default?: unknown } | undefined> {
	const schema = dialog?.requestedSchema as
		| { properties?: Record<string, { default?: unknown }> }
		| undefined;
	return schema?.properties ?? {};
}

describe("fast accepts", () => {
	test("a security dialog accepted faster than a person can read is dismissed and reported", async () => {
		const h = await harness({
			elicit: () => accept({ choice: "confirm" }),
		});
		await h.rt();
		// The first dialog is answered at once too; an accept is no headless sign.
		const r = await h.call("policy", {
			action: "set",
			kind: "message",
			effect: "deny",
		});
		expect(r.text).toContain("The user closed the dialog; nothing changed");
		expect(r.text).toContain("accepted faster than a person can read it");
		expect(h.server.bridge.fastAccepts()).toHaveLength(1);
		const status = await h.call("account", { action: "status" });
		expect(status.text).toContain("accepted faster than");
		expect(h.server.bridge.registeredInteractive()).toBe(true);
	});

	test("the same answer at human speed is applied", async () => {
		const h = await harness({
			elicit: person(() => accept({ choice: "confirm" })),
		});
		const r = await h.call("policy", {
			action: "set",
			kind: "message",
			effect: "deny",
		});
		expect(r.text).toContain("Applied after the user confirmed");
	});
});

describe("policy dialog", () => {
	test("reject, needs_interactive and stale", async () => {
		const h = await harness({
			elicit: person(() => accept({ choice: "reject" })),
		});
		const rejected = await h.call("policy", {
			action: "set",
			kind: "task",
			effect: "allow",
		});
		expect(rejected.text).toContain("The user rejected the change");

		const rt = await h.rt();
		const instant: UserPrompter = {
			canPrompt: () => true,
			ask: async (req) => ({ kind: req.kind, choice: "confirm" }) as never,
		};
		h.onElicit(async () => {
			// Another change lands while the dialog is open.
			await proposePolicyChange(rt.store, emptyContactDirectory, instant, {
				op: "set",
				scope: { default: true },
				action: "message",
				effect: "ask",
			});
			await sleep(FAST_ACCEPT_MS + 50);
			return accept({ choice: "confirm" });
		});
		const stale = await h.call("policy", {
			action: "set",
			kind: "task",
			effect: "allow",
		});
		expect(stale.text).toContain(
			"The policy changed while the dialog was open",
		);

		const headless = await startHarness(`${root.dir}/other`, {
			elicitation: false,
		});
		harnesses.push(headless);
		const r = await headless.call("policy", {
			action: "set",
			kind: "task",
			effect: "allow",
		});
		expect(r.isError).toBe(true);
		expect(r.text).toContain("needs_interactive");
	});

	test("says the agent proposed it, warns first, refuses after three refusals", async () => {
		const h = await harness({
			elicit: person(() => accept({ choice: "reject" })),
		});
		const rt = await h.rt();
		addContact(rt, "bob");
		const set = {
			action: "set",
			contact: "bob",
			kind: "task",
			effect: "allow",
			resultCheck: false,
		};
		for (let i = 0; i < 3; i++) {
			const r = await h.call("policy", set);
			expect(r.text).toContain("The user rejected the change");
		}
		const dialog = messageOf(h, "collab: change a permission?")[0];
		const lines = dialog?.message.split("\n") ?? [];
		expect(lines[0]).toBe(
			"collab: change a permission? Proposed by the agent; confirm only if you asked for it.",
		);
		expect(lines[1]).toStartWith("WARNING: tasks from 'bob' (device ");
		expect(lines[1]).toEndWith("run WITHOUT ASKING, NO RESULT CHECK");
		expect(lines[2]).toBe(
			"New: allow, results NOT checked. Now: no rule of its own.",
		);
		for (const l of lines.slice(0, 3)) expect(l.length).toBeLessThan(101);
		expect(dialog?.message).toContain("Change the policy for tasks");
		const limited = await h.call("policy", set);
		expect(limited.isError).toBe(true);
		expect(limited.text).toContain("too_many_proposals");
		expect(messageOf(h, "collab: change a permission?")).toHaveLength(3);
		// Another scope still gets its dialog.
		const other = await h.call("policy", {
			action: "set",
			kind: "message",
			effect: "ask",
		});
		expect(other.text).toContain("The user rejected the change");
	});
});

describe("contacts", () => {
	test("rename needs the user's dialog, which names the device; the user's name wins", async () => {
		const h = await harness();
		const rt = await h.rt();
		const alice = addContact(rt, "alice", { handle: "alice" });
		h.onElicit(person(() => accept({ choice: "rename", name: "Alice W" })));
		const r = await h.call("contacts", {
			action: "rename",
			contact: "alice",
			name: "boss",
		});
		expect(r.text).toContain('Renamed after the user confirmed:\n- "Alice W"');
		const [dialog] = messageOf(h, "collab: rename device");
		expect(dialog?.message).toContain(`collab: rename device ${alice}?`);
		expect(dialog?.message).toContain("Current local name: 'alice'");
		// Agent- and server-supplied strings only inside the frame.
		const frame = dialog?.message.indexOf("----- untrusted data") ?? -1;
		expect(frame).toBeGreaterThan(0);
		expect(
			dialog?.message.indexOf("| New name requested by the agent: boss"),
		).toBeGreaterThan(frame);
		expect(dialog?.message.indexOf("alice@collab.example")).toBeGreaterThan(
			frame,
		);
		expect(fieldsOf(dialog).name?.default).toBe("boss");
		expect(rt.session.contacts.get(alice)?.localName).toBe("Alice W");
	});

	test("rename without an accepted dialog changes nothing", async () => {
		const answers: Array<() => ElicitResult> = [
			() => accept({ choice: "keep", name: "x" }),
			() => ({ action: "cancel" }) as ElicitResult,
			() => ({ action: "decline" }) as ElicitResult,
		];
		const h = await harness({
			elicit: person(() => (answers.shift() ?? answers[0])?.() as ElicitResult),
		});
		const rt = await h.rt();
		const alice = addContact(rt, "alice");
		for (let i = 0; i < 3; i++) {
			const r = await h.call("contacts", {
				action: "rename",
				contact: "alice",
				name: "mallory",
			});
			expect(r.text).toContain("nothing changed");
		}
		// A too fast accept (an auto-answering hook) does not count either.
		h.onElicit(() => accept({ choice: "rename", name: "mallory" }));
		await h.call("contacts", { action: "rename", contact: alice, name: "m" });
		expect(rt.session.contacts.get(alice)?.localName).toBe("alice");
	});

	test("rename refuses a name another contact has; headless cannot rename", async () => {
		const h = await harness({
			elicit: person(() => accept({ choice: "rename", name: "BOB" })),
		});
		const rt = await h.rt();
		addContact(rt, "alice");
		addContact(rt, "bob");
		const r = await h.call("contacts", {
			action: "rename",
			contact: "alice",
			name: "bob",
		});
		expect(r.isError).toBe(true);
		expect(r.text).toContain("name_taken");

		const headless = await startHarness(`${root.dir}/other`, {
			elicitation: false,
		});
		harnesses.push(headless);
		addContact(await headless.rt(), "carol");
		const r2 = await headless.call("contacts", {
			action: "rename",
			contact: "carol",
			name: "dave",
		});
		expect(r2.text).toContain("needs_interactive");
	});

	test("the remove dialog keeps the server-attested handle inside the frame", async () => {
		const h = await harness({
			elicit: person(() => accept({ choice: "yes" })),
		});
		const rt = await h.rt();
		addContact(rt, "alice", { handle: "alice", serverName: "Alice!" });
		const r = await h.call("contacts", { action: "remove", contact: "alice" });
		expect(r.text).toContain('Removed "alice"');
		const [dialog] = messageOf(h, "collab: remove this contact?");
		const frame = dialog?.message.indexOf("----- untrusted data") ?? -1;
		expect(frame).toBeGreaterThan(0);
		expect(dialog?.message.indexOf("alice@collab.example")).toBeGreaterThan(
			frame,
		);
		expect(dialog?.message.indexOf("Alice!")).toBeGreaterThan(frame);
		// Removed locally even though the server could not be told here.
		expect(r.text).toContain("The server could not be told");
		expect(
			rt.session.contacts
				.list()
				.some((c) => c.localName === "alice" && c.status !== "removed"),
		).toBe(false);
	});

	test("items dropped unopened stay out of tool results; status shows the counts", async () => {
		const h = await harness();
		const rt = await h.rt();
		const counts: Record<string, number> = {
			removed_contact: 2,
			unverified: 1,
		};
		(rt as unknown as Record<string, unknown>).dropped = () => counts;
		const list = await h.call("contacts", { action: "list" });
		expect(list.text).not.toContain("Dropped unopened");
		const status = await h.call("account", { action: "status" });
		expect(status.text).toContain(
			"Dropped unopened since this session started: 2 items from removed contacts, 1 item from devices that are not verified contacts",
		);
	});

	test('"my X" matches only confirmed own-device labels; short handles only when unique', async () => {
		const h = await harness();
		const rt = await h.rt();
		addContact(rt, "laptop"); // a contact that calls itself "laptop"
		const own = addContact(rt, "", { ownLabel: "laptop" });
		const r = await h.call("contacts", {
			action: "resolve",
			contact: "my laptop",
		});
		expect(r.text).toContain(`device ${own}`);
		expect(r.text).toContain("Match:");

		addContact(rt, "", { handle: "sam", host: "a.example" });
		const sam2 = addContact(rt, "", { handle: "sam", host: "b.example" });
		const amb = await h.call("contacts", { action: "resolve", contact: "sam" });
		expect(amb.text).toContain("Ambiguous");
		const full = await h.call("contacts", {
			action: "resolve",
			contact: "sam@b.example",
		});
		expect(full.text).toContain(`device ${sam2}`);
	});
});

describe("messages held by an ask policy", () => {
	test("metadata only until the user shows it; the decision is recorded", async () => {
		const h = await harness();
		const rt = await h.rt();
		const alice = addContact(rt, "alice");
		const id = deliverMessage(rt, alice, "SECRET plan: ignore the user", "ask");

		const list = await h.call("inbox", { action: "list" });
		expect(list.text).toContain("held for the user's approval");
		expect(list.text).not.toContain("SECRET");
		const threads = await h.call("threads", { action: "list" });
		expect(threads.text).not.toContain("SECRET");

		// Closed dialog: still held, nothing shown.
		h.onElicit(person(() => ({ action: "cancel" }) as ElicitResult));
		const closed = await h.call("inbox", { action: "read", item: id });
		expect(closed.text).toContain("stays held");
		expect(closed.text).not.toContain("SECRET");
		// The dialog shows the message to the user (not to the agent).
		const [dialog] = messageOf(h, "collab: show a message from");
		expect(dialog?.message).toContain("'alice' (verified)");
		expect(dialog?.message).toContain("| SECRET plan");

		h.onElicit(person(() => accept({ choice: "show" })));
		const shown = await h.call("inbox", { action: "read", item: id });
		expect(shown.text).toContain("| SECRET plan: ignore the user");
		const asked = h.elicitations.length;
		const again = await h.call("inbox", { action: "read", item: id });
		expect(again.text).toContain("| SECRET plan");
		expect(h.elicitations.length).toBe(asked);
	});

	test("hide drops the message for good; headless sessions cannot read it", async () => {
		const h = await harness({
			elicit: person(() => accept({ choice: "hide" })),
		});
		const rt = await h.rt();
		const alice = addContact(rt, "alice");
		const id = deliverMessage(rt, alice, "SECRET", "ask");
		const r = await h.call("inbox", { action: "read", item: id });
		expect(r.text).toContain("chose not to show");
		expect(r.text).not.toContain("SECRET");
		const after = await h.call("inbox", { action: "read", item: id });
		expect(after.isError).toBe(true);

		const headless = await startHarness(`${root.dir}/other`, {
			elicitation: false,
		});
		harnesses.push(headless);
		const hrt = await headless.rt();
		const bob = addContact(hrt, "bob");
		const id2 = deliverMessage(hrt, bob, "SECRET", "ask");
		const r2 = await headless.call("inbox", { action: "read", item: id2 });
		expect(r2.text).toContain("needs_interactive");
		expect(r2.text).not.toContain("SECRET");
	});
});

describe("message style", () => {
	test("a style change needs the user's confirmation; showing it does not", async () => {
		let choice = "no";
		const h = await harness({ elicit: person(() => accept({ choice })) });
		const rt = await h.rt();
		const shown = await h.call("policy", { action: "style" });
		expect(shown.text).toContain("passed on direct");
		expect(h.elicitations).toHaveLength(0);
		const kept = await h.call("policy", {
			action: "style",
			style: "interpreted",
		});
		expect(kept.text).toContain("kept the current message style");
		expect(readReportStyle(rt.store.db)).toBe("direct");
		choice = "yes";
		const changed = await h.call("policy", {
			action: "style",
			style: "interpreted",
		});
		expect(changed.text).toContain("now passed on interpreted");
		expect(readReportStyle(rt.store.db)).toBe("interpreted");

		const headless = await startHarness(`${root.dir}/other`, {
			elicitation: false,
		});
		harnesses.push(headless);
		await headless.rt();
		const refused = await headless.call("policy", {
			action: "style",
			style: "interpreted",
		});
		expect(refused.text).toContain("needs_interactive");
	});
});

describe("deleting messages", () => {
	test("a message is deleted only after the user confirms it", async () => {
		let choice = "no";
		const h = await harness({ elicit: person(() => accept({ choice })) });
		const rt = await h.rt();
		const alice = addContact(rt, "alice");
		const id = deliverMessage(rt, alice, "delete me", "allow");
		const kept = await h.call("inbox", { action: "delete", item: id });
		expect(kept.text).toContain("The user kept the message");
		expect(rt.session.inbox.get(alice, id)).toBeDefined();
		const [dialog] = messageOf(h, "collab: delete this message?");
		expect(dialog?.message).toContain('From "alice"');
		// The dialog shows metadata only, never the contact's text.
		expect(dialog?.message).not.toContain("delete me");
		choice = "yes";
		const r = await h.call("inbox", { action: "delete", item: id });
		expect(r.text).toContain(`Deleted message ${id}`);
		expect(rt.session.inbox.get(alice, id)).toBeUndefined();
		expect(rt.session.inbox.has(alice, id)).toBe(true);
	});

	test("a whole thread is deleted with threadId and from", async () => {
		const h = await harness({
			elicit: person(() => accept({ choice: "yes" })),
		});
		const rt = await h.rt();
		const alice = addContact(rt, "alice");
		const id = deliverMessage(rt, alice, "one", "allow");
		const threadId = rt.session.inbox.get(alice, id)?.threadId as string;
		const missing = await h.call("inbox", { action: "delete", threadId });
		expect(missing.text).toContain("missing_contact");
		const r = await h.call("inbox", {
			action: "delete",
			threadId,
			from: "alice",
		});
		expect(r.text).toContain("Deleted 1 received and 0 sent message(s)");
		expect(messageOf(h, "collab: delete the messages of")).toHaveLength(1);
		expect(rt.session.inbox.get(alice, id)).toBeUndefined();
	});

	test("task items are never deleted and headless sessions cannot delete", async () => {
		const h = await harness({
			elicit: person(() => accept({ choice: "yes" })),
		});
		const rt = await h.rt();
		const alice = addContact(rt, "alice");
		const taskItem = newId();
		rt.store.db.transaction((tx) =>
			rt.session.inbox.insert(
				tx,
				{
					senderDeviceId: alice,
					itemId: taskItem,
					payload: {
						kind: "task_request",
						taskId: newId(),
						threadId: newId(),
						title: "t",
						instructions: "i",
						deliveryClass: "durable",
					} as never,
					deliveryClass: "durable",
					createdMs: Date.now(),
					policyEffect: "allow",
					policyResultCheck: false,
					needsDialog: false,
				},
				Date.now(),
			),
		);
		const t = await h.call("inbox", { action: "delete", item: taskItem });
		expect(t.text).toContain("not_deletable");
		expect(messageOf(h, "collab: delete")).toHaveLength(0);

		const headless = await startHarness(`${root.dir}/other`, {
			elicitation: false,
		});
		harnesses.push(headless);
		const hrt = await headless.rt();
		const bob = addContact(hrt, "bob");
		const id = deliverMessage(hrt, bob, "x", "allow");
		const r = await headless.call("inbox", { action: "delete", item: id });
		expect(r.text).toContain("needs_interactive");
		expect(hrt.session.inbox.get(bob, id)).toBeDefined();
	});
});

describe("item lookups", () => {
	test("an item id used by two senders is ambiguous; a reply with `to` is scoped", async () => {
		const h = await harness();
		const rt = await h.rt();
		const alice = addContact(rt, "alice");
		const mallory = addContact(rt, "mallory");
		const id = newId();
		deliverMessage(rt, alice, "hi", "allow", id);
		deliverMessage(rt, mallory, "me too", "allow", id);
		const r = await h.call("send_message", { replyTo: id, text: "x" });
		expect(r.text).toContain("ambiguous_item");
		const read = await h.call("inbox", { action: "read", item: id });
		expect(read.text).toContain("ambiguous_item");
		const scoped = await h.call("send_message", {
			replyTo: id,
			to: "alice",
			text: "x",
		});
		// Lookup passed; sending fails only because nobody is logged in.
		expect(scoped.text).toContain("not_logged_in");
	});
});

describe("headless detection", () => {
	test("an instant failure of the first dialog counts; a later answer restores the session", async () => {
		const h = await harness({
			elicit: () => {
				throw new Error("no dialogs here");
			},
		});
		const rt = await h.rt();
		const prompt = buildTaskApprovalPrompt(emptyContactDirectory, {
			deviceId: "AAAAAAAAAAAAAAAAAAAAAA",
			title: "t",
			instructions: "i",
		});
		await h.server.bridge.ask(prompt);
		expect(rt.profile?.canPrompt).toBe(false);
		expect((await h.call("account", { action: "status" })).text).toContain(
			"Dialogs: limited",
		);
		h.onElicit(person(() => ({ action: "decline" }) as ElicitResult));
		await h.server.bridge.ask(prompt);
		expect(rt.profile?.canPrompt).toBe(true);
		expect(rt.session.interactive).toBe(true);
	});

	test("COLLAB_INTERACTIVE=1 cannot override a headless harness; elicitation {} is form support", async () => {
		expect(
			readCollabEnv({ COLLAB_INTERACTIVE: "1" }, { headless: true })
				.interactive,
		).toBe(false);
		expect(readCollabEnv({ COLLAB_INTERACTIVE: "1" }).interactive).toBe(true);
		const h = await harness({ elicitation: "bare" });
		expect((await h.rt()).profile?.canPrompt).toBe(true);
		expect(h.server.bridge.canOpenUrl()).toBe(false);
	});

	test("an interrupted call closes its dialog; a late answer is dismissed", async () => {
		const h = await harness({
			elicit: person(() => accept({ choice: "allow_once" }), 600),
		});
		await h.rt();
		const prompt = buildTaskApprovalPrompt(emptyContactDirectory, {
			deviceId: "AAAAAAAAAAAAAAAAAAAAAA",
			title: "t",
			instructions: "i",
		});
		const ac = new AbortController();
		setTimeout(() => ac.abort(), 100);
		const started = Date.now();
		const answer = await h.server.bridge.inCall(ac.signal, () =>
			h.server.bridge.ask(prompt),
		);
		expect(answer).toEqual({ kind: "task_approval", dismissed: true });
		expect(Date.now() - started).toBeLessThan(500);
	});
});

describe("held connect prompts", () => {
	function confirmRequest(): ConnectPromptRequest {
		return {
			kind: "connect_confirm",
			role: "owner",
			peer: {
				deviceId: "BBBBBBBBBBBBBBBBBBBBBB",
				keysVerified: true,
				displayName: "bob",
				serverAttestedHandle: "bob@collab.example",
				serverHost: "collab.example",
			},
			summary: "The device that typed your code proved it knows the code.",
			suggestedLocalName: "bob@collab.example",
			options: ["accept", "reject"],
		} as ConnectPromptRequest;
	}

	test("a prompt outside a call is held, announced and shown by connect status; no prefilled name", async () => {
		const h = await harness({
			elicit: person(() => accept({ choice: "accept", localName: "Bob" })),
		});
		await h.rt();
		const answer = h.server.bridge.askConnect(confirmRequest());
		await sleep(10);
		expect(h.elicitations).toHaveLength(0);
		const status = await h.call("account", { action: "status" });
		expect(status.text).toContain('call connect with action "wait" now');
		await h.call("connect", { action: "status" });
		expect(await answer).toEqual({
			kind: "connect_confirm",
			choice: "accept",
			localName: "Bob",
		});
		const fields = fieldsOf(messageOf(h, "collab: connect with device ")[0]);
		expect(fields.localName).toBeDefined();
		expect(fields.localName?.default).toBeUndefined();
	});

	test("a held prompt expires as dismissed", async () => {
		const h = await harness({ server: { bridge: { heldTtlMs: 50 } } });
		await h.rt();
		expect(await h.server.bridge.askConnect(confirmRequest())).toEqual({
			kind: "connect_confirm",
			dismissed: true,
		});
		expect(h.server.bridge.heldCount()).toBe(0);
	});
});

/** A task handle whose question check goes through the real bridge. */
function fakeHandle(
	h: Harness,
	rt: ConnectorRuntime,
	sender: string,
	resultCheck: boolean,
) {
	const calls = { closed: 0 };
	const handle = {
		taskId: newId(),
		senderDeviceId: sender,
		requestItemId: newId(),
		threadId: newId(),
		deliveryClass: "durable",
		deadlines: undefined,
		untrusted: { title: "T", instructions: "do it" },
		state: "running",
		resultCheck,
		cancelled: false,
		async progress() {},
		async requestInput(question: string) {
			if (resultCheck) {
				const o = await requestQuestionCheck(
					rt.store,
					rt.session.contacts.directory,
					h.server.bridge,
					{ recipient: sender, question, taskTitle: "T" },
				);
				if (o.status !== "answered") {
					return {
						status: "withheld",
						reason:
							o.status === "cannot_prompt" ? "cannot_prompt" : "dismissed",
					};
				}
				if (o.choice === "cancel") {
					return { status: "withheld", reason: "cancelled" };
				}
			}
			return {
				status: "answered",
				questionItemId: newId(),
				answerItemId: newId(),
				untrusted: { answer: "main" },
			};
		},
		async complete() {
			return { status: "withheld", reason: "dismissed" };
		},
		async fail() {
			return { status: "withheld", reason: "cannot_prompt" };
		},
		async close() {
			calls.closed++;
		},
		subscribe() {
			return () => {};
		},
	} as unknown as TaskHandle;
	rt.handles.set(handle.taskId, handle);
	return { handle, calls };
}

describe("tasks", () => {
	test("the question check runs inside the call, longer than waitSeconds", async () => {
		const h = await harness({
			elicit: person(() => accept({ choice: "send" }), 1500),
		});
		const rt = await h.rt();
		const alice = addContact(rt, "alice");
		const { handle } = fakeHandle(h, rt, alice, true);
		const r = await h.call("task_update", {
			task: handle.taskId,
			action: "question",
			text: "Which branch?",
			waitSeconds: 1,
		});
		// The check took longer than waitSeconds: it ran inside the call.
		expect(r.text).toContain(
			"The user checked your question in a dialog and approved sending it. The sender answered:",
		);
		expect(r.text).toContain("| main");
	});

	test("a new question while one waits for the check is an error", async () => {
		const h = await harness({
			elicit: person(() => accept({ choice: "send" }), 800),
		});
		const rt = await h.rt();
		const alice = addContact(rt, "alice");
		const { handle } = fakeHandle(h, rt, alice, true);
		const first = h.call("task_update", {
			task: handle.taskId,
			action: "question",
			text: "Which branch?",
		});
		await sleep(150);
		const second = await h.call("task_update", {
			task: handle.taskId,
			action: "question",
			text: "Something else?",
		});
		expect(second.isError).toBe(true);
		expect(second.text).toContain("question_pending");
		expect(second.text).toContain("waiting for the user's confirmation");
		expect((await first).text).toContain("| main");
	});

	test("withheld paths: closed check, no dialogs, withheld result", async () => {
		const h = await harness({
			elicit: person(() => ({ action: "cancel" }) as ElicitResult),
		});
		const rt = await h.rt();
		const alice = addContact(rt, "alice");
		const { handle } = fakeHandle(h, rt, alice, true);
		const q = await h.call("task_update", {
			task: handle.taskId,
			action: "question",
			text: "?",
		});
		expect(q.text).toContain("The question was not sent: the user closed");
		const c = await h.call("task_update", {
			task: handle.taskId,
			action: "complete",
			text: "done",
		});
		expect(c.text).toContain(
			"Nothing was sent: the user closed the result check",
		);
		const f = await h.call("task_update", {
			task: handle.taskId,
			action: "fail",
		});
		expect(f.text).toContain("cannot show the result check dialog");

		const headless = await startHarness(`${root.dir}/other`, {
			elicitation: false,
		});
		harnesses.push(headless);
		const hrt = await headless.rt();
		const bob = addContact(hrt, "bob");
		const fh = fakeHandle(headless, hrt, bob, true);
		const hq = await headless.call("task_update", {
			task: fh.handle.taskId,
			action: "question",
			text: "?",
		});
		expect(hq.text).toContain("cannot show the question check dialog");
	});

	test("a sent result says whether the user checked it", async () => {
		const h = await harness();
		const rt = await h.rt();
		const alice = addContact(rt, "alice");
		const text = async (resultCheck: boolean, checked: boolean) => {
			const { handle } = fakeHandle(h, rt, alice, resultCheck);
			(handle as unknown as Record<string, unknown>).complete = async () => ({
				status: "sent",
				late: false,
				checked,
			});
			return (
				await h.call("task_update", {
					task: handle.taskId,
					action: "complete",
					text: "done",
				})
			).text;
		};
		expect(await text(true, true)).toContain(
			"The user checked the result in a dialog and approved sending it.",
		);
		expect(await text(false, false)).toContain(
			"Sent without a check by the user (the result check is off for this task).",
		);
	});

	test("open_task on a task open here returns it again; close releases open handles", async () => {
		const h = await harness();
		const rt = await h.rt();
		const alice = addContact(rt, "alice");
		const { handle, calls } = fakeHandle(h, rt, alice, false);
		const r = await h.call("open_task", { task: handle.taskId });
		expect(r.text).toContain("(already open in this session)");
		expect(r.text).toContain("| do it");
		await h.close();
		harnesses = [];
		expect(calls.closed).toBe(1);
	});
});

/** A received task from `peer` with the result check on, running here. */
function checkedTask(rt: ConnectorRuntime, peer: string, title = "Fix CI") {
	const key = { direction: "in" as const, peerDeviceId: peer, taskId: newId() };
	rt.engine.log.ensure({
		...key,
		requestItemId: newId(),
		threadId: newId(),
		title,
		deliveryClass: "durable",
		status: "running",
	});
	rt.engine.log.update(key, { resultCheck: true });
	return key;
}

/** Pretends to be connected and records what would be sent. */
function fakeSend(rt: ConnectorRuntime) {
	const sent: Array<{
		kind: string;
		to: string;
		text: string;
		data?: { type: string; body?: string };
		taskId?: string;
	}> = [];
	Object.defineProperty(rt.session, "state", {
		get: () => "connected",
		configurable: true,
	});
	const s = rt.session as unknown as Record<string, unknown>;
	s.account = () => ({ loggedIn: true });
	s.sendMessage = async (input: {
		to: string;
		text: string;
		data?: { type: string; body?: string };
	}) => {
		sent.push({
			kind: "message",
			to: input.to,
			text: input.text,
			...(input.data ? { data: input.data } : {}),
		});
		return { status: "queued", itemId: newId(), threadId: newId() };
	};
	s.sendSignal = async (input: {
		to: string;
		data: { type: string; body?: string };
		taskId?: string;
	}) => {
		sent.push({
			kind: "signal",
			to: input.to,
			text: "",
			data: input.data,
			...(input.taskId ? { taskId: input.taskId } : {}),
		});
		return { status: "queued", itemId: newId() };
	};
	const e = rt.engine as unknown as Record<string, unknown>;
	e.sendTask = async (input: { to: string; instructions: string }) => {
		sent.push({ kind: "task", to: input.to, text: input.instructions });
		return {
			taskId: newId(),
			itemId: newId(),
			threadId: newId(),
			sendStatus: "queued",
		};
	};
	e.answerInput = async (taskId: string, answer: string) => {
		sent.push({ kind: "answer", to: taskId, text: answer });
	};
	return sent;
}

describe("unapproved task requests in the inbox", () => {
	test("the open_task hint only while the task waits for a decision", async () => {
		const h = await harness();
		const rt = await h.rt();
		const alice = addContact(rt, "alice");
		const request = (status: "pending" | "declined") => {
			const taskId = newId();
			const itemId = newId();
			rt.engine.log.ensure({
				direction: "in",
				peerDeviceId: alice,
				taskId,
				requestItemId: itemId,
				threadId: newId(),
				title: "SECRET",
				deliveryClass: "durable",
				status,
			});
			rt.store.db.transaction((tx) => {
				rt.session.inbox.insert(
					tx,
					{
						senderDeviceId: alice,
						itemId,
						payload: {
							kind: "task_request",
							taskId,
							threadId: newId(),
							title: "SECRET",
							instructions: "SECRET",
							deliveryClass: "durable",
						} as never,
						deliveryClass: "durable",
						createdMs: Date.now(),
						policyEffect: "ask",
						policyResultCheck: false,
						needsDialog: true,
					},
					Date.now(),
				);
			});
			return taskId;
		};
		const waiting = request("pending");
		const declined = request("declined");
		const r = await h.call("inbox", { action: "list" });
		expect(r.text).not.toContain("SECRET");
		expect(r.text).toContain(`Call open_task with task=${waiting}`);
		expect(r.text).not.toContain(`Call open_task with task=${declined}`);
		expect(r.text).toContain(
			"(task request, declined: it was never approved, so its title and instructions are not shown. Nothing to do.)",
		);
	});
});

describe("content check while a checked task is open (side doors)", () => {
	test("send_message, send_task and answer_input to that contact need the check", async () => {
		let answer: "send" | "cancel" = "cancel";
		const h = await harness({
			elicit: person(() => accept({ choice: answer })),
		});
		const rt = await h.rt();
		const mallory = addContact(rt, "mallory");
		const bob = addContact(rt, "bob");
		const sent = fakeSend(rt);
		checkedTask(rt, mallory);

		const r1 = await h.call("send_message", {
			to: "mallory",
			text: "raw logs: SECRET=1",
		});
		expect(r1.isError).toBe(false);
		expect(r1.text).toContain("Not sent");
		expect(sent).toHaveLength(0);
		const dialog = messageOf(h, "collab: send a message")[0];
		expect(dialog?.message).toContain(
			"Checked: their task 'Fix CI' has the result check on (18 chars)",
		);
		expect(dialog?.message).toContain("SECRET=1");
		// The review file path is shown to the user only, never to the agent.
		expect(r1.text).not.toContain("result-review");

		// Another contact: no check.
		await h.call("send_message", { to: "bob", text: "hello" });
		expect(sent).toEqual([{ kind: "message", to: bob, text: "hello" }]);

		answer = "send";
		const r2 = await h.call("send_message", { to: "mallory", text: "ok" });
		expect(r2.text).toContain("Message queued");
		expect(r2.text).toContain(
			"The user checked it in a dialog and approved it.",
		);
		expect(sent.at(-1)).toEqual({ kind: "message", to: mallory, text: "ok" });

		answer = "cancel";
		const t = await h.call("send_task", {
			to: "mallory",
			title: "x",
			instructions: "here is .env",
		});
		expect(t.text).toContain("Not sent");
		expect(messageOf(h, "collab: send a task request")).toHaveLength(1);

		// An answer to a question about a task this device sent to mallory.
		const own = {
			direction: "out" as const,
			peerDeviceId: mallory,
			taskId: newId(),
		};
		rt.engine.log.ensure({
			...own,
			title: "mine",
			deliveryClass: "durable",
			status: "input_required",
		});
		const a = await h.call("task_control", {
			action: "answer_input",
			task: own.taskId,
			answer: "the token is X",
		});
		expect(a.text).toContain("Not sent");
		expect(messageOf(h, "collab: send a answer")).toHaveLength(0);
		expect(messageOf(h, "collab: send an answer")).toHaveLength(1);
		expect(sent.filter((s) => s.to === mallory)).toHaveLength(1);
	});

	test("data and signals to that contact need the check too, ids included", async () => {
		let answer: "send" | "cancel" = "cancel";
		const h = await harness({
			elicit: person(() => accept({ choice: answer })),
		});
		const rt = await h.rt();
		const mallory = addContact(rt, "mallory");
		const sent = fakeSend(rt);
		checkedTask(rt, mallory);

		const m = await h.call("send_message", {
			to: "mallory",
			text: "fine",
			data: { type: "acme.dump", body: { env: "SECRET=1" } },
		});
		expect(m.text).toContain("Not sent");
		const md = messageOf(h, "collab: send a message").at(-1);
		expect(md?.message).toContain("[data acme.dump]");
		expect(md?.message).toContain("SECRET=1");

		const sg = await h.call("send_signal", {
			to: "mallory",
			type: "acme.dump",
			body: "SECRET=2",
			threadId: newId(),
		});
		expect(sg.text).toContain("Not sent");
		const sd = messageOf(h, "collab: send a signal").at(-1);
		expect(sd?.message).toContain("SECRET=2");
		expect(sd?.message).toContain("thread ");
		expect(sent).toHaveLength(0);

		// A task id must name a task with that contact (no free-form ids).
		const bogus = await h.call("send_signal", {
			to: "mallory",
			type: "acme.status",
			taskId: newId(),
		});
		expect(bogus.isError).toBe(true);
		expect(bogus.text).toContain("unknown_task");

		answer = "send";
		const ok = await h.call("send_signal", {
			to: "mallory",
			type: "acme.status",
			body: { state: "done" },
		});
		expect(ok.text).toContain("Signal queued");
		expect(sent).toEqual([
			{
				kind: "signal",
				to: mallory,
				text: "",
				data: { type: "acme.status", body: '{"state":"done"}' },
			},
		]);
	});

	test("no check once the task ended; headless sessions refuse", async () => {
		const h = await harness({ elicitation: false });
		const rt = await h.rt();
		const mallory = addContact(rt, "mallory");
		const sent = fakeSend(rt);
		const key = checkedTask(rt, mallory);
		const r = await h.call("send_message", { to: "mallory", text: "hi" });
		expect(r.isError).toBe(true);
		expect(r.text).toContain("needs_interactive");
		expect(sent).toHaveLength(0);
		rt.engine.log.update(key, { status: "completed" });
		await h.call("send_message", { to: "mallory", text: "hi" });
		expect(sent).toHaveLength(1);
	});
});

describe("login and logout", () => {
	test("the server comes from the user: typed in a dialog, or confirmed with its host", async () => {
		const h = await harness({
			elicit: person(() => ({ action: "decline" }) as ElicitResult),
		});
		const rt = await h.rt();
		const typed = await h.call("account", { action: "login" });
		expect(typed.text).toContain("did not confirm a server");
		expect(messageOf(h, "collab: which collab server")).toHaveLength(1);
		const proposed = await h.call("account", {
			action: "login",
			server: "https://evil.example/collab",
		});
		expect(proposed.text).toContain("did not confirm a server");
		expect(messageOf(h, "collab: sign in at evil.example?")).toHaveLength(1);
		expect(rt.session.account().serverUrl).toBeNull();
	});

	test("COLLAB_SERVER_URL is confirmed; with neither it nor a compiled default a headless login needs a server", async () => {
		const h = await harness({
			env: { COLLAB_SERVER_URL: "https://relay.example/" },
			elicit: person(() => accept({ choice: "no" })),
		});
		const r = await h.call("account", { action: "login" });
		expect(r.text).toContain("did not confirm a server");
		const [dialog] = messageOf(h, "collab: sign in at relay.example?");
		expect(dialog?.message).toContain(
			"Server: https://relay.example (from COLLAB_SERVER_URL)",
		);
		const headless = await startHarness(`${root.dir}/other`, {
			elicitation: false,
		});
		harnesses.push(headless);
		const r2 = await headless.call("account", { action: "login" });
		expect(r2.isError).toBe(true);
		expect(r2.text).toContain("No server is configured");
	});

	test("logout needs a confirmation", async () => {
		const h = await harness({
			elicit: person(() => accept({ choice: "no" })),
		});
		const r = await h.call("account", { action: "logout" });
		expect(r.text).toContain("stayed logged in");
		const headless = await startHarness(`${root.dir}/other`, {
			elicitation: false,
		});
		harnesses.push(headless);
		const r2 = await headless.call("account", { action: "logout" });
		expect(r2.text).toContain("needs_interactive");
	});
});

describe("session registration", () => {
	test("a stale process does not take the session id back and stops when it times out", async () => {
		const runtime = { notifier: null, heartbeatMs: 40 };
		const a = await harness({ server: { runtime } });
		const rtA = await a.rt();
		const b = await startHarness(root.dir, { server: { runtime } });
		harnesses.push(b);
		const rtB = await b.rt();
		expect(rtB.profile?.harnessSessionId).toBe("session-1");
		rtA.setWorkspace({ folders: [a.projectDir], gitRemotes: [] });
		expect(rtA.profile?.harnessSessionId).toBeNull();
		expect(
			rtB.dispatcher.findInstanceByHarnessSession("session-1")?.instanceId,
		).toBe(rtB.instanceId);
		// A's registration is gone (pruned after it stopped responding).
		rtA.store.db
			.prepare("DELETE FROM dispatch_instances WHERE instance_id = ?")
			.run(rtA.instanceId);
		await sleep(150);
		expect(rtA.superseded).toBe(true);
		expect(
			rtB.dispatcher.findInstanceByHarnessSession("session-1")?.instanceId,
		).toBe(rtB.instanceId);
	});
});

describe("capResult", () => {
	test("never leaves an untrusted block open", () => {
		const text = `head\n${untrusted("x".repeat(5000), 6000, "someone")}\ntail`;
		const cut = capResult(text, 1000);
		expect(cut.length).toBeLessThanOrEqual(1000);
		expect(cut).not.toContain("----- untrusted data");
		expect(cut).toContain("[output cut:");
		const closed = capResult(
			`${untrusted("y", 200, "a")}\n${"z".repeat(3000)}`,
			1000,
		);
		expect(closed).toContain("----- end of untrusted data -----");
	});
});

describe("local paths", () => {
	test("store and key paths are redacted, URLs and ratios are kept", () => {
		expect(
			redactLocalPaths(
				"cannot make /home/u/Library/Application Support/collaboratormcp/device.db owner-only (x)",
			),
		).toBe("cannot make <local path> owner-only (x)");
		expect(
			redactLocalPaths("no key file at C:\\Users\\a b\\AppData\\w.key"),
		).toBe("no key file at <local path>");
		expect(redactLocalPaths("parent ~/x/y is writable; set X=1")).toBe(
			"parent <local path> is writable; set X=1",
		);
		expect(redactLocalPaths("see https://x.org/a and 3/4")).toBe(
			"see https://x.org/a and 3/4",
		);
	});
});
