// Unit tests of the connect flow against an in-memory relay that can lie,
// delay, drop and inject frames. The real server is exercised by the server
// repository's integration tests.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	connectSecretToPassword,
	cpaceInitiator,
	deviceIdFromSigningKey,
	devicePublicKeys,
	generateDeviceKeys,
} from "@collabmcp/crypto";
import {
	type ConnectFailureReason,
	connectCi,
	connectSid,
	encodeConnectAd,
	newId,
	parseConnectCode,
	type RawFrame,
} from "@collabmcp/protocol";
import { type ContactBook, createContactBook } from "../contacts/contacts.ts";
import { openStore, type Store } from "../store/store.ts";
import {
	type ConnectorOptions,
	type ConnectTransport,
	type ConnectTransportEvent,
	cleanConnectName,
	connectCodeName,
	createConnector,
} from "./flow.ts";
import {
	CONNECT_FAILURE_MESSAGES,
	CONNECT_FAILURES,
	type ConnectPrompter,
	type ConnectPromptRequest,
	type ConnectPromptResponse,
	type ConnectResult,
} from "./types.ts";
import { memoryUsedWindowIds, storeUsedWindowIds } from "./used-windows.ts";

let root: string;
const stores: Store[] = [];
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "collab-connect-"));
});
afterEach(() => {
	for (const s of stores.splice(0)) s.close();
	rmSync(root, { recursive: true, force: true });
});

type Side = "owner" | "typer";
type Frame = Record<string, unknown>;

interface RelayOptions {
	/** Rewrites cw_done.peerDeviceId for a side. */
	donePeer?: (side: Side, real: string) => string;
	/** Send cw_done to the typer right after cw_start, before anybody accepted. */
	earlyDone?: Side;
	sameAccountHint?: boolean;
	/** Server-attested handles of each side's account. */
	handles?: Partial<Record<Side, string>>;
	/** Called for every frame a side sends; false drops it (not processed). */
	onSend?: (side: Side, frame: Frame) => boolean | undefined;
	/** Rewrites a frame before it is delivered; undefined drops it. */
	rewrite?: (to: Side, frame: Frame) => Frame | undefined;
	/** Answer every cw_open with `conflict`. */
	conflict?: boolean;
	/** Fixed window id (to replay one). */
	windowId?: string;
}

/** A small model of the server for one window; honest by default. */
function relay(opts: RelayOptions = {}) {
	const listeners: Record<Side, Set<(e: ConnectTransportEvent) => void>> = {
		owner: new Set(),
		typer: new Set(),
	};
	const ids: Partial<Record<Side, string>> = {};
	const online: Record<Side, boolean> = { owner: true, typer: true };
	const sent: Record<Side, Frame[]> = { owner: [], typer: [] };
	let state: "none" | "open" | "joined" | "closed" = "none";
	let windowId = "";
	let routingCode = "";
	let accepts = 0;
	const emit = (side: Side, e: ConnectTransportEvent) => {
		for (const l of [...listeners[side]]) l(e);
	};
	const deliver = (side: Side, frame: Frame) =>
		queueMicrotask(() => {
			if (!online[side]) return;
			const f = opts.rewrite ? opts.rewrite(side, frame) : frame;
			if (f === undefined) return;
			emit(side, { type: "frame", frame: f as RawFrame });
		});
	const error = (side: Side, code: string, ref: string) =>
		queueMicrotask(() => {
			if (!online[side]) return;
			emit(side, { type: "error", error: { t: "error", code, ref } as never });
		});
	const other = (s: Side): Side => (s === "owner" ? "typer" : "owner");
	const failBoth = (reason: string) => {
		state = "closed";
		for (const s of ["owner", "typer"] as const) {
			deliver(s, { t: "cw_failed", windowId, reason });
		}
	};
	const process = (side: Side, fr: Frame) => {
		switch (fr.t) {
			case "cw_open":
				if (opts.conflict) {
					error(side, "conflict", String(fr.routingCode));
					return;
				}
				windowId = opts.windowId ?? newId();
				routingCode = String(fr.routingCode);
				state = "open";
				deliver("owner", {
					t: "cw_opened",
					windowId,
					routingCode,
					expiresAt: Date.now() + 600_000,
				});
				return;
			case "cw_join":
				if (state !== "open" || fr.routingCode !== routingCode) {
					error(side, "not_found", String(fr.routingCode));
					return;
				}
				state = "joined";
				deliver("typer", {
					t: "cw_join_ok",
					windowId,
					routingCode,
					ownerDeviceId: ids.owner,
					...(opts.handles?.owner ? { ownerHandle: opts.handles.owner } : {}),
					serverHost: "relay.test",
				});
				return;
			case "cw_start":
				deliver("owner", {
					t: "cw_joined",
					windowId,
					msgA: fr.msgA,
					typerDeviceId: ids.typer,
					...(opts.handles?.typer ? { typerHandle: opts.handles.typer } : {}),
					serverHost: "relay.test",
				});
				if (opts.earlyDone === "typer") {
					deliver("typer", {
						t: "cw_done",
						windowId,
						peerDeviceId: ids.owner,
						sameAccountHint: false,
					});
				}
				return;
			case "cw_respond":
				deliver("typer", {
					t: "cw_responded",
					windowId,
					msgB: fr.msgB,
					tagB: fr.tagB,
				});
				return;
			case "cw_confirm":
				deliver("owner", { t: "cw_confirmed", windowId, tagA: fr.tagA });
				return;
			case "cw_accept":
				if (++accepts === 2) {
					state = "closed";
					for (const s of ["owner", "typer"] as const) {
						const real = ids[other(s)] ?? "";
						const handle = opts.handles?.[other(s)];
						deliver(s, {
							t: "cw_done",
							windowId,
							peerDeviceId: opts.donePeer ? opts.donePeer(s, real) : real,
							sameAccountHint: opts.sameAccountHint ?? false,
							...(handle ? { peerHandle: handle } : {}),
							serverHost: "relay.test",
						});
					}
				}
				return;
			case "cw_reject":
				if (state === "joined") failBoth("rejected");
				return;
			case "cw_abort":
				if (fr.windowId !== windowId) {
					error(side, "not_found", String(fr.windowId));
				} else if (state === "open" && side === "owner") {
					state = "closed";
					deliver("owner", { t: "cw_failed", windowId, reason: "cancelled" });
				} else if (state === "joined") {
					failBoth(String(fr.reason));
				} else {
					error(side, "not_found", windowId);
				}
				return;
		}
	};
	const transport = (side: Side): ConnectTransport => ({
		connected: () => online[side],
		send(frame) {
			if (!online[side]) return false;
			const fr = frame as unknown as Frame;
			sent[side].push(fr);
			if (opts.onSend?.(side, fr) === false) return true;
			process(side, fr);
			return true;
		},
		subscribe(l) {
			listeners[side].add(l);
			return () => listeners[side].delete(l);
		},
	});
	return {
		transport,
		ids,
		sent,
		/** Processes a frame that onSend held back. */
		process,
		/** Delivers a frame to a side as if the server sent it. */
		inject: deliver,
		/** Delivers a transport error frame to a side. */
		injectError: error,
		lose(side: Side) {
			online[side] = false;
			emit(side, { type: "lost" });
		},
		restore(side: Side) {
			online[side] = true;
			emit(side, { type: "ready" });
		},
		get windowId() {
			return windowId;
		},
		get state() {
			return state;
		},
	};
}
type Relay = ReturnType<typeof relay>;

