// Connect flow (spec/connect.md, spec/pake.md): the window owner (CPace
// responder) opens a window and reads out the code; the typer (CPace
// initiator) joins it with the code. Both run CPace through the server,
// check the peer AD, ask their user, accept, and pin the PAKE-verified keys.
//
// Client requirements of spec/connect.md section 5 and where they are met:
// 1. window ids used once, frames routed by window id: `usedWindowIds`
//    (store-backed, see used-windows.ts) and `onFrame`;
// 2. `cw_done` checked against the PAKE-verified peer: `finishDone`;
// 3. a lost connection during a run fails it with the warning: the run's
//    `lost` handler (an open, not yet joined window survives a reconnect);
// 4. only this device's own cancel is a plain cancel: `failureAfterJoin`;
// 5. at most MAX_OPEN_ATTEMPTS opens per call on `conflict`: `openWindow`.
//
// @security
// - The secret digits stay in memory on the owner's side (never stored, never
//   logged, never sent) and are used only as the CPace password; the password
//   bytes are wiped after building the CPace object.
// - One CPace object per window and role; a window id is never used twice.
// - Any failure after the join aborts the window (`cw_abort`) and ends the
//   attempt; there is no retry with the same code. Every failure after the
//   join is shown with the interception warning, except a cancel by this
//   device's user: a peer that guessed wrong could otherwise hide its guess
//   behind a "cancelled", and a lying server behind "expired" or "denied".
// - Local guard timers never send `cw_abort cancelled` (which the peer could
//   not tell from a user cancel); they send `possible_interception`, so both
//   sides end promptly with the warning.
// - The pinned keys come from the peer AD authenticated by CPace, never from
//   the server. The device id the server reports in `cw_done` must equal it.
// - The own-device label is stored only after the user confirmed it; the
//   server's same-account flag is a hint. A re-pin clears an old label first.

import {
	type CpaceInitiator,
	type CpaceResponder,
	connectSecretToPassword,
	cpaceInitiator,
	cpaceResponder,
	type DevicePublicKeys,
	randomBytes,
} from "@collabmcp/crypto";
import {
	AccountHandle,
	CONNECT_CONFIRM_TIMEOUT_MS,
	CONNECT_EXCHANGE_TIMEOUT_MS,
	CONNECT_WINDOW_TTL_MS,
	type ConnectFailureReason,
	CwConfirmedFrame,
	CwDataRelayedFrame,
	CwDoneFrame,
	CwFailedFrame,
	CwJoinedFrame,
	CwJoinOkFrame,
	CwOpenedFrame,
	CwRespondedFrame,
	checkPeerConnectAd,
	connectCi,
	connectNameFromDisplayName,
	connectSid,
	decodeCanonical,
	type ErrorFrame,
	encodeCanonical,
	encodeConnectAd,
	fallbackConnectName,
	formatConnectCode,
	GroupConnectInvite,
	GroupConnectJoin,
	generateConnectCode,
	groupConnectCi,
	groupConnectDataAad,
	type OutgoingFrame,
	parseConnectCode,
	type RawFrame,
	ServerHost,
} from "@collabmcp/protocol";
import type { Contact, ContactBook } from "../contacts/contacts.ts";
import {
	escapeName,
	MAX_PROMPT_DISPLAY_LENGTH,
	oneLine,
} from "../policy/text.ts";
import {
	CONNECT_CONFIRM_OPTIONS,
	CONNECT_OWN_DEVICE_OPTIONS,
	type ConnectFailure,
	type ConnectPrompter,
	type ConnectPromptKind,
	type ConnectPromptPeer,
	type ConnectPromptRequest,
	type ConnectPromptResponse,
	type ConnectResult,
	type ConnectRole,
	connectFailureMessage,
	type VerifiedPeer,
} from "./types.ts";
import { memoryUsedWindowIds, type UsedWindowIds } from "./used-windows.ts";

/** What the connect flow needs from the server connection. */
export type ConnectTransportEvent =
	| { type: "frame"; frame: RawFrame }
	| { type: "error"; error: ErrorFrame }
	/** The connection to the server was lost (it may reconnect by itself). */
	| { type: "lost" }
	/** The connection is (again) established: the server sent its welcome. */
	| { type: "ready" };

export interface ConnectTransport {
	connected(): boolean;
	/** False when the frame could not be sent (not connected). */
	send(frame: OutgoingFrame): boolean;
	subscribe(listener: (event: ConnectTransportEvent) => void): () => void;
}

/**
 * Group connect windows (spec/connect.md section 8): what the connector needs
 * from the group manager and the device keys. The data of each direction is
 * sealed with HPKE Auth between the two devices the PAKE verified.
 */
export interface GroupWindowHooks {
	/** Owner: the invitation, deterministic CBOR of a GroupConnectInvite. */
	invitation(groupId: string): Uint8Array;
	/** HPKE Auth seal to the peer (enc || ciphertext). */
	seal(
		peerEncryptionPublicKey: Uint8Array,
		plaintext: Uint8Array,
		aad: Uint8Array,
	): Promise<Uint8Array>;
	open(
		peerEncryptionPublicKey: Uint8Array,
		data: Uint8Array,
		aad: Uint8Array,
	): Promise<Uint8Array>;
	/**
	 * Typer, after its user accepted: records the invitation (the Welcome is
	 * accepted only from `ownerDeviceId`) and returns a fresh key package.
	 */
	keyPackage(invite: GroupConnectInvite, ownerDeviceId: string): Uint8Array;
	/** Owner, after `cw_done`: adds the device (commit and Welcome). */
	add(
		groupId: string,
		peer: VerifiedPeer,
		keyPackage: Uint8Array,
	): Promise<void>;
}

