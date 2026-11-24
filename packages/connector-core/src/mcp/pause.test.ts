// Pause and resume through the policy tool, and what a paused session's
// hooks report: confirmed in a dialog (prompt injection must not pause
// collab silently), visible in status and once at the next prompt, and the
// resume reports what waited.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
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
import { createHookHandlers } from "../hooks/handlers.ts";
import { claimNewItems } from "../hooks/pending.ts";
import { deviceViewOf } from "../hooks/store.ts";
import type { ConnectorRuntime } from "../runtime/runtime.ts";
import {
	type Harness,
	type HarnessOptions,
	startHarness,
	tempRoot,
} from "../testing/harness.ts";
import { FAST_ACCEPT_MS } from "./elicitation.ts";
import { MAX_REFUSED_PAUSES_PER_HOUR } from "./tools/pause.ts";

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

function person(answer: (params: ElicitRequest["params"]) => ElicitResult) {
	return async (params: ElicitRequest["params"]) => {
		await sleep(FAST_ACCEPT_MS + 50);
		return answer(params);
	};
}

const choose = (choice: () => string) =>
	person(
		() => ({ action: "accept", content: { choice: choice() } }) as ElicitResult,
	);

function addContact(rt: ConnectorRuntime, localName: string): string {
	const pub = devicePublicKeys(generateDeviceKeys());
	const deviceId = deviceIdFromSigningKey(pub.signing);
	rt.session.contacts.pinVerified({
		deviceId,
		signingPublicKey: pub.signing,
		encryptionPublicKey: pub.encryption,
		localName,
	});
	return deviceId;
}

function deliver(rt: ConnectorRuntime, from: string, text: string): string {
	const itemId = newId();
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
				policyEffect: "allow",
				policyResultCheck: false,
				needsDialog: false,
			},
			Date.now(),
		);
	});
	rt.dispatcher.receive(
		{ itemId, threadId, kind: "message", senderDeviceId: from },
		{ effect: "allow", resultCheck: false },
	);
	return itemId;
}

async function prompt(h: Harness, rt: ConnectorRuntime) {
	const handlers = createHookHandlers({
		harnessId: rt.harness.id,
		openView: async () => ({
			...deviceViewOf(rt.store, { harnessId: rt.harness.id }),
			close() {},
		}),
		resumeHint: "say resume",
	});
	return handlers["user-prompt-submit"](
		{
			event: "user-prompt-submit",
			payload: {},
			instanceId: rt.instanceId,
			alreadyContinued: false,
		},
		{
			env: h.env,
			platform: process.platform,
			signal: new AbortController().signal,
			limits: { maxContextChars: 10_000 },
		},
	);
}

describe("pause and resume", () => {
	test("pausing needs the user's confirmation; then nothing is reported, once a notice; resume reports what waited", async () => {
		let choice = "no";
		const h = await harness({ elicit: choose(() => choice) });
		const rt = await h.rt();
		const alice = addContact(rt, "alice");

		const kept = await h.call("policy", { action: "pause" });
		expect(kept.text).toContain("did not confirm");
		expect(h.elicitations).toHaveLength(1);
		expect(h.elicitations[0]?.message).toContain(
			"pause collab for this session?",
		);
		expect(rt.dispatcher.pauseOf(rt.instanceId).session).toBeNull();

		choice = "yes";
		const paused = await h.call("policy", { action: "pause" });
		expect(paused.text).toContain("collab is paused for this session");
		expect(rt.dispatcher.pauseOf(rt.instanceId).session).not.toBeNull();
		const again = await h.call("policy", { action: "pause" });
		expect(again.text).toContain("already paused");
		expect(h.elicitations).toHaveLength(2);

		const status = await h.call("account", { action: "status" });
		expect(status.text).toContain("Paused: yes, this session since");
		const shown = await h.call("policy", { action: "show" });
		expect(shown.text).toContain("Paused: yes");

		// Only this session: nothing assigned, nothing reported; one notice.
		deliver(rt, alice, "SECRET while paused");
		const first = await prompt(h, rt);
		expect(first.context).toContain("collab is paused for this session");
		expect(first.context).toContain("say resume");
		expect(first.userNotice).toContain(
			"collab is paused for this session since",
		);
		expect(first.userNotice).toContain("say resume");
		expect(first.context).not.toContain("SECRET");
		expect((await prompt(h, rt)).context).toBeUndefined();
		expect(
			claimNewItems(
				{ ...deviceViewOf(rt.store, { harnessId: rt.harness.id }), close() {} },
				rt.instanceId,
				{ now: Date.now() },
			),
		).toEqual([]);

		const resumed = await h.call("policy", { action: "resume" });
		expect(resumed.text).toContain("collab is resumed for this session");
		expect(resumed.text).toContain("you have 1 unread message");
		expect(resumed.text).not.toContain("SECRET");
		// Told once: the next prompt does not repeat it.
		expect((await prompt(h, rt)).context).toBeUndefined();
	});

	test("global: paused for the whole device; resuming only the session points at global", async () => {
		const h = await harness({ elicit: choose(() => "yes") });
		const rt = await h.rt();
		const out = await h.call("policy", { action: "pause", global: true });
		expect(out.text).toContain("paused on the whole device");
		expect(rt.dispatcher.devicePausedAt()).not.toBeNull();
		const notice = await prompt(h, rt);
		expect(notice.context).toContain("collab is paused on this device");
		const wrong = await h.call("policy", { action: "resume" });
		expect(wrong.text).toContain("resume with global");
		const back = await h.call("policy", { action: "resume", global: true });
		expect(back.text).toContain("resumed on the whole device");
		expect(rt.dispatcher.devicePausedAt()).toBeNull();
	});

	test("no dialog, no pause: headless sessions refuse and point at the terminal", async () => {
		const h = await harness({ elicitation: false });
		const rt = await h.rt();
		const out = await h.call("policy", { action: "pause" });
		expect(out.text).toContain("needs_interactive");
		expect(out.text).toContain("own terminal");
		expect(rt.dispatcher.pauseOf(rt.instanceId).session).toBeNull();
	});

	test("after repeated unconfirmed proposals no more dialogs are shown", async () => {
		const h = await harness({ elicit: choose(() => "no") });
		await h.rt();
		for (let i = 0; i < MAX_REFUSED_PAUSES_PER_HOUR; i++) {
			await h.call("policy", { action: "pause", global: true });
		}
		const limited = await h.call("policy", { action: "pause", global: true });
		expect(limited.text).toContain("too_many_proposals");
		expect(h.elicitations).toHaveLength(MAX_REFUSED_PAUSES_PER_HOUR);
		// Resuming is never blocked by refused pause proposals.
		const rt = await h.rt();
		rt.dispatcher.setDevicePaused(true);
		await h.call("policy", { action: "resume", global: true });
		expect(h.elicitations).toHaveLength(MAX_REFUSED_PAUSES_PER_HOUR + 1);
	});
});