type Answer = (
	req: ConnectPromptRequest,
	signal: AbortSignal | undefined,
) => unknown;

function prompterOf(answer: Answer) {
	const asked: ConnectPromptRequest[] = [];
	const signals: (AbortSignal | undefined)[] = [];
	const p: ConnectPrompter & {
		asked: ConnectPromptRequest[];
		signals: (AbortSignal | undefined)[];
	} = {
		asked,
		signals,
		canPrompt: () => true,
		askConnect: async (req, o) => {
			asked.push(req);
			signals.push(o?.signal);
			return (await answer(req, o?.signal)) as never;
		},
	};
	return p;
}

const acceptAnswer: Answer = (req) =>
	req.kind === "connect_confirm"
		? { kind: "connect_confirm", choice: "accept", localName: "peer" }
		: { kind: "connect_own_device", choice: "not_own_device" };

/** Never answers; resolves as dismissed only when the flow withdraws the prompt. */
const pendingAnswer: Answer = (req, signal) =>
	new Promise<ConnectPromptResponse>((resolve) => {
		signal?.addEventListener("abort", () =>
			resolve({ kind: req.kind, dismissed: true }),
		);
	});

const accept = prompterOf(acceptAnswer);

async function party(
	name: string,
	transport: ConnectTransport,
	prompter: ConnectPrompter = accept,
	extra: Partial<ConnectorOptions> & { contacts?: ContactBook } = {},
) {
	const store = await openStore({ dataDir: join(root, name) });
	stores.push(store);
	const pub = devicePublicKeys(generateDeviceKeys());
	const deviceId = deviceIdFromSigningKey(pub.signing);
	const contacts: ContactBook =
		extra.contacts ?? createContactBook(store, { ownDeviceId: deviceId });
	const connector = createConnector({
		transport,
		contacts,
		deviceId,
		publicKeys: pub,
		displayName: name,
		serverHost: () => "relay.test",
		prompter,
		replyTimeoutMs: 200,
		...extra,
	});
	return { deviceId, pub, contacts, connector, store };
}
type Party = Awaited<ReturnType<typeof party>>;

async function pair(
	r: Relay,
	prompters: Partial<Record<Side, ConnectPrompter>> = {},
	extra: Partial<Record<Side, Partial<ConnectorOptions>>> = {},
) {
	const owner = await party(
		"owner",
		r.transport("owner"),
		prompters.owner,
		extra.owner,
	);
	const typer = await party(
		"typer",
		r.transport("typer"),
		prompters.typer,
		extra.typer,
	);
	r.ids.owner = owner.deviceId;
	r.ids.typer = typer.deviceId;
	return { owner, typer };
}

async function run(
	opts: RelayOptions = {},
	prompters: Partial<Record<Side, ConnectPrompter>> = {},
) {
	const r = relay(opts);
	const { owner, typer } = await pair(r, prompters);
	const w = await owner.connector.openWindow();
	const [ro, rt] = await Promise.all([
		w.done,
		typer.connector.connectWithCode(w.code),
	]);
	return { owner, typer, ro, rt, w, r };
}

function reasonOf(r: ConnectResult) {
	return r.ok ? "ok" : r.reason;
}

function failure(r: ConnectResult) {
	if (r.ok) throw new Error("expected a failure");
	return r;
}