export interface ConnectorOptions {
	transport: ConnectTransport;
	/** Group connect windows; without them a group code is refused. */
	groupWindows?: GroupWindowHooks;
	contacts: ContactBook;
	deviceId: string;
	publicKeys: DevicePublicKeys;
	/** The device display name as registered with the server (goes into the AD). */
	displayName: string;
	/**
	 * The account handle (server-attested, e.g. "alice"), when known. The name
	 * part of this device's connect codes is derived from it; without one,
	 * from the display name.
	 */
	accountHandle?: () => string | undefined;
	/** Host of the server, shown in prompts. */
	serverHost: () => string;
	prompter?: ConnectPrompter;
	now?: () => number;
	random?: (n: number) => Uint8Array;
	/**
	 * Used window ids, shared by all processes of the device (default: memory
	 * of this connector only). The session passes the store-backed one.
	 */
	usedWindowIds?: UsedWindowIds;
	/** Waiting for `cw_opened` / `cw_join_ok`, and for a cancel's confirmation (default 15 s). */
	replyTimeoutMs?: number;
	/** After a reply timeout, how long a late reply is still answered with `cw_abort` (default 60 s). */
	lateReplyMs?: number;
	/** Local guard for the key exchange, from the join (default 60 s + 15 s). */
	exchangeGuardMs?: number;
	/** Local guard for the confirmation, from this side's exchange step (default 5 min + 15 s). */
	confirmGuardMs?: number;
	/** Local guard after the window's expiry (default 30 s). */
	expiryGraceMs?: number;
	/** New routing digits on `conflict`, at most this many times (default and maximum 4, i.e. 5 opens). */
	maxConflictRetries?: number;
	/** Called after a successful connect (e.g. to sync contacts). */
	onConnected?: (result: Extract<ConnectResult, { ok: true }>) => void;
}

export interface ConnectWindow {
	/** The full code to read out, e.g. "bob#25-8741". Show it to the user only. */
	readonly code: string;
	/** The server-visible part, e.g. "bob#25". */
	readonly routingCode: string;
	readonly windowId: string;
	/** Unix ms (server time) when the window closes unless used. */
	readonly expiresAt: number;
	/**
	 * Cancels the window (or the run in progress). For an open window the
	 * cancel is a request: it resolves true once the server confirmed that the
	 * window is closed (then `done` has resolved as `cancelled`), and false when
	 * no confirmation came within the reply timeout (offline): the cancel stays
	 * pending, is re-sent after a reconnect, and `done` resolves later. Resolves
	 * true at once when the window has already ended.
	 */
	cancel(): Promise<boolean>;
	/** Resolves when the window ends (never rejects). */
	readonly done: Promise<ConnectResult>;
}

export interface ConnectOptions {
	/** Overrides the connector's prompter. */
	prompter?: ConnectPrompter;
	/** Owner: a group connect window for this group (admins). */
	groupId?: string;
	/** Cancels the attempt (as `cancel()`), at any step. */
	signal?: AbortSignal;
}

export interface ConnectWithCodeOptions extends ConnectOptions {
	/**
	 * Who supplied the code: "user" (typed in a dialog of this device) or
	 * "agent" (passed by the model, e.g. as a tool argument). The
	 * confirmation says so, because a code the agent chose may come from a
	 * prompt injection (the attacker opened that window). Default "user".
	 */
	codeFrom?: "user" | "agent";
}

export interface Connector {
	/** Owner side: opens a connect window. Throws ConnectError when it cannot open. */
	openWindow(options?: ConnectOptions): Promise<ConnectWindow>;
	/** Typer side: connects with a code read out by the other user. Never rejects. */
	connectWithCode(
		code: string,
		options?: ConnectWithCodeOptions,
	): Promise<ConnectResult>;
}

export class ConnectError extends Error {
	readonly reason: ConnectFailure;
	constructor(reason: ConnectFailure, message?: string) {
		super(message ?? connectFailureMessage(reason));
		this.name = "ConnectError";
		this.reason = reason;
	}
}

const DEFAULT_REPLY_TIMEOUT_MS = 15_000;
const DEFAULT_LATE_REPLY_MS = 60_000;
const GUARD_MARGIN_MS = 15_000;
const DEFAULT_EXCHANGE_GUARD_MS = CONNECT_EXCHANGE_TIMEOUT_MS + GUARD_MARGIN_MS;
const DEFAULT_CONFIRM_GUARD_MS = CONNECT_CONFIRM_TIMEOUT_MS + GUARD_MARGIN_MS;
const DEFAULT_EXPIRY_GRACE_MS = 30_000;
/** spec/connect.md client requirement 5 (the server allows 5 conflicts per 10 min). */
const MAX_OPEN_ATTEMPTS = 5;
/** How long a used window id is remembered (section 3). */
const REMEMBER_WINDOW_MS =
	CONNECT_WINDOW_TTL_MS +
	CONNECT_EXCHANGE_TIMEOUT_MS +
	CONNECT_CONFIRM_TIMEOUT_MS;
/** setTimeout clamps larger delays to 1 ms. */
const MAX_TIMER_MS = 2_147_483_647;
const MAX_LOCAL_NAME = 64;
const SUGGESTED_LABELS = ["laptop", "desktop"] as const;
const NEW_CODE = "Generate a new code and try again.";
const INVALID_IDENTITY = "This device's identity is not valid for connecting.";

function boundedDelay(ms: number): number {
	if (!Number.isFinite(ms)) return 0;
	return Math.min(Math.max(0, ms), MAX_TIMER_MS);
}

/** A user-entered name or label: trimmed, 1..64 chars, single line, no control characters. */
export function cleanConnectName(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const v = value.trim();
	if (
		v.length === 0 ||
		v.length > MAX_LOCAL_NAME ||
		/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(v)
	) {
		return undefined;
	}
	return v;
}

function deniedWith(message: string | undefined): {
	reason: ConnectFailure;
	message: string;
} {
	const extra = message ? oneLine(message, 200) : "";
	return {
		reason: "denied",
		message: extra
			? `${connectFailureMessage("denied")} Reason given: ${extra}`
			: connectFailureMessage("denied"),
	};
}

/**
 * A `cw_failed` for a window that was joined (or may have been: the owner
 * cannot know before `cw_joined`). Every reason gets the interception
 * wording (spec/connect.md section 4, client requirement 4); this device's
 * own cancel never gets here (the run ended when it was sent). The stricter
 * wording is kept deliberately also for a `timeout` after this side's key
 * exchange step, which the spec would allow to show without it.
 */
