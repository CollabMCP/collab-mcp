// collab devices of the run, set up in-process with client-core (no model):
// browser login through the built-in login form, connect codes between the
// devices, report styles. The Claude Code devices are closed again after the
// setup (their sessions then run inside Claude Code); the scripted peer stays
// open for the whole run and plays a contact whose user answers at once.

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
	type ClientSession,
	type ConnectPrompter,
	createKeystore,
	createTaskEngine,
	type InboxItem,
	openClientSession,
	openStore,
	type ReportStyle,
	type Store,
	type TaskEngine,
	type TaskEngineEvent,
	type UserPrompter,
	type UserPromptRequest,
	writeReportStyle,
} from "@collab-mcp/client-core";
import { newId } from "@collab-mcp/protocol";
import { pause, waitUntil } from "./util.ts";

/** Above the connector's 400 ms fast-accept limit: a person reading. */
export const HUMAN_DELAY_MS = 450;

export interface DeviceSpec {
	/** Device and account name: alice, bob, carol. */
	name: string;
	dataDir: string;
}

export interface OpenDevice {
	spec: DeviceSpec;
	store: Store;
	session: ClientSession;
	deviceId: string;
	close(): void;
}

/** device id -> the local name the user gives that contact. */
type Names = Map<string, string>;

function connectPrompter(names: Names): ConnectPrompter {
	return {
		canPrompt: () => true,
		async askConnect(request) {
			await pause(HUMAN_DELAY_MS);
			if (request.kind === "connect_confirm") {
				const localName = names.get(request.peer.deviceId);
				if (!localName) {
					// An unknown device: never accept.
					return { kind: "connect_confirm", choice: "reject" } as never;
				}
				return {
					kind: "connect_confirm",
					choice: "accept",
					localName,
				} as never;
			}
			return { kind: "connect_own_device", choice: "not_own_device" } as never;
		},
	};
}

export async function openDevice(
	spec: DeviceSpec,
	names: Names,
): Promise<OpenDevice> {
	mkdirSync(spec.dataDir, { recursive: true, mode: 0o700 });
	const store = await openStore({ dataDir: spec.dataDir });
	const keystore = createKeystore({ dataDir: store.dataDir, fileOnly: true });
	let session: ClientSession;
	try {
		session = await openClientSession({
			store,
			keystore,
			instanceId: newId(),
			interactive: true,
			deviceName: spec.name,
			connectPrompter: connectPrompter(names),
			backoff: { initialMs: 100, maxMs: 2000 },
		});
	} catch (error) {
		store.close();
		throw error;
	}
	return {
		spec,
		store,
		session,
		deviceId: session.device.deviceId,
		close() {
			session.close();
			store.close();
		},
	};
}