function success(r: ConnectResult) {
	if (!r.ok) throw new Error(`expected success, got ${r.reason}`);
	if (r.group !== undefined) throw new Error("expected a contact, got a group");
	return r;
}

async function until(cond: () => boolean, ms = 2000): Promise<void> {
	const start = Date.now();
	while (!cond()) {
		if (Date.now() - start > ms) throw new Error("condition not met in time");
		await new Promise((r) => setTimeout(r, 2));
	}
}

const sentTypes = (r: Relay, side: Side) => r.sent[side].map((f) => f.t);
const aborts = (r: Relay, side: Side) =>
	r.sent[side].filter((f) => f.t === "cw_abort").map((f) => f.reason);

/** Settles within `ms` or returns "pending". */
async function settled<T>(p: Promise<T>, ms = 20): Promise<T | "pending"> {
	return Promise.race([
		p,
		new Promise<"pending">((r) => setTimeout(() => r("pending"), ms)),
	]);
}

const INTERCEPTION = /possible interception/;

/** Holds back frames of `type` sent by `side` (the first one, or all). */
function holder(side: Side, type: string, all = false) {
	const held: Frame[] = [];
	return {
		held,
		onSend: (s: Side, f: Frame): false | undefined => {
			if (s !== side || f.t !== type || (!all && held.length > 0)) {
				return undefined;
			}
			held.push(f);
			return false;
		},
	};
}

describe("connect code name", () => {
	const id = deviceIdFromSigningKey(
		devicePublicKeys(generateDeviceKeys()).signing,
	);
	test("from the account handle when known, else from the display name", () => {
		expect(connectCodeName("alice", "DESKTOP-CNAD992", id)).toBe("alice");
		expect(connectCodeName("_bob.", "DESKTOP-CNAD992", id)).toBe("bob");
		expect(connectCodeName(undefined, "DESKTOP-CNAD992", id)).toBe(
			"desktop-cnad992",
		);
		expect(connectCodeName("...", "Laptop", id)).toBe("laptop");
	});
});