function failureAfterJoin(
	reason: ConnectFailureReason,
	message: string | undefined,
	confirmStep: boolean,
): { reason: ConnectFailure; message: string } {
	switch (reason) {
		case "possible_interception":
		case "timeout":
		case "disconnected":
		case "protocol_error":
			return { reason, message: connectFailureMessage(reason) };
		case "rejected":
			// Only possible once both sides verified the PAKE; earlier it is a lie.
			return confirmStep
				? { reason, message: connectFailureMessage(reason) }
				: {
						reason: "possible_interception",
						message: connectFailureMessage("possible_interception"),
					};
		case "cancelled":
			// A peer that guessed the code wrong cancels to hide the guess.
			return {
				reason: "possible_interception",
				message: `Connection failed: the other side or the server cancelled after the code was used (possible interception). ${NEW_CODE}`,
			};
		case "denied": {
			const extra = message ? oneLine(message, 200) : "";
			return {
				reason: "denied",
				message: `Connection failed: the server refused to complete it (possible interception).${extra ? ` Reason given: ${extra}.` : ""} ${NEW_CODE}`,
			};
		}
		case "expired":
			// An open window expires; a joined one cannot.
			return {
				reason: "protocol_error",
				message: connectFailureMessage("protocol_error"),
			};
		default: {
			const unknown: never = reason;
			void unknown;
			return {
				reason: "protocol_error",
				message: connectFailureMessage("protocol_error"),
			};
		}
	}
}

type ReplyOutcome<T> =
	| { ok: true; frame: T }
	| { ok: false; code: string; message?: string };

type RunState =
	| "open"
	| "cancelling"
	| "started"
	| "responded"
	| "prompting"
	/** Group window: key confirmation done, the sealed data is exchanged. */
	| "data"
	| "accepted"
	| "finishing"
	| "ended";

interface Run {
	cancel(): Promise<boolean>;
	done: Promise<ConnectResult>;
}

/** Reads the account handle; any failure means "unknown". */
function readHandle(
	get: (() => string | undefined) | undefined,
): string | undefined {
	try {
		const h = get?.();
		return typeof h === "string" && h.length > 0 ? h : undefined;
	} catch {
		return undefined;
	}
}

/**
 * The name part of this device's connect codes: from the account handle
 * when known (so codes read like `alice#97-0958`), else from the device
 * display name (`connectNameFromDisplayName`).
 */
export function connectCodeName(
	handle: string | undefined,
	displayName: string,
	deviceId: string,
): string {
	if (handle) {
		const fromHandle = connectNameFromDisplayName(handle, deviceId);
		// The fallback name means nothing usable was left of the handle.
		if (fromHandle !== fallbackConnectName(deviceId)) return fromHandle;
	}
	return connectNameFromDisplayName(displayName, deviceId);
}