/** Fills in the built-in control plane's login form (CSRF cookie, hidden fields). */
async function browserLogin(
	authorizationUrl: string,
	loginName: string,
	password: string,
): Promise<void> {
	const page = await fetch(authorizationUrl, { redirect: "manual" });
	if (page.status !== 200) throw new Error(`login page: HTTP ${page.status}`);
	const cookie = (page.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
	const html = await page.text();
	const form = new URLSearchParams();
	for (const m of html.matchAll(
		/<input type="hidden" name="([^"]+)" value="([^"]*)">/g,
	)) {
		form.set(m[1] ?? "", decodeHtml(m[2] ?? ""));
	}
	form.set("login", loginName);
	form.set("password", password);
	const action = new URL(authorizationUrl);
	const post = await fetch(`${action.origin}${action.pathname}`, {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded", cookie },
		body: form.toString(),
		redirect: "manual",
	});
	if (post.status !== 303) throw new Error(`login form: HTTP ${post.status}`);
	const location = post.headers.get("location");
	if (!location) throw new Error("login form: no redirect");
	const callback = await fetch(location);
	await callback.body?.cancel().catch(() => {});
	if (callback.status !== 200) {
		throw new Error(`login callback: HTTP ${callback.status}`);
	}
}

function decodeHtml(s: string): string {
	return s
		.replace(/&quot;/g, '"')
		.replace(/&#39;/g, "'")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&amp;/g, "&");
}

export async function loginDevice(
	device: OpenDevice,
	serverUrl: string,
	password: string,
): Promise<void> {
	const handle = await device.session.login({ serverUrl });
	await browserLogin(handle.authorizationUrl, device.spec.name, password);
	await handle.result;
	device.session.connect();
	await device.session.waitConnected();
}

/** Connects two devices with a connect code (owner opens, typer types it). */
export async function pair(
	owner: OpenDevice,
	typer: OpenDevice,
): Promise<void> {
	const window = await owner.session.openConnectWindow();
	const [a, b] = await Promise.all([
		window.done,
		typer.session.connectWithCode(window.code),
	]);
	if (!a.ok) throw new Error(`connect ${owner.spec.name}: ${a.reason}`);
	if (!b.ok) throw new Error(`connect ${typer.spec.name}: ${b.reason}`);
}

export function setReportStyle(device: OpenDevice, style: ReportStyle): void {
	writeReportStyle(device.store.db, style);
}

// ---- scripted peer ----

export interface ScriptedTaskAnswer {
	/** What the scripted user chooses in the approval prompt. */
	approval: "allow_once" | "decline";
	/** Result text sent back (allow_once). */
	output: string;
}

/**
 * A contact played by the harness: sends messages and tasks, and answers
 * task requests it receives as `answer` says (approval after a human delay,
 * then completes with the output at once).
 */
export interface ScriptedPeer {
	device: OpenDevice;
	engine: TaskEngine;
	events: TaskEngineEvent[];
	/** Prompts its scripted user saw. */
	asked: UserPromptRequest[];
	answer: ScriptedTaskAnswer;
	sendMessage(toDeviceId: string, text: string): Promise<string>;
	/** Sends a signal (structured data, no message); returns its item id. */
	sendSignal(
		toDeviceId: string,
		type: string,
		body: unknown,
		threadId?: string,
	): Promise<string>;
	/** Item ids named by every receipt this peer received, in arrival order. */
	receiptsReceived: { from: string; state: string; itemIds: string[] }[];
	/** The receipt state its recipient reported for a sent item (null: none yet). */
	receiptOf(itemId: string): "delivered" | "read" | null | undefined;
	/** Messages and signals received from a device (newest first). */
	conversationFrom(deviceId: string): InboxItem[];
	sendTask(
		toDeviceId: string,
		title: string,
		instructions: string,
	): Promise<string>;
	/** The outcome of a task this peer sent, once it arrived. */
	outcomeOf(
		taskId: string,
	): { status: string; output?: string; reason?: string } | undefined;
	/** Task requests received so far (inbox items). */
	received(): InboxItem[];
	/** Leaves the requests received so far unanswered (a retry starts clean). */
	ignoreExisting(): void;
	close(): void;
}

export function scriptedPeer(device: OpenDevice): ScriptedPeer {
	const asked: UserPromptRequest[] = [];
	const answer: ScriptedTaskAnswer = { approval: "allow_once", output: "" };
	/** The frozen answer of the request being opened. */
	let current: ScriptedTaskAnswer = answer;
	const prompter: UserPrompter = {
		canPrompt: () => true,
		async ask(request) {
			asked.push(request);
			await pause(HUMAN_DELAY_MS);
			if (request.kind === "task_approval") {
				return {
					kind: "task_approval",
					choice: current.approval,
					resultCheck: false,
				} as never;
			}
			// No other prompt is expected: refuse whatever it is.
			if (request.kind === "result_check") {
				return { kind: "result_check", choice: "cancel" } as never;
			}
			if (request.kind === "question_check") {
				return { kind: "question_check", choice: "cancel" } as never;
			}
			return { kind: request.kind, dismissed: true } as never;
		},
	};
	const engine = createTaskEngine({
		session: device.session,
		store: device.store,
		prompter,
		pollIntervalMs: 200,
	});
	const events: TaskEngineEvent[] = [];
	const unsubscribe = engine.subscribe((e) => events.push(e));
	const receiptsReceived: ScriptedPeer["receiptsReceived"] = [];
	const unsubscribeReceipts = device.session.subscribe((e) => {
		if (e.type === "receipt") {
			receiptsReceived.push({
				from: e.outcome.senderDeviceId,
				state: e.outcome.state,
				itemIds: e.outcome.itemIds,
			});
		}
	});
	const handled = new Set<string>();
	/** The answer each request gets, fixed when the request is first seen. */
	const frozen = new Map<string, ScriptedTaskAnswer & { tries: number }>();
	let stopped = false;
	// Answers task requests as they arrive, one at a time.
	const loop = (async () => {
		while (!stopped) {
			let items: InboxItem[] = [];
			try {
				items = device.session.inbox.list({ kind: "task_request" });
			} catch {
				// after close() the store is gone and the loop ends
			}
			for (const item of items) {
				if (stopped || handled.has(item.itemId)) continue;
				let a = frozen.get(item.itemId);
				if (!a) {
					a = { ...answer, tries: 0 };
					frozen.set(item.itemId, a);
				}
				current = a;
				try {
					const opened = await engine.openTask(item.itemId);
					if (opened.status === "running") {
						await opened.handle.complete(a.output);
					}
					handled.add(item.itemId);
				} catch {
					// tried again next round, three times at most; the scenario
					// then sees no outcome at the sender
					if (++a.tries >= 3) handled.add(item.itemId);
				}
			}
			await pause(250);
		}
	})();
	return {
		device,
		engine,
		events,
		asked,
		answer,
		async sendMessage(to, text) {
			const sent = await device.session.sendMessage({
				to,
				text,
				deliveryClass: "durable",
			});
			return sent.itemId;
		},
		receiptsReceived,
		async sendSignal(to, type, body, threadId) {
			const sent = await device.session.sendSignal({
				to,
				data: { type, body: JSON.stringify(body) },
				deliveryClass: "durable",
				...(threadId ? { threadId } : {}),
			});
			return sent.itemId;
		},
		receiptOf(itemId) {
			return device.session.inbox.getSent(itemId)?.receiptState;
		},
		conversationFrom(deviceId) {
			return device.session.inbox
				.list({ senderDeviceId: deviceId, limit: 200 })
				.filter((i) => i.kind === "message" || i.kind === "signal");
		},
		async sendTask(to, title, instructions) {
			const sent = await engine.sendTask({
				to,
				title,
				instructions,
				deliveryClass: "durable",
			});
			return sent.taskId;
		},
		outcomeOf(taskId) {
			const t = engine.getTask(taskId);
			if (!t) return undefined;
			const o = t.untrusted.outcome as
				| { kind?: string; status?: string; output?: string; reason?: string }
				| undefined;
			if (t.status === "declined") {
				return {
					status: "declined",
					...(o?.reason ? { reason: o.reason } : {}),
				};
			}
			if (!o) return undefined;
			return {
				status: o.status ?? t.status,
				...(typeof o.output === "string" ? { output: o.output } : {}),
			};
		},
		received: () => device.session.inbox.list({ kind: "task_request" }),
		ignoreExisting() {
			for (const i of device.session.inbox.list({ kind: "task_request" })) {
				handled.add(i.itemId);
			}
		},
		close() {
			stopped = true;
			unsubscribe();
			unsubscribeReceipts();
			void loop;
			engine.close();
			device.close();
		},
	};
}

/** Waits until the device's session sees the contact as active. */
export async function waitForContact(
	device: OpenDevice,
	peerDeviceId: string,
): Promise<void> {
	await waitUntil(
		() => device.session.contacts.get(peerDeviceId)?.status === "active",
		10_000,
		`${device.spec.name} to list the contact`,
	);
}

export function dataDirOf(workDir: string, name: string): string {
	return join(workDir, name, "collab-data");
}