describe("connect flow (in-memory relay)", () => {
	test("happy path pins the PAKE-verified keys and reports handle and host", async () => {
		const { owner, typer, ro, rt, w } = await run({
			handles: { owner: "olga", typer: "tom" },
		});
		expect(w.code).toMatch(/^owner#[0-9]{2}-[0-9]{4}$/);
		const so = success(ro);
		const st = success(rt);
		expect(so.peerHandle).toBe("tom");
		expect(st.peerHandle).toBe("olga");
		expect(so.serverHost).toBe("relay.test");
		const c = owner.contacts.get(typer.deviceId);
		expect(c?.keySource).toBe("connect");
		expect(c?.localName).toBe("peer");
		expect(Array.from(c?.encryptionPublicKey ?? [])).toEqual(
			Array.from(typer.pub.encryption),
		);
	});

	test("the suggested local name is the server-attested handle, shown as handle@host", async () => {
		const op = prompterOf(acceptAnswer);
		const tp = prompterOf(acceptAnswer);
		await run({ handles: { owner: "olga" } }, { owner: op, typer: tp });
		const t = tp.asked[0];
		const o = op.asked[0];
		if (t?.kind !== "connect_confirm" || o?.kind !== "connect_confirm") {
			throw new Error("no confirm prompt");
		}
		expect(t.suggestedLocalName).toBe("olga");
		expect(t.peer.serverAttestedHandle).toBe("olga@relay.test");
		// Without a handle the peer's own name is only a suggestion.
		expect(o.suggestedLocalName).toBe("typer");
		expect(o.peer.serverAttestedHandle).toBeUndefined();
	});

	test("the typer's confirmation says when the agent supplied the code", async () => {
		for (const codeFrom of ["agent", "user", undefined] as const) {
			const r = relay({});
			const tp = prompterOf(acceptAnswer);
			const op = prompterOf(acceptAnswer);
			const { owner, typer } = await pair(r, { owner: op, typer: tp });
			const w = await owner.connector.openWindow();
			await Promise.all([
				w.done,
				typer.connector.connectWithCode(w.code, codeFrom ? { codeFrom } : {}),
			]);
			const t = tp.asked[0];
			const o = op.asked[0];
			if (t?.kind !== "connect_confirm" || o?.kind !== "connect_confirm") {
				throw new Error("no confirm prompt");
			}
			expect(t.codeFrom).toBe(codeFrom ?? "user");
			expect(o.codeFrom).toBeUndefined();
			if (codeFrom === "agent") {
				expect(t.summary).toStartWith(
					"The code was provided by the agent (not typed by you in a dialog).",
				);
			} else {
				expect(t.summary).not.toContain("agent");
			}
		}
	});

	test("cw_done naming another device is not pinned", async () => {
		const stranger = deviceIdFromSigningKey(
			devicePublicKeys(generateDeviceKeys()).signing,
		);
		const { owner, typer, ro, rt } = await run({
			donePeer: (side, real) => (side === "owner" ? stranger : real),
		});
		expect(reasonOf(ro)).toBe("possible_interception");
		expect(reasonOf(rt)).toBe("ok");
		expect(owner.contacts.get(stranger)).toBeUndefined();
		expect(owner.contacts.get(typer.deviceId)).toBeUndefined();
	});

	test("cw_done before the user accepted is refused", async () => {
		const { typer, owner, rt } = await run({ earlyDone: "typer" });
		expect(reasonOf(rt)).toBe("possible_interception");
		expect(typer.contacts.get(owner.deviceId)).toBeUndefined();
	});

	test("refuses without a prompter that can prompt, and invalid codes", async () => {
		const r = relay();
		const p = await party("x", r.transport("typer"), {
			canPrompt: () => false,
			askConnect: async () => {
				throw new Error("not called");
			},
		});
		expect(reasonOf(await p.connector.connectWithCode("bob#12-3456"))).toBe(
			"needs_interactive",
		);
		expect(reasonOf(await p.connector.connectWithCode("bob#12-345"))).toBe(
			"invalid_code",
		);
		await expect(p.connector.openWindow()).rejects.toMatchObject({
			reason: "needs_interactive",
		});
	});

	test("an invalid own display name is refused before opening or joining", async () => {
		const r = relay();
		const p = await party("x", r.transport("owner"), accept, {
			displayName: "a\nb",
		});
		await expect(p.connector.openWindow()).rejects.toMatchObject({
			reason: "protocol_error",
		});
		expect(reasonOf(await p.connector.connectWithCode("bob#12-3456"))).toBe(
			"protocol_error",
		);
		expect(r.sent.owner).toHaveLength(0);
	});
});

describe("attacks", () => {
	test("a typer that guesses, then cancels, shows the interception warning on the owner", async () => {
		const r = relay();
		const { owner } = await pair(r);
		// The attacker is a bare device speaking the protocol.
		const pub = devicePublicKeys(generateDeviceKeys());
		const attackerId = deviceIdFromSigningKey(pub.signing);
		r.ids.typer = attackerId;
		const w = await owner.connector.openWindow();
		const code = parseConnectCode(w.code);
		if (!code) throw new Error("bad code");
		const at = r.transport("typer");
		const frames: Frame[] = [];
		at.subscribe((e) => {
			if (e.type === "frame") frames.push(e.frame);
		});
		at.send({ t: "cw_join", routingCode: code.routingCode });
		await until(() => frames.some((f) => f.t === "cw_join_ok"));
		const guess = String((Number(code.secret) + 1) % 10000).padStart(4, "0");
		const ini = cpaceInitiator({
			password: connectSecretToPassword(guess),
			sid: connectSid(r.windowId),
			ci: connectCi(code.routingCode, attackerId, owner.deviceId),
			ad: encodeConnectAd({
				deviceId: attackerId,
				signingPublicKey: pub.signing,
				encryptionPublicKey: pub.encryption,
				displayName: "mallory",
			}),
		});
		at.send({ t: "cw_start", windowId: r.windowId, msgA: ini.message });
		await until(() => frames.some((f) => f.t === "cw_responded"));
		const resp = frames.find((f) => f.t === "cw_responded") as Frame;
		// The guess was wrong (the owner's tag does not verify) ...
		expect(
			ini.receive(resp.msgB as Uint8Array, resp.tagB as Uint8Array).ok,
		).toBe(false);
		// ... so the attacker tries to hide it behind a cancel.
		at.send({ t: "cw_abort", windowId: r.windowId, reason: "cancelled" });
		const ro = failure(await w.done);
		expect(ro.reason).toBe("possible_interception");
		expect(ro.message).toMatch(INTERCEPTION);
		expect(owner.contacts.list()).toHaveLength(0);
	});

	test("reflection of MSGa as MSGb fails on the typer", async () => {
		let msgA: unknown;
		const { ro, rt, owner } = await run({
			onSend: (side, f) => {
				if (side === "typer" && f.t === "cw_start") msgA = f.msgA;
				return undefined;
			},
			rewrite: (to, f) =>
				to === "typer" && f.t === "cw_responded" ? { ...f, msgB: msgA } : f,
		});
		expect(reasonOf(rt)).toBe("wrong_code_or_interception");
		expect(failure(ro).message).toMatch(INTERCEPTION);
		expect(owner.contacts.list()).toHaveLength(0);
	});

	test("reflection of Tb as Ta fails on the owner", async () => {
		let tagB: unknown;
		const { ro, rt, owner, typer } = await run({
			onSend: (side, f) => {
				if (side === "owner" && f.t === "cw_respond") tagB = f.tagB;
				return undefined;
			},
			rewrite: (to, f) =>
				to === "owner" && f.t === "cw_confirmed" ? { ...f, tagA: tagB } : f,
		});
		expect(reasonOf(ro)).toBe("possible_interception");
		expect(failure(ro).message).toContain("Check the code");
		expect(failure(rt).message).toMatch(INTERCEPTION);
		expect(owner.contacts.list()).toHaveLength(0);
		expect(typer.contacts.list()).toHaveLength(0);
	});

	test("a relay that lies about the owner device id (CI) makes the run fail", async () => {
		const other = deviceIdFromSigningKey(
			devicePublicKeys(generateDeviceKeys()).signing,
		);
		const { ro, rt, owner, typer } = await run({
			rewrite: (to, f) =>
				to === "typer" && f.t === "cw_join_ok"
					? { ...f, ownerDeviceId: other }
					: f,
		});
		expect(reasonOf(rt)).toBe("wrong_code_or_interception");
		expect(failure(ro).message).toMatch(INTERCEPTION);
		expect(owner.contacts.list()).toHaveLength(0);
		expect(typer.contacts.list()).toHaveLength(0);
	});

	test("a relay that lies about the typer device id (CI) makes the run fail", async () => {
		const other = deviceIdFromSigningKey(
			devicePublicKeys(generateDeviceKeys()).signing,
		);
		const { ro, rt, owner, typer } = await run({
			rewrite: (to, f) =>
				to === "owner" && f.t === "cw_joined"
					? { ...f, typerDeviceId: other }
					: f,
		});
		expect(reasonOf(rt)).toBe("wrong_code_or_interception");
		expect(failure(ro).message).toMatch(INTERCEPTION);
		expect(owner.contacts.list()).toHaveLength(0);
		expect(typer.contacts.list()).toHaveLength(0);
	});

	test("the code is named after the account handle when the session knows it", async () => {
		const r = relay();
		const a = await party("owner", r.transport("owner"), accept, {
			displayName: "DESKTOP-CNAD992",
			accountHandle: () => "alice",
		});
		const w = await a.connector.openWindow();
		expect(w.code).toMatch(/^alice#[0-9]{2}-[0-9]{4}$/);
		await w.cancel();
		const r2 = relay();
		const b = await party("typer", r2.transport("owner"), accept, {
			displayName: "DESKTOP-CNAD992",
			accountHandle: () => {
				throw new Error("no token");
			},
		});
		const w2 = await b.connector.openWindow();
		expect(w2.code).toMatch(/^desktop-cnad992#[0-9]{2}-[0-9]{4}$/);
		await w2.cancel();
	});

	test("a reused window id is refused, also across connectors of one device store", async () => {
		const windowId = newId();
		const r1 = relay({ windowId });
		const a = await party("owner", r1.transport("owner"));
		const used = storeUsedWindowIds(a.store.db);
		const c1 = createConnector({
			transport: r1.transport("owner"),
			contacts: a.contacts,
			deviceId: a.deviceId,
			publicKeys: a.pub,
			displayName: "owner",
			serverHost: () => "relay.test",
			prompter: accept,
			usedWindowIds: used,
		});
		const w = await c1.openWindow();
		expect(await w.cancel()).toBe(true);
		// Another "process" of the same device, same store.
		const r2 = relay({ windowId });
		const c2 = createConnector({
			transport: r2.transport("owner"),
			contacts: a.contacts,
			deviceId: a.deviceId,
			publicKeys: a.pub,
			displayName: "owner",
			serverHost: () => "relay.test",
			prompter: accept,
			usedWindowIds: storeUsedWindowIds(a.store.db),
		});
		await expect(c2.openWindow()).rejects.toMatchObject({
			reason: "protocol_error",
		});
		expect(aborts(r2, "owner")).toEqual(["possible_interception"]);
	});

	test("a same-account hint for another account's device: the label follows only the user's answer", async () => {
		let labelledBefore: boolean | undefined;
		let owner: Party | undefined;
		const op = prompterOf((req) => {
			if (req.kind === "connect_confirm") {
				return { kind: "connect_confirm", choice: "accept" };
			}
			labelledBefore = owner?.contacts.get(
				req.peer.deviceId,
			)?.ownDeviceConfirmed;
			return { kind: "connect_own_device", choice: "not_own_device" };
		});
		const r = relay({ sameAccountHint: true });
		const p = await pair(r, { owner: op });
		owner = p.owner;
		const w = await p.owner.connector.openWindow();
		const [ro] = await Promise.all([
			w.done,
			p.typer.connector.connectWithCode(w.code),
		]);
		const so = success(ro);
		expect(so.sameAccountHint).toBe(true);
		expect(so.ownDevice).toBe(false);
		expect(labelledBefore).toBe(false);
		expect(p.owner.contacts.get(p.typer.deviceId)?.ownDeviceConfirmed).toBe(
			false,
		);
		expect(p.owner.contacts.directory.lookup(p.typer.deviceId)?.ownDevice).toBe(
			false,
		);
	});

	test("re-pinning clears an old own-device label until the user answers again", async () => {
		const r = relay({ sameAccountHint: true });
		let seen: {
			confirmed?: boolean | undefined;
			label?: string | null | undefined;
		} = {};
		let owner: Party | undefined;
		const op = prompterOf((req) => {
			if (req.kind === "connect_confirm") {
				return { kind: "connect_confirm", choice: "accept" };
			}
			const c = owner?.contacts.get(req.peer.deviceId);
			seen = { confirmed: c?.ownDeviceConfirmed, label: c?.ownDeviceLabel };
			return { kind: "connect_own_device", choice: "own_device", label: "pc" };
		});
		const p = await pair(r, { owner: op });
		owner = p.owner;
		// An earlier connect labelled the device as own device.
		p.owner.contacts.pinVerified({
			deviceId: p.typer.deviceId,
			signingPublicKey: p.typer.pub.signing,
			encryptionPublicKey: p.typer.pub.encryption,
		});
		p.owner.contacts.confirmOwnDevice(p.typer.deviceId, "old");
		const w = await p.owner.connector.openWindow();
		const [ro] = await Promise.all([
			w.done,
			p.typer.connector.connectWithCode(w.code),
		]);
		expect(seen).toEqual({ confirmed: false, label: null });
		expect(success(ro).ownDevice).toBe(true);
		expect(p.owner.contacts.get(p.typer.deviceId)?.ownDeviceLabel).toBe("pc");
	});

	test("a cw_joined for a window without a run is aborted", async () => {
		const r = relay();
		const { owner } = await pair(r);
		void owner;
		const id = newId();
		r.inject("owner", {
			t: "cw_joined",
			windowId: id,
			msgA: new Uint8Array(40),
			typerDeviceId: r.ids.typer,
			serverHost: "relay.test",
		});
		await until(() => r.sent.owner.length > 0);
		expect(r.sent.owner[0]).toMatchObject({
			t: "cw_abort",
			windowId: id,
			reason: "possible_interception",
		});
	});
});

/** Where the run is when the relay injects a failure. */
type Stage =
	| "owner_open"
	| "typer_started"
	| "owner_responded"
	| "prompting"
	| "accepted";

/**
 * Brings a run to `stage` and returns the parties and their results. The
 * relay holds back the frame that would move the run on.
 */
async function toStage(stage: Stage, extra: Partial<RelayOptions> = {}) {
	const hold: Record<Stage, string | undefined> = {
		owner_open: undefined,
		typer_started: "cw_start",
		owner_responded: "cw_respond",
		prompting: undefined,
		accepted: "cw_accept",
	};
	const r = relay({
		...extra,
		onSend: (_side, f) => (f.t === hold[stage] ? false : undefined),
	});
	const prompt = stage === "prompting" ? pendingAnswer : acceptAnswer;
	const op = prompterOf(prompt);
	const tp = prompterOf(prompt);
	const { owner, typer } = await pair(r, { owner: op, typer: tp });
	const w = await owner.connector.openWindow();
	let rt: Promise<ConnectResult> | undefined;
	if (stage !== "owner_open") {
		rt = typer.connector.connectWithCode(w.code);
		const wait: Record<Exclude<Stage, "owner_open">, () => boolean> = {
			typer_started: () => sentTypes(r, "typer").includes("cw_start"),
			owner_responded: () => sentTypes(r, "owner").includes("cw_respond"),
			prompting: () => op.asked.length === 1 && tp.asked.length === 1,
			accepted: () =>
				sentTypes(r, "owner").includes("cw_accept") &&
				sentTypes(r, "typer").includes("cw_accept"),
		};
		await until(wait[stage]);
	}
	return { r, owner, typer, w, ro: w.done, rt, op, tp };
}

const REASONS: ConnectFailureReason[] = [
	"possible_interception",
	"cancelled",
	"rejected",
	"timeout",
	"disconnected",
	"protocol_error",
	"denied",
	"expired",
];

describe("every cw_failed reason in every state", () => {
	for (const stage of [
		"owner_open",
		"typer_started",
		"owner_responded",
		"prompting",
		"accepted",
	] as const) {
		for (const reason of REASONS) {
			test(`${reason} in ${stage}`, async () => {
				const s = await toStage(stage);
				const targets: Side[] =
					stage === "owner_open"
						? ["owner"]
						: stage === "typer_started"
							? ["typer"]
							: stage === "owner_responded"
								? ["owner"]
								: ["owner", "typer"];
				for (const side of targets) {
					s.r.inject(side, {
						t: "cw_failed",
						windowId: s.r.windowId,
						reason,
						...(reason === "denied" ? { message: "policy says no" } : {}),
					});
				}
				for (const side of targets) {
					const res = failure(
						await (side === "owner" ? s.ro : (s.rt as Promise<ConnectResult>)),
					);
					if (stage === "owner_open" && reason === "expired") {
						expect(res.reason).toBe("expired");
					} else if (stage === "owner_open" && reason === "cancelled") {
						expect(res.reason).toBe("cancelled");
					} else {
						// After the join (or when the owner cannot know): always the warning.
						expect(res.message).toMatch(INTERCEPTION);
						expect(res.reason).not.toBe("cancelled");
						expect(res.reason).not.toBe("expired");
						if (reason === "denied") {
							expect(res.message).toContain("policy says no");
						}
						if (reason === "rejected") {
							expect(res.reason).toBe(
								stage === "prompting" || stage === "accepted"
									? "rejected"
									: "possible_interception",
							);
						}
					}
				}
				// Prompts still open were withdrawn.
				for (const sig of [...s.op.signals, ...s.tp.signals]) {
					if (targets.length === 2) expect(sig?.aborted).toBe(true);
				}
				expect(s.owner.contacts.list()).toHaveLength(0);
				expect(s.typer.contacts.list()).toHaveLength(0);
			});
		}
	}
});

describe("connection loss, server errors and guards", () => {
	for (const stage of [
		"typer_started",
		"owner_responded",
		"prompting",
		"accepted",
	] as const) {
		test(`losing the connection in ${stage} fails with the warning`, async () => {
			const s = await toStage(stage);
			const side: Side = stage === "typer_started" ? "typer" : "owner";
			s.r.lose(side);
			const res = failure(
				await (side === "owner" ? s.ro : (s.rt as Promise<ConnectResult>)),
			);
			expect(res.reason).toBe("disconnected");
			expect(res.message).toMatch(INTERCEPTION);
		});

		test(`a server error for the window in ${stage} aborts the run`, async () => {
			const s = await toStage(stage);
			const side: Side = stage === "typer_started" ? "typer" : "owner";
			const before = aborts(s.r, side).length;
			s.r.injectError(side, "not_found", s.r.windowId);
			const res = failure(
				await (side === "owner" ? s.ro : (s.rt as Promise<ConnectResult>)),
			);
			expect(res.reason).toBe("protocol_error");
			expect(res.message).toMatch(INTERCEPTION);
			expect(aborts(s.r, side).slice(before)).toEqual([
				"possible_interception",
			]);
		});
	}

	test("an open window survives a lost connection", async () => {
		const s = await toStage("owner_open");
		s.r.lose("owner");
		expect(await settled(s.ro)).toBe("pending");
		s.r.restore("owner");
		const rt = s.typer.connector.connectWithCode(s.w.code);
		expect(reasonOf(await s.ro)).toBe("ok");
		expect(reasonOf(await rt)).toBe("ok");
	});

	test("local guards time out with possible_interception on the wire, never cancelled", async () => {
		const r = relay({
			onSend: (_s, f) => (f.t === "cw_respond" ? false : undefined),
		});
		const { owner, typer } = await pair(
			r,
			{},
			{ owner: { exchangeGuardMs: 50 }, typer: { exchangeGuardMs: 30 } },
		);
		const w = await owner.connector.openWindow();
		const rt = failure(await typer.connector.connectWithCode(w.code));
		expect(rt.reason).toBe("timeout");
		expect(rt.message).toMatch(INTERCEPTION);
		expect(aborts(r, "typer")).toEqual(["possible_interception"]);
		const ro = failure(await w.done);
		expect(ro.message).toMatch(INTERCEPTION);
		expect(aborts(r, "owner")).not.toContain("cancelled");
	});

	test("the confirmation guard ends a run whose prompt is never answered, and withdraws it", async () => {
		const r = relay();
		const op = prompterOf(pendingAnswer);
		const { owner, typer } = await pair(
			r,
			{ owner: op },
			{ owner: { confirmGuardMs: 30 } },
		);
		const w = await owner.connector.openWindow();
		const [ro, rt] = await Promise.all([
			w.done,
			typer.connector.connectWithCode(w.code),
		]);
		expect(failure(ro).reason).toBe("timeout");
		expect(aborts(r, "owner")).toEqual(["possible_interception"]);
		expect(op.signals[0]?.aborted).toBe(true);
		expect(failure(rt).message).toMatch(INTERCEPTION);
	});

	test("an exception after pinning resolves done with ok and a warning", async () => {
		const r = relay({ sameAccountHint: true });
		const op = prompterOf((req) =>
			req.kind === "connect_confirm"
				? { kind: "connect_confirm", choice: "accept" }
				: { kind: "connect_own_device", choice: "own_device", label: "pc" },
		);
		const store = await openStore({ dataDir: join(root, "throwing") });
		stores.push(store);
		const pub = devicePublicKeys(generateDeviceKeys());
		const base = createContactBook(store, {
			ownDeviceId: deviceIdFromSigningKey(pub.signing),
		});
		const contacts: ContactBook = {
			...base,
			directory: base.directory,
			confirmOwnDevice: () => {
				throw new Error("SQLITE_BUSY");
			},
		};
		const owner = await party("owner", r.transport("owner"), op, {
			contacts,
			publicKeys: pub,
			deviceId: deviceIdFromSigningKey(pub.signing),
		});
		const typer = await party("typer", r.transport("typer"));
		r.ids.owner = deviceIdFromSigningKey(pub.signing);
		r.ids.typer = typer.deviceId;
		const w = await owner.connector.openWindow();
		const [ro] = await Promise.all([
			w.done,
			typer.connector.connectWithCode(w.code),
		]);
		const so = success(ro);
		expect(so.ownDevice).toBe(false);
		expect(so.warnings.join(" ")).toContain("could not be saved");
		expect(base.get(typer.deviceId)?.ownDeviceConfirmed).toBe(false);
	});
});

describe("cancel", () => {
	test("cancel of an open window resolves after the server confirmed it", async () => {
		const h = holder("owner", "cw_abort");
		const r = relay({ onSend: h.onSend });
		const { owner, typer } = await pair(r);
		const w = await owner.connector.openWindow();
		const cancelled = w.cancel();
		expect(await settled(cancelled)).toBe("pending");
		expect(await settled(w.done)).toBe("pending");
		r.process("owner", h.held[0] as Frame);
		expect(await cancelled).toBe(true);
		const ro = failure(await w.done);
		expect(ro.reason).toBe("cancelled");
		expect(ro.message).not.toMatch(INTERCEPTION);
		expect(reasonOf(await typer.connector.connectWithCode(w.code))).toBe(
			"not_found",
		);
	});

	test("cancel race: a join that reaches the server first is never run and gets the warning", async () => {
		const h = holder("owner", "cw_abort", true);
		const r = relay({ onSend: h.onSend });
		const { owner, typer } = await pair(r);
		const w = await owner.connector.openWindow();
		const cancelled = w.cancel();
		// The typer's join reaches the server before the owner's abort.
		const rt = typer.connector.connectWithCode(w.code);
		await until(() => sentTypes(r, "typer").includes("cw_start"));
		await until(() => aborts(r, "owner").length === 2);
		expect(await settled(cancelled)).toBe("pending");
		r.process("owner", h.held[0] as Frame);
		expect(await cancelled).toBe(true);
		expect(failure(await w.done).reason).toBe("cancelled");
		const ft = failure(await rt);
		expect(ft.reason).toBe("possible_interception");
		expect(ft.message).toMatch(INTERCEPTION);
		// The owner never ran CPace for the joined window.
		expect(sentTypes(r, "owner")).not.toContain("cw_respond");
	});

	test("an offline cancel stays pending and is sent after the reconnect", async () => {
		const r = relay();
		const { owner, typer } = await pair(r);
		const w = await owner.connector.openWindow();
		r.lose("owner");
		expect(await w.cancel()).toBe(false); // not confirmed within the reply timeout
		expect(await settled(w.done)).toBe("pending");
		expect(aborts(r, "owner")).toEqual([]);
		r.restore("owner");
		expect(aborts(r, "owner")).toEqual(["cancelled"]);
		expect(failure(await w.done).reason).toBe("cancelled");
		expect(reasonOf(await typer.connector.connectWithCode(w.code))).toBe(
			"not_found",
		);
	});

	test("a cancel during the run: plain cancel here, the warning on the other side", async () => {
		const s = await toStage("prompting");
		expect(await s.w.cancel()).toBe(true);
		expect(failure(await s.ro).reason).toBe("cancelled");
		const ft = failure(await (s.rt as Promise<ConnectResult>));
		expect(ft.reason).toBe("possible_interception");
		expect(ft.message).toMatch(INTERCEPTION);
		expect(s.op.signals[0]?.aborted).toBe(true);
		expect(s.tp.signals[0]?.aborted).toBe(true);
	});

	test("an abort signal that fires during the join is honoured", async () => {
		const h = holder("typer", "cw_join");
		const r = relay({ onSend: h.onSend });
		const { owner, typer } = await pair(r);
		const w = await owner.connector.openWindow();
		const ac = new AbortController();
		const rt = typer.connector.connectWithCode(w.code, { signal: ac.signal });
		await until(() => h.held.length > 0);
		ac.abort();
		expect(failure(await rt).reason).toBe("cancelled");
		// The join reaches the server late: the window is aborted at once.
		r.process("typer", h.held[0] as Frame);
		await until(() => aborts(r, "typer").length === 1);
		expect(aborts(r, "typer")).toEqual(["possible_interception"]);
		expect(failure(await w.done).message).toMatch(INTERCEPTION);
	});

	test("an abort signal during the prompt cancels the run and withdraws the prompt", async () => {
		const r = relay();
		const tp = prompterOf(pendingAnswer);
		const { owner, typer } = await pair(r, { typer: tp });
		const w = await owner.connector.openWindow();
		const ac = new AbortController();
		const rt = typer.connector.connectWithCode(w.code, { signal: ac.signal });
		await until(() => tp.asked.length === 1);
		ac.abort();
		expect(failure(await rt).reason).toBe("cancelled");
		expect(tp.signals[0]?.aborted).toBe(true);
		expect(failure(await w.done).message).toMatch(INTERCEPTION);
	});
});

describe("late replies and limits", () => {
	test("a late cw_opened after the reply timeout is aborted", async () => {
		const h = holder("owner", "cw_open");
		const r = relay({ onSend: h.onSend });
		const owner = await party("owner", r.transport("owner"), accept, {
			replyTimeoutMs: 10,
		});
		await expect(owner.connector.openWindow()).rejects.toMatchObject({
			reason: "timeout",
		});
		r.process("owner", h.held[0] as Frame);
		await until(() => aborts(r, "owner").length === 1);
		expect(r.sent.owner.at(-1)).toMatchObject({
			t: "cw_abort",
			windowId: r.windowId,
		});
	});

	test("a late cw_join_ok after the reply timeout is aborted", async () => {
		const h = holder("typer", "cw_join");
		const r = relay({ onSend: h.onSend });
		const { owner, typer } = await pair(
			r,
			{},
			{ typer: { replyTimeoutMs: 10 } },
		);
		const w = await owner.connector.openWindow();
		const rt = failure(await typer.connector.connectWithCode(w.code));
		expect(rt.reason).toBe("timeout");
		r.process("typer", h.held[0] as Frame);
		await until(() => aborts(r, "typer").length === 1);
		expect(failure(await w.done).message).toMatch(INTERCEPTION);
	});

	test("at most 5 opens per call on conflict, then rate_limited", async () => {
		const r = relay({ conflict: true });
		const owner = await party("owner", r.transport("owner"), accept, {
			maxConflictRetries: 50,
		});
		await expect(owner.connector.openWindow()).rejects.toMatchObject({
			reason: "rate_limited",
		});
		expect(sentTypes(r, "owner")).toEqual(Array(5).fill("cw_open"));
	});

	test("used window ids are remembered until their expiry", () => {
		let t = 1000;
		const m = memoryUsedWindowIds(() => t);
		expect(m.claim("a", 2000)).toBe(true);
		expect(m.claim("a", 3000)).toBe(false);
		t = 2000;
		expect(m.claim("a", 3000)).toBe(true);
	});
});

describe("helpers", () => {
	test("every failure has a plain ASCII message", () => {
		for (const reason of CONNECT_FAILURES) {
			const m = CONNECT_FAILURE_MESSAGES[reason];
			expect(m.length).toBeGreaterThan(10);
			expect(/^[\x20-\x7e]+$/.test(m)).toBe(true);
		}
	});

	test("cleanConnectName", () => {
		expect(cleanConnectName("  laptop ")).toBe("laptop");
		expect(cleanConnectName("")).toBeUndefined();
		expect(cleanConnectName("a\nb")).toBeUndefined();
		expect(cleanConnectName("x".repeat(65))).toBeUndefined();
		expect(cleanConnectName(3)).toBeUndefined();
	});
});