export function createConnector(options: ConnectorOptions): Connector {
	const { transport, contacts, deviceId } = options;
	const now = options.now ?? Date.now;
	const random = options.random ?? randomBytes;
	const replyTimeoutMs = options.replyTimeoutMs ?? DEFAULT_REPLY_TIMEOUT_MS;
	const lateReplyMs = options.lateReplyMs ?? DEFAULT_LATE_REPLY_MS;
	const exchangeGuardMs = options.exchangeGuardMs ?? DEFAULT_EXCHANGE_GUARD_MS;
	const confirmGuardMs = options.confirmGuardMs ?? DEFAULT_CONFIRM_GUARD_MS;
	const expiryGraceMs = options.expiryGraceMs ?? DEFAULT_EXPIRY_GRACE_MS;
	const maxOpenAttempts = Math.min(
		MAX_OPEN_ATTEMPTS,
		1 + Math.max(0, options.maxConflictRetries ?? MAX_OPEN_ATTEMPTS - 1),
	);
	const usedWindowIds = options.usedWindowIds ?? memoryUsedWindowIds(now);
	/** Routing codes with a cw_open / cw_join waiting for its (possibly late) answer. */
	const pendingRouting = new Set<string>();
	/** Windows of a run in progress, and windows whose run is about to start. */
	const activeRuns = new Set<string>();
	const starting = new Set<string>();

	const claimWindow = (windowId: string): boolean => {
		try {
			return usedWindowIds.claim(windowId, now() + REMEMBER_WINDOW_MS);
		} catch {
			return false; // fail closed: never risk a second run on a window id
		}
	};

	/** Own AD, or undefined when this device's identity cannot be encoded. */
	const encodeOwnAd = (): Uint8Array | undefined => {
		try {
			return encodeConnectAd({
				deviceId,
				signingPublicKey: options.publicKeys.signing,
				encryptionPublicKey: options.publicKeys.encryption,
				displayName: options.displayName,
			});
		} catch {
			return undefined;
		}
	};

	const safeHost = () => {
		try {
			return oneLine(options.serverHost(), 255);
		} catch {
			return "";
		}
	};

	// A cw_joined for a window of this instance without a run (the run ended
	// locally, or the cw_opened reply was lost or came too late): the owner
	// never runs CPace for it. Abort it so the typer is told at once.
	transport.subscribe((e) => {
		if (e.type !== "frame" || e.frame.t !== "cw_joined") return;
		const f = CwJoinedFrame.safeParse(e.frame);
		if (!f.success) return;
		const id = f.data.windowId;
		if (activeRuns.has(id) || starting.has(id)) return;
		transport.send({
			t: "cw_abort",
			windowId: id,
			reason: "possible_interception",
		});
	});

	/**
	 * Sends a routing-code request and waits for its reply or error. After a
	 * timeout or an abort the caller stops waiting, but a late reply within
	 * `lateReplyMs` is still answered with `cw_abort` (the window was opened or
	 * joined on the server and nobody runs it).
	 */
	function request<T extends { windowId: string }>(
		frame: { t: "cw_open" | "cw_join"; routingCode: string },
		replyType: "cw_opened" | "cw_join_ok",
		schema: { safeParse(v: unknown): { success: boolean; data?: T } },
		signal: AbortSignal | undefined,
	): Promise<ReplyOutcome<T>> {
		const ref = frame.routingCode;
		if (pendingRouting.has(ref)) {
			return Promise.resolve({ ok: false, code: "busy" });
		}
		pendingRouting.add(ref);
		return new Promise<ReplyOutcome<T>>((resolve) => {
			let answered = false;
			let closed = false;
			let lateTimer: ReturnType<typeof setTimeout> | undefined;
			const answer = (r: ReplyOutcome<T>) => {
				if (answered) return;
				answered = true;
				clearTimeout(timer);
				signal?.removeEventListener("abort", onAbort);
				resolve(r);
			};
			const close = () => {
				if (closed) return;
				closed = true;
				clearTimeout(timer);
				if (lateTimer !== undefined) clearTimeout(lateTimer);
				signal?.removeEventListener("abort", onAbort);
				unsubscribe();
				pendingRouting.delete(ref);
			};
			const giveUp = (code: string) => {
				if (answered) return;
				answer({ ok: false, code });
				lateTimer = setTimeout(close, boundedDelay(lateReplyMs));
			};
			const onAbort = () => giveUp("aborted");
			const unsubscribe = transport.subscribe((e) => {
				if (closed) return;
				if (e.type === "lost") {
					answer({ ok: false, code: "lost" });
					close();
				} else if (e.type === "error") {
					if (e.error.ref === ref) {
						answer({
							ok: false,
							code: e.error.code,
							...(e.error.message !== undefined
								? { message: e.error.message }
								: {}),
						});
						close();
					}
				} else if (
					e.type === "frame" &&
					e.frame.t === replyType &&
					e.frame.routingCode === ref
				) {
					const parsed = schema.safeParse(e.frame);
					const data = parsed.success ? parsed.data : undefined;
					if (data === undefined) {
						answer({ ok: false, code: "malformed" });
					} else if (answered) {
						// Late reply: nobody will run this window.
						transport.send({
							t: "cw_abort",
							windowId: data.windowId,
							reason: "possible_interception",
						});
					} else {
						starting.add(data.windowId);
						answer({ ok: true, frame: data });
					}
					close();
				}
			});
			const timer = setTimeout(
				() => giveUp("timeout"),
				boundedDelay(replyTimeoutMs),
			);
			if (signal) {
				if (signal.aborted) {
					answer({ ok: false, code: "aborted" });
					close();
					return;
				}
				signal.addEventListener("abort", onAbort, { once: true });
			}
			if (!transport.send(frame)) {
				answer({ ok: false, code: "not_sent" });
				close();
			}
		});
	}

	function requestFailure(
		code: string,
		message: string | undefined,
		role: ConnectRole,
	): { reason: ConnectFailure; message?: string } {
		switch (code) {
			case "rate_limited":
				return { reason: "rate_limited" };
			case "forbidden":
				return deniedWith(message);
			case "not_found":
				return { reason: "not_found" };
			case "invalid":
				// cw_join on an own window is `invalid`; a valid frame otherwise.
				return role === "typer"
					? { reason: "not_found" }
					: { reason: "protocol_error" };
			case "timeout":
				return {
					reason: "timeout",
					message:
						role === "typer"
							? `The server did not answer in time. If the other side reports a failed connection, ${NEW_CODE.toLowerCase()}`
							: "The server did not answer in time. Try again.",
				};
			case "aborted":
				return { reason: "cancelled" };
			case "lost":
				return { reason: "disconnected" };
			case "not_sent":
				return { reason: "not_connected" };
			case "busy":
				return {
					reason: "rate_limited",
					message: "A connect attempt with this code is already running.",
				};
			default:
				return { reason: "protocol_error" };
		}
	}

	/**
	 * One window, one run. Shared by both roles: frame routing by window id,
	 * guard timers, aborts, the user's confirmation and the final pinning.
	 */
	function startRun(init: {
		role: ConnectRole;
		windowId: string;
		routingCode: string;
		secret: string;
		ownAd: Uint8Array;
		prompter: ConnectPrompter;
		signal?: AbortSignal;
		/** Owner: expiry of the open window (server time). */
		expiresAt?: number;
		/** Typer: owner device id from cw_join_ok. */
		ownerDeviceId?: string;
		/** Server-attested handle from the join frame, if any. */
		attestedHandle?: string;
		/** Typer: who supplied the code. */
		codeFrom?: "user" | "agent";
		/** A group connect window: its group. */
		groupId?: string;
	}): Run {
		const { role, windowId, routingCode, prompter, ownAd } = init;
		const groupId = init.groupId;
		/** Owner of a group window: the joiner's key package. */
		let groupKeyPackage: Uint8Array | undefined;
		let groupName = "";
		const ciFor = (typer: string, owner: string) =>
			groupId === undefined
				? connectCi(routingCode, typer, owner)
				: groupConnectCi(routingCode, typer, owner, groupId);
		let secret = init.secret;
		let state: RunState = role === "owner" ? "open" : "started";
		let initiator: CpaceInitiator | undefined;
		let responder: CpaceResponder | undefined;
		let peerCiDeviceId = init.ownerDeviceId;
		let peer: VerifiedPeer | undefined;
		let attestedHandle = init.attestedHandle;
		let localNameAnswer: string | undefined;
		/** Owner cancel of the open window: whether the cw_abort went out on this connection. */
		let cancelSent = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const cancelWaiters = new Set<(confirmed: boolean) => void>();
		/** Aborted when the run ends or the user cancels: open prompts are withdrawn. */
		const prompts = new AbortController();
		const withdrawn = new Promise<void>((r) =>
			prompts.signal.addEventListener("abort", () => r(), { once: true }),
		);
		let resolveDone: (r: ConnectResult) => void = () => {};
		const done = new Promise<ConnectResult>((r) => {
			resolveDone = r;
		});
		activeRuns.add(windowId);
		starting.delete(windowId);

		const setTimer = (ms: number, fn: () => void) => {
			if (timer !== undefined) clearTimeout(timer);
			timer = setTimeout(fn, boundedDelay(ms));
		};
		const end = (result: ConnectResult) => {
			if (state === "ended") return;
			state = "ended";
			secret = "";
			initiator = undefined;
			responder = undefined;
			if (timer !== undefined) clearTimeout(timer);
			unsubscribe();
			activeRuns.delete(windowId);
			init.signal?.removeEventListener("abort", onSignal);
			prompts.abort();
			resolveDone(result);
			for (const w of [...cancelWaiters]) w(true);
			cancelWaiters.clear();
			if (result.ok) {
				try {
					options.onConnected?.(result);
				} catch {
					// a listener never breaks the flow
				}
			}
		};
		const fail = (reason: ConnectFailure, message?: string) =>
			end({
				ok: false,
				role,
				reason,
				message: message ?? connectFailureMessage(reason),
			});
		/** Ends the run here and tells the server (and through it the peer). */
		const abort = (
			wire: "possible_interception" | "cancelled",
			reason: ConnectFailure,
			message?: string,
		) => {
			transport.send({ t: "cw_abort", windowId, reason: wire });
			fail(reason, message);
		};
		const interception = () =>
			abort("possible_interception", "possible_interception");

		/** Local guards: never `cancelled` on the wire (see the header). */
		const guard = (ms: number) =>
			setTimer(ms, () => {
				if (
					state === "started" ||
					state === "responded" ||
					state === "prompting" ||
					state === "data" ||
					state === "accepted"
				) {
					abort("possible_interception", "timeout");
				}
			});

		const sendCancel = () => {
			cancelSent = transport.send({
				t: "cw_abort",
				windowId,
				reason: "cancelled",
			});
		};

		const ask = async <K extends ConnectPromptKind>(
			request: Extract<ConnectPromptRequest, { kind: K }>,
		): Promise<ConnectPromptResponse<K>> => {
			const dismissed = { kind: request.kind, dismissed: true } as const;
			if (prompts.signal.aborted) return dismissed;
			try {
				const answer = prompter.askConnect(request, {
					signal: prompts.signal,
				}) as Promise<ConnectPromptResponse<K>>;
				return await Promise.race([answer, withdrawn.then(() => dismissed)]);
			} catch {
				return dismissed;
			}
		};

		const shownHandle = () =>
			attestedHandle === undefined
				? undefined
				: oneLine(
						`${attestedHandle}@${safeHost()}`,
						MAX_PROMPT_DISPLAY_LENGTH * 2,
					);

		const promptPeer = (p: VerifiedPeer): ConnectPromptPeer => {
			const existing = contacts.get(p.deviceId);
			const handle = shownHandle();
			return {
				deviceId: p.deviceId,
				keysVerified: true,
				displayName: oneLine(p.displayName, MAX_PROMPT_DISPLAY_LENGTH),
				...(handle !== undefined ? { serverAttestedHandle: handle } : {}),
				serverHost: safeHost(),
				...(existing && existing.status !== "removed"
					? {
							existing: {
								localName: oneLine(existing.localName, MAX_LOCAL_NAME),
								status: existing.status,
							},
						}
					: {}),
			};
		};

		/** After a verified PAKE run: ask the user, then accept or reject. */
		const confirmPeer = async (p: VerifiedPeer) => {
			peer = p;
			state = "prompting";
			let shown: ConnectPromptPeer;
			try {
				shown = promptPeer(p);
			} catch {
				return abort("possible_interception", "protocol_error");
			}
			const name = `"${escapeName(shown.displayName)}"`;
			const fromAgent = role === "typer" && init.codeFrom === "agent";
			const lines = [
				fromAgent
					? "The code was provided by the agent (not typed by you in a dialog). If you did not give the agent this code yourself, Reject: someone may have planted it."
					: "",
				role === "typer"
					? `The device that opened the code ${routingCode} proved it knows the code.`
					: `The device that typed your code ${routingCode} proved it knows the code.`,
				`Verified device: ${p.deviceId} (its keys were checked with the code). It calls itself ${name}; the name is chosen by that device.`,
				shown.serverAttestedHandle !== undefined
					? `The server ${shown.serverHost} says it belongs to the account ${shown.serverAttestedHandle}; the code does not verify this.`
					: `Server: ${shown.serverHost}.`,
				shown.existing
					? `This device is already in your contacts as "${escapeName(shown.existing.localName)}" (${shown.existing.status}); accepting re-pins its keys.`
					: "",
				"Accept only if this is the person or device you are connecting with right now.",
			].filter((l) => l !== "");
			// Prefer the server-attested handle over the name the peer chose
			// for itself; either way the user confirms or types the name.
			const suggestedLocalName =
				attestedHandle !== undefined
					? oneLine(attestedHandle, MAX_LOCAL_NAME)
					: oneLine(shown.displayName, MAX_LOCAL_NAME);
			const answer = await ask<"connect_confirm">({
				kind: "connect_confirm",
				role,
				peer: shown,
				...(role === "typer"
					? { codeFrom: init.codeFrom ?? ("user" as const) }
					: {}),
				summary: lines.join(" "),
				suggestedLocalName,
				options: CONNECT_CONFIRM_OPTIONS,
			});
			if (state !== "prompting") return; // the run ended meanwhile
			if (
				answer.kind !== "connect_confirm" ||
				"dismissed" in answer ||
				answer.choice !== "accept"
			) {
				transport.send({ t: "cw_reject", windowId });
				fail(
					"rejected",
					"You did not confirm the other device; nothing was connected.",
				);
				return;
			}
			localNameAnswer = answer.localName;
			state = "accepted";
			if (!transport.send({ t: "cw_accept", windowId })) {
				fail("disconnected");
			}
		};

		const finishDone = async (frame: CwDoneFrame) => {
			const p = peer;
			if (!p) return interception();
			if (frame.peerDeviceId !== p.deviceId) {
				// The server created a contact with another device than the one
				// the code verified: do not pin anything. The window is used on
				// the server, so there is nothing left to abort.
				fail("possible_interception");
				return;
			}
			state = "finishing";
			if (timer !== undefined) clearTimeout(timer);
			const warnings: string[] = [];
			const localName =
				localNameAnswer === undefined || localNameAnswer.trim() === ""
					? undefined
					: cleanConnectName(localNameAnswer);
			if (
				localNameAnswer !== undefined &&
				localNameAnswer.trim() !== "" &&
				localName === undefined
			) {
				warnings.push("The local name was not valid and was not saved.");
			}
			const peerHandle = frame.peerHandle;
			if (
				attestedHandle !== undefined &&
				peerHandle !== undefined &&
				peerHandle !== attestedHandle
			) {
				warnings.push(
					`The server reported two different accounts for this device (${attestedHandle}, then ${peerHandle}); neither is verified by the code.`,
				);
			}
			const serverHost = frame.serverHost ?? safeHost();
			// The server-attested handle, stored with its source (the code does
			// not verify it). Two different reports: keep none.
			const handle =
				attestedHandle !== undefined &&
				peerHandle !== undefined &&
				peerHandle !== attestedHandle
					? undefined
					: (peerHandle ?? attestedHandle);
			const handleOk =
				handle !== undefined &&
				AccountHandle.safeParse(handle).success &&
				ServerHost.safeParse(serverHost).success;
			let contact: Contact;
			try {
				// pinVerified clears an own-device label of an earlier connect in
				// the same transaction (a re-pin is confirmed again below).
				contact = contacts.pinVerified({
					deviceId: p.deviceId,
					signingPublicKey: p.signingPublicKey,
					encryptionPublicKey: p.encryptionPublicKey,
					...(localName !== undefined ? { localName } : {}),
					serverDisplayName: p.displayName,
					sameAccountHint: frame.sameAccountHint,
					...(handleOk && handle !== undefined
						? {
								handle: {
									handle,
									host: serverHost,
									source: "server-attested" as const,
								},
							}
						: {}),
				});
			} catch {
				fail("protocol_error", "The verified contact could not be saved.");
				return;
			}
			let ownDevice = false;
			try {
				if (frame.sameAccountHint) {
					const shown = promptPeer(p);
					const answer = await ask<"connect_own_device">({
						kind: "connect_own_device",
						peer: shown,
						summary: `The server says device ${p.deviceId} ("${escapeName(shown.displayName)}") belongs to your own account. This is only a hint from the server. Is it one of your own devices? Own devices can get looser permissions, so answer yes only if you connected it yourself.`,
						suggestedLabels: SUGGESTED_LABELS,
						options: CONNECT_OWN_DEVICE_OPTIONS,
					});
					if (
						answer.kind === "connect_own_device" &&
						!("dismissed" in answer) &&
						answer.choice === "own_device"
					) {
						const label = cleanConnectName(answer.label);
						if (label === undefined) {
							warnings.push(
								"No valid device label was given; the device was not marked as your own.",
							);
						} else {
							contact = contacts.confirmOwnDevice(p.deviceId, label);
							ownDevice = true;
						}
					}
				}
			} catch {
				ownDevice = false;
				warnings.push(
					"The own-device label could not be saved; the device was not marked as your own.",
				);
				try {
					contact = contacts.get(p.deviceId) ?? contact;
				} catch {
					// keep the pinned contact as returned by pinVerified
				}
			}
			end({
				ok: true,
				role,
				contact,
				peer: p,
				sameAccountHint: frame.sameAccountHint,
				ownDevice,
				...(peerHandle !== undefined ? { peerHandle } : {}),
				serverHost,
				warnings,
			});
		};

		const hooks = options.groupWindows;
		const dataAad = (direction: "owner" | "typer") =>
			groupConnectDataAad(windowId, groupId ?? "", direction);

		/** Owner of a group window: sends the sealed invitation. */
		const sendInvitation = async (p: VerifiedPeer) => {
			peer = p;
			state = "data";
			if (!hooks || groupId === undefined) return interception();
			let data: Uint8Array;
			try {
				data = await hooks.seal(
					p.encryptionPublicKey,
					hooks.invitation(groupId),
					dataAad("owner"),
				);
			} catch {
				return abort("possible_interception", "protocol_error");
			}
			if (state !== "data") return;
			if (!transport.send({ t: "cw_data", windowId, data }))
				fail("disconnected");
		};

		/** The other side's sealed data of a group window. */
		const onData = async (frame: CwDataRelayedFrame) => {
			const p = peer;
			if (!hooks || groupId === undefined || !p) return interception();
			let plain: Uint8Array;
			try {
				plain = await hooks.open(
					p.encryptionPublicKey,
					frame.data,
					dataAad(role === "owner" ? "typer" : "owner"),
				);
			} catch {
				return interception();
			}
			if (state !== "data") return;
			let decoded: unknown;
			try {
				decoded = decodeCanonical(plain);
			} catch {
				return interception();
			}
			if (role === "owner") {
				const join = GroupConnectJoin.safeParse(decoded);
				if (!join.success || join.data.groupId !== groupId)
					return interception();
				groupKeyPackage = join.data.keyPackage;
				state = "accepted";
				if (!transport.send({ t: "cw_accept", windowId })) fail("disconnected");
				return;
			}
			const invite = GroupConnectInvite.safeParse(decoded);
			if (!invite.success || invite.data.groupId !== groupId) {
				return interception();
			}
			groupName = invite.data.groupName;
			state = "prompting";
			let shown: ConnectPromptPeer;
			try {
				shown = promptPeer(p);
			} catch {
				return abort("possible_interception", "protocol_error");
			}
			const others = invite.data.memberCount;
			const answer = await ask<"connect_confirm">({
				kind: "connect_confirm",
				role,
				peer: shown,
				codeFrom: init.codeFrom ?? ("user" as const),
				summary: [
					`The device that opened the code ${routingCode} proved it knows the code and invites this device to the group "${escapeName(oneLine(groupName, MAX_PROMPT_DISPLAY_LENGTH))}" (${others} ${others === 1 ? "member" : "members"}).`,
					`Inviting device: ${p.deviceId}, it calls itself "${escapeName(shown.displayName)}".`,
					init.codeFrom === "agent"
						? "The code came from the agent, not from you: join only if you expected this invitation."
						: "",
					"Join only if you expected this invitation. Being in the group does not make its members your contacts.",
				]
					.filter((l) => l !== "")
					.join(" "),
				suggestedLocalName: "",
				options: CONNECT_CONFIRM_OPTIONS,
			});
			if (state !== "prompting") return;
			if (
				answer.kind !== "connect_confirm" ||
				"dismissed" in answer ||
				answer.choice !== "accept"
			) {
				transport.send({ t: "cw_reject", windowId });
				fail("rejected", "You did not join the group.");
				return;
			}
			let data: Uint8Array;
			try {
				const keyPackage = hooks.keyPackage(invite.data, p.deviceId);
				data = await hooks.seal(
					p.encryptionPublicKey,
					encodeCanonical({ groupId, keyPackage }),
					dataAad("typer"),
				);
			} catch {
				return abort("possible_interception", "protocol_error");
			}
			if (state !== "prompting") return;
			state = "accepted";
			if (
				!transport.send({ t: "cw_data", windowId, data }) ||
				!transport.send({ t: "cw_accept", windowId })
			) {
				fail("disconnected");
			}
		};

		/** cw_done of a group window: no contact; the owner adds the device. */
		const finishGroup = async (frame: CwDoneFrame) => {
			const p = peer;
			if (!p || groupId === undefined) return interception();
			if (frame.peerDeviceId !== p.deviceId) {
				fail("possible_interception");
				return;
			}
			state = "finishing";
			if (timer !== undefined) clearTimeout(timer);
			const warnings: string[] = [];
			if (role === "owner") {
				try {
					if (!hooks || !groupKeyPackage) throw new Error("no key package");
					await hooks.add(groupId, p, groupKeyPackage);
				} catch (error) {
					warnings.push(
						`The device could not be added to the group: ${(error as Error).message}`,
					);
				}
			}
			end({
				ok: true,
				role,
				group: { groupId, name: groupName },
				peer: p,
				serverHost: frame.serverHost ?? safeHost(),
				warnings,
			});
		};

		const onJoined = (frame: CwJoinedFrame) => {
			if (frame.typerDeviceId === deviceId) return interception();
			peerCiDeviceId = frame.typerDeviceId;
			if (frame.typerHandle !== undefined) attestedHandle = frame.typerHandle;
			state = "responded";
			guard(exchangeGuardMs);
			const password = connectSecretToPassword(secret);
			secret = "";
			try {
				responder = cpaceResponder(
					{
						password,
						sid: connectSid(windowId),
						ci: ciFor(frame.typerDeviceId, deviceId),
						ad: ownAd,
					},
					frame.msgA,
				);
			} catch {
				return interception();
			} finally {
				password.fill(0);
			}
			if (
				!transport.send({
					t: "cw_respond",
					windowId,
					msgB: responder.message,
					tagB: responder.confirmationTag,
				})
			) {
				fail("disconnected");
			}
		};

		const onConfirmed = (frame: CwConfirmedFrame) => {
			const r = responder?.verify(frame.tagA);
			responder = undefined;
			if (!r?.ok || peerCiDeviceId === undefined) {
				return abort(
					"possible_interception",
					"possible_interception",
					`Connection failed: the other device could not prove it knows the code (a wrong code or possible interception). Check the code with the other person. ${NEW_CODE}`,
				);
			}
			const check = checkPeerConnectAd(r.peerAd, ownAd, peerCiDeviceId);
			if (!check.ok) return interception();
			guard(confirmGuardMs);
			if (groupId !== undefined) void sendInvitation(check.peer);
			else void confirmPeer(check.peer);
		};

		const onResponded = (frame: CwRespondedFrame) => {
			const ini = initiator;
			initiator = undefined;
			if (!ini || peerCiDeviceId === undefined) return interception();
			const r = ini.receive(frame.msgB, frame.tagB);
			if (!r.ok) {
				// Tb did not verify: a wrong code or an attack. Ta is never sent.
				return abort("possible_interception", "wrong_code_or_interception");
			}
			const check = checkPeerConnectAd(r.peerAd, ownAd, peerCiDeviceId);
			if (!check.ok) return interception();
			if (
				!transport.send({ t: "cw_confirm", windowId, tagA: r.confirmationTag })
			) {
				return fail("disconnected");
			}
			guard(confirmGuardMs);
			if (groupId !== undefined) {
				// Group window: the owner's sealed invitation comes next.
				peer = check.peer;
				state = "data";
			} else {
				void confirmPeer(check.peer);
			}
		};

		const onFailed = (raw: RawFrame) => {
			const f = CwFailedFrame.safeParse(raw);
			if (state === "cancelling") return fail("cancelled");
			if (!f.success) return interception();
			const { reason, message } = f.data;
			if (state === "open") {
				// Nobody joined as far as this device knows.
				if (reason === "expired") return fail("expired");
				// Only this device (another instance of it) can cancel an open window.
				if (reason === "cancelled") return fail("cancelled");
			}
			const m = failureAfterJoin(
				reason,
				message,
				state === "prompting" || state === "accepted",
			);
			fail(m.reason, m.message);
		};

		const onFrame = (raw: RawFrame) => {
			if (raw.windowId !== windowId || state === "ended") return;
			if (state === "finishing") return; // cw_done seen; nothing can change it
			if (raw.t === "cw_failed") return onFailed(raw);
			if (state === "cancelling") {
				// Someone joined before the cancel reached the server: never run
				// CPace for it; repeat the abort (the run fails for both).
				if (raw.t === "cw_joined") sendCancel();
				return;
			}
			const expect = (
				ok: boolean,
				parse: () => { success: boolean },
			): boolean => {
				if (!ok || !parse().success) {
					interception();
					return false;
				}
				return true;
			};
			switch (raw.t) {
				case "cw_joined": {
					const f = CwJoinedFrame.safeParse(raw);
					if (expect(role === "owner" && state === "open", () => f) && f.data) {
						onJoined(f.data);
					}
					return;
				}
				case "cw_confirmed": {
					const f = CwConfirmedFrame.safeParse(raw);
					if (
						expect(role === "owner" && state === "responded", () => f) &&
						f.data
					) {
						onConfirmed(f.data);
					}
					return;
				}
				case "cw_responded": {
					const f = CwRespondedFrame.safeParse(raw);
					if (
						expect(role === "typer" && state === "started", () => f) &&
						f.data
					) {
						onResponded(f.data);
					}
					return;
				}
				case "cw_done": {
					const f = CwDoneFrame.safeParse(raw);
					// cw_done before this side accepted means the server connected
					// without our user's consent: never pin.
					if (expect(state === "accepted", () => f) && f.data) {
						if (groupId !== undefined) void finishGroup(f.data);
						else void finishDone(f.data);
					}
					return;
				}
				case "cw_data_relayed": {
					const f = CwDataRelayedFrame.safeParse(raw);
					if (
						expect(groupId !== undefined && state === "data", () => f) &&
						f.data
					) {
						void onData(f.data);
					}
					return;
				}
				default:
					return interception();
			}
		};

		const unsubscribe = transport.subscribe((e) => {
			if (state === "ended") return;
			if (e.type === "lost") {
				// An open window survives a reconnect of its instance; a run does not.
				if (state === "cancelling") cancelSent = false;
				else if (state !== "open" && state !== "finishing") {
					fail("disconnected");
				}
			} else if (e.type === "ready") {
				// A cancel that could not be sent is sent before anybody can join
				// (joins are refused while the opening instance is offline).
				if (state === "cancelling" && !cancelSent) sendCancel();
			} else if (e.type === "error") {
				if (e.error.ref !== windowId) return;
				if (state === "cancelling") {
					// The window is not open any more (expired, used or failed).
					fail("cancelled");
				} else if (state !== "finishing") {
					// The server refused a frame of this run; an `error` does not
					// end the run on the server, so abort it for both sides.
					abort("possible_interception", "protocol_error");
				}
			} else {
				onFrame(e.frame);
			}
		});

		const cancel = (): Promise<boolean> => {
			if (state === "ended") return Promise.resolve(true);
			if (state === "finishing") {
				// Keys are pinned; only an open own-device question is withdrawn.
				prompts.abort();
				return done.then(() => true);
			}
			if (state === "open" || state === "cancelling") {
				if (state === "open") {
					state = "cancelling";
					setTimer(expiryDelay(), () => fail("cancelled"));
				}
				if (!cancelSent) sendCancel();
				return new Promise<boolean>((resolve) => {
					const waiter = (confirmed: boolean) => {
						clearTimeout(t);
						cancelWaiters.delete(waiter);
						resolve(confirmed);
					};
					const t = setTimeout(
						() => waiter(false),
						boundedDelay(replyTimeoutMs),
					);
					cancelWaiters.add(waiter);
				});
			}
			// A run in progress: this user's own cancel ends it here at once
			// (plain "cancelled"); the peer sees the interception warning.
			abort("cancelled", "cancelled");
			return Promise.resolve(true);
		};

		const onSignal = () => {
			void cancel();
		};

		const openedAt = now();
		/** Local bound on the open window: the server's expiry, at most the TTL. */
		const expiryDelay = () =>
			Math.min(init.expiresAt ?? openedAt, openedAt + CONNECT_WINDOW_TTL_MS) -
			now() +
			expiryGraceMs;

		if (role === "owner") {
			setTimer(expiryDelay(), () => {
				if (state === "open") abort("possible_interception", "expired");
			});
		} else {
			guard(exchangeGuardMs);
			const password = connectSecretToPassword(secret);
			secret = "";
			try {
				initiator = cpaceInitiator({
					password,
					sid: connectSid(windowId),
					ci: ciFor(deviceId, init.ownerDeviceId ?? ""),
					ad: ownAd,
				});
			} catch {
				queueMicrotask(() => interception());
			} finally {
				password.fill(0);
			}
			if (initiator) {
				const msgA = initiator.message;
				if (!transport.send({ t: "cw_start", windowId, msgA })) {
					queueMicrotask(() => fail("disconnected"));
				}
			}
		}

		if (init.signal) {
			if (init.signal.aborted) queueMicrotask(onSignal);
			else init.signal.addEventListener("abort", onSignal, { once: true });
		}

		return { cancel, done };
	}

	return {
		async openWindow(opts = {}) {
			const prompter = opts.prompter ?? options.prompter;
			if (!prompter?.canPrompt()) throw new ConnectError("needs_interactive");
			if (!transport.connected()) throw new ConnectError("not_connected");
			if (opts.signal?.aborted) throw new ConnectError("cancelled");
			if (opts.groupId !== undefined && !options.groupWindows) {
				throw new ConnectError(
					"protocol_error",
					"group codes are not available",
				);
			}
			const ownAd = encodeOwnAd();
			if (!ownAd) throw new ConnectError("protocol_error", INVALID_IDENTITY);
			const name = connectCodeName(
				readHandle(options.accountHandle),
				options.displayName,
				deviceId,
			);
			let code = generateConnectCode(name, random);
			const secret = code.secret;
			for (let attempt = 1; ; attempt++) {
				const reply = await request(
					{
						t: "cw_open",
						routingCode: code.routingCode,
						...(opts.groupId !== undefined ? { groupId: opts.groupId } : {}),
					},
					"cw_opened",
					CwOpenedFrame,
					opts.signal,
				);
				if (reply.ok) {
					const opened = reply.frame;
					if (!claimWindow(opened.windowId)) {
						starting.delete(opened.windowId);
						transport.send({
							t: "cw_abort",
							windowId: opened.windowId,
							reason: "possible_interception",
						});
						throw new ConnectError("protocol_error");
					}
					const run = startRun({
						role: "owner",
						windowId: opened.windowId,
						routingCode: opened.routingCode,
						secret,
						ownAd,
						prompter,
						expiresAt: opened.expiresAt,
						...(opts.groupId !== undefined ? { groupId: opts.groupId } : {}),
						...(opts.signal ? { signal: opts.signal } : {}),
					});
					return {
						code: formatConnectCode({
							routingCode: opened.routingCode,
							secret,
						}),
						routingCode: opened.routingCode,
						windowId: opened.windowId,
						expiresAt: opened.expiresAt,
						cancel: run.cancel,
						done: run.done,
					};
				}
				const conflict = reply.code === "conflict" || reply.code === "busy";
				if (conflict && attempt < maxOpenAttempts) {
					// Same secret, new routing digits.
					code = { ...generateConnectCode(name, random), secret };
					continue;
				}
				if (conflict) {
					throw new ConnectError(
						"rate_limited",
						"No free connect code was found. Try again in a few minutes.",
					);
				}
				const f = requestFailure(reply.code, reply.message, "owner");
				throw new ConnectError(f.reason, f.message);
			}
		},

		async connectWithCode(input, opts = {}) {
			const fail = (
				reason: ConnectFailure,
				message?: string,
			): ConnectResult => ({
				ok: false,
				role: "typer",
				reason,
				message: message ?? connectFailureMessage(reason),
			});
			const code = parseConnectCode(input);
			if (!code) return fail("invalid_code");
			const prompter = opts.prompter ?? options.prompter;
			if (!prompter?.canPrompt()) return fail("needs_interactive");
			if (!transport.connected()) return fail("not_connected");
			if (opts.signal?.aborted) return fail("cancelled");
			const ownAd = encodeOwnAd();
			if (!ownAd) return fail("protocol_error", INVALID_IDENTITY);
			const reply = await request(
				{ t: "cw_join", routingCode: code.routingCode },
				"cw_join_ok",
				CwJoinOkFrame,
				opts.signal,
			);
			if (!reply.ok) {
				const f = requestFailure(reply.code, reply.message, "typer");
				return fail(f.reason, f.message);
			}
			const joined = reply.frame;
			starting.delete(joined.windowId);
			if (joined.ownerDeviceId === deviceId || !claimWindow(joined.windowId)) {
				transport.send({
					t: "cw_abort",
					windowId: joined.windowId,
					reason: "possible_interception",
				});
				return fail("possible_interception");
			}
			if (opts.signal?.aborted) {
				// Cancelled while the join was under way: the window is joined.
				transport.send({
					t: "cw_abort",
					windowId: joined.windowId,
					reason: "cancelled",
				});
				return fail("cancelled");
			}
			if (joined.groupId !== undefined && !options.groupWindows) {
				transport.send({
					t: "cw_abort",
					windowId: joined.windowId,
					reason: "cancelled",
				});
				return fail(
					"protocol_error",
					"This is a group code; group codes are not available here.",
				);
			}
			const handle = joined.ownerHandle;
			const run = startRun({
				role: "typer",
				windowId: joined.windowId,
				routingCode: joined.routingCode,
				secret: code.secret,
				ownAd,
				prompter,
				ownerDeviceId: joined.ownerDeviceId,
				...(handle !== undefined ? { attestedHandle: handle } : {}),
				...(opts.codeFrom ? { codeFrom: opts.codeFrom } : {}),
				...(opts.signal ? { signal: opts.signal } : {}),
				...(joined.groupId !== undefined ? { groupId: joined.groupId } : {}),
			});
			return run.done;
		},
	};
}
