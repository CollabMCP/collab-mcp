// WebSocket connection to the relay server (spec/transport.md sections 2-5):
// hello/challenge/auth handshake, ping/pong, reconnect with exponential
// backoff and jitter, token refresh before every (re)connect, close codes.
// Uses the global WebSocket (Node 22+, Bun).

import type { DeviceKeys } from "@collabmcp/crypto";
import {
	ChallengeFrame,
	CLOSE_CODES,
	CONNECT_PATH,
	decodeFrame,
	type ErrorFrame,
	encodeFrame,
	MAX_FRAME_BYTES,
	type OutgoingFrame,
	PING_INTERVAL_MS,
	type RawFrame,
	type SentFrame,
	ServerFrame,
	SUPPORTED_PROTOCOL_VERSIONS,
	signConnectChallenge,
	WelcomeFrame,
} from "@collabmcp/protocol";
import { errorText } from "../auth/discovery.ts";
import { AuthError } from "../auth/errors.ts";
import type { TokenManager } from "../auth/tokens.ts";
import { NetError } from "./errors.ts";

export type ConnectionState =
	| "idle"
	| "connecting"
	| "connected"
	| "reconnecting"
	| "stopped";

/** Why a connection stopped for good. */
export type StopReason =
	/** `stop()` was called. */
	| "closed"
	/** The refresh token was rejected or no login: log in again. */
	| "login_required"
	/** The server rejected the token or device twice in a row (4401). */
	| "unauthorized"
	/** Device revoked or account suspended (4403). */
	| "forbidden"
	/** A newer connection of the same instance replaced this one (4409). */
	| "replaced"
	/** No common protocol version (4426): the client must be upgraded. */
	| "unsupported_version"
	/** The challenge named another server than the configured one. */
	| "server_mismatch"
	/** No server or account configured. */
	| "not_configured"
	/** The device keys cannot sign (wiped when their session was closed). */
	| "keys_unavailable";

export const STOP_MESSAGES: Record<StopReason, string> = {
	closed: "disconnected",
	login_required: "the login expired or was revoked: please log in again",
	unauthorized:
		"the server rejected this device's credentials: log in again or re-register the device",
	forbidden: "this device was revoked or the account is suspended",
	replaced: "another connection of this session replaced this one",
	unsupported_version:
		"the server does not support this client's protocol version: please upgrade the client",
	server_mismatch: "the server identified itself with an unexpected address",
	not_configured: "no server configured: log in first",
	keys_unavailable: "this device's keys are no longer available",
};

export type ConnectionEvent =
	| { type: "state"; state: ConnectionState; stopReason?: StopReason }
	| { type: "welcome"; pending: number; version: number }
	| { type: "error"; error: ErrorFrame }
	| { type: "frame"; frame: RawFrame }
	| { type: "warning"; message: string };

export interface BackoffOptions {
	initialMs: number;
	maxMs: number;
}

export const DEFAULT_BACKOFF: BackoffOptions = {
	initialMs: 500,
	maxMs: 30_000,
};
export const DEFAULT_SEND_TIMEOUT_MS = 30_000;
/**
 * Bounds of the queue of `deliver` frames waiting for `onDeliver`. Frames
 * beyond them are dropped without an ack; once the queue has drained the
 * connection is re-established so the server delivers them again (the
 * WebSocket API cannot pause reading, so this is the backpressure).
 */
export const MAX_QUEUED_DELIVERIES = 64;
export const MAX_QUEUED_DELIVERY_BYTES = 16 * 1024 * 1024;
export const DEFAULT_HANDSHAKE_TIMEOUT_MS = 20_000;

export interface ConnectionOptions {
	serverUrl: string;
	deviceId: string;
	keys: DeviceKeys;
	instanceId: string;
	interactive: boolean;
	tokens: TokenManager;
	/** Expected `serverId` in the challenge; default `serverUrl`. */
	expectedServerId?: string;
	/**
	 * Called for every `deliver` frame, one at a time in arrival order. The
	 * callback acks (or not) through `ack`.
	 */
	onDeliver: (envelope: Uint8Array) => Promise<void>;
	/**
	 * Called for every `group_item` frame (not yet validated), in the same queue
	 * and order as `deliver` frames. The callback acks (or not). Without it,
	 * group items are emitted as `frame` events.
	 */
	onGroupItem?: (frame: RawFrame) => Promise<void>;
	pingIntervalMs?: number;
	/** Drop the connection when nothing arrives this long after a ping. */
	pongTimeoutMs?: number;
	handshakeTimeoutMs?: number;
	sendTimeoutMs?: number;
	backoff?: BackoffOptions;
	/** Delivery queue bounds (tests); defaults MAX_QUEUED_DELIVERIES / _BYTES. */
	maxQueuedDeliveries?: number;
	maxQueuedDeliveryBytes?: number;
	/** Injected WebSocket constructor (tests); default the global one. */
	WebSocket?: typeof WebSocket;
	random?: () => number;
}

export interface Connection {
	readonly state: ConnectionState;
	readonly stopReason: StopReason | undefined;
	/** Starts connecting (no-op when already running). */
	start(): void;
	/** Closes the connection and stops reconnecting. */
	stop(): void;
	/** Resolves when connected; rejects when stopped or after the timeout. */
	waitConnected(timeoutMs?: number): Promise<void>;
	/**
	 * Sends an envelope and resolves with the server's `sent` frame. Durable
	 * sends wait for a connection and are re-sent after a reconnect (the
	 * server treats a resend of a stored item as idempotent); live-only sends
	 * fail with `not_connected` / `connection_lost` instead. Rejects with
	 * NetError `send_failed` (protocolCode from the error frame), `send_timeout`
	 * or `stopped`.
	 */
	send(
		envelope: Uint8Array,
		ref: string,
		options: { resendOnReconnect: boolean },
	): Promise<SentFrame>;
	/** Best effort; an unacked item is delivered again on the next connect. */
	ack(from: string, itemId: string): void;
	/** Sends a raw frame of another feature (connect windows, ...). */
	sendFrame(frame: OutgoingFrame): boolean;
	subscribe(listener: (event: ConnectionEvent) => void): () => void;
}

interface PendingSend {
	envelope: Uint8Array;
	ref: string;
	resend: boolean;
	written: boolean;
	resolve: (f: SentFrame) => void;
	reject: (e: Error) => void;
	timer: ReturnType<typeof setTimeout>;
}

const STOP_CODES: Record<number, StopReason> = {
	[CLOSE_CODES.forbidden]: "forbidden",
	[CLOSE_CODES.replaced]: "replaced",
	[CLOSE_CODES.unsupportedVersion]: "unsupported_version",
};

function wsUrl(serverUrl: string): string {
	const url = new URL(`${serverUrl}${CONNECT_PATH}`);
	url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
	return url.href;
}

export function createConnection(options: ConnectionOptions): Connection {
	const WS = options.WebSocket ?? globalThis.WebSocket;
	if (typeof WS !== "function") {
		throw new NetError("invalid_argument", "no WebSocket implementation");
	}
	const pingIntervalMs = options.pingIntervalMs ?? PING_INTERVAL_MS;
	const pongTimeoutMs = options.pongTimeoutMs ?? 15_000;
	const handshakeTimeoutMs =
		options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
	const sendTimeoutMs = options.sendTimeoutMs ?? DEFAULT_SEND_TIMEOUT_MS;
	const backoff = options.backoff ?? DEFAULT_BACKOFF;
	const random = options.random ?? Math.random;
	const expectedServerId = (
		options.expectedServerId ?? options.serverUrl
	).replace(/\/+$/, "");

	let state: ConnectionState = "idle";
	let stopReason: StopReason | undefined;
	let ws: WebSocket | undefined;
	let attempt = 0;
	let consecutive401 = 0;
	let staleToken: string | undefined;
	let currentToken: string | undefined;
	let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
	let pingTimer: ReturnType<typeof setTimeout> | undefined;
	let pongTimer: ReturnType<typeof setTimeout> | undefined;
	let handshakeTimer: ReturnType<typeof setTimeout> | undefined;
	const pending = new Map<string, PendingSend>();
	const listeners = new Set<(e: ConnectionEvent) => void>();
	let deliverQueue: Promise<void> = Promise.resolve();
	const maxQueued = options.maxQueuedDeliveries ?? MAX_QUEUED_DELIVERIES;
	const maxQueuedBytes =
		options.maxQueuedDeliveryBytes ?? MAX_QUEUED_DELIVERY_BYTES;
	let queuedCount = 0;
	let queuedBytes = 0;
	/** Frames were dropped for a full queue: reconnect once it drained. */
	let overflowed = false;

	const emit = (event: ConnectionEvent) => {
		for (const l of listeners) {
			try {
				l(event);
			} catch {
				// Listeners never break the connection.
			}
		}
	};
	const setState = (s: ConnectionState) => {
		if (state === s) return;
		state = s;
		emit({
			type: "state",
			state: s,
			...(stopReason ? { stopReason } : {}),
		});
	};

	const clearTimers = () => {
		clearTimeout(pingTimer);
		clearTimeout(pongTimer);
		clearTimeout(handshakeTimer);
		pingTimer = pongTimer = handshakeTimer = undefined;
	};

	const rawSend = (frame: OutgoingFrame): boolean => {
		if (!ws || ws.readyState !== WS.OPEN) return false;
		try {
			ws.send(encodeFrame(frame));
		} catch {
			return false;
		}
		schedulePing();
		return true;
	};

	function schedulePing() {
		if (state !== "connected") return;
		clearTimeout(pingTimer);
		pingTimer = setTimeout(() => {
			// Keep a running pong deadline: later pings do not extend it.
			if (rawSend({ t: "ping" }) && pongTimer === undefined) {
				pongTimer = setTimeout(() => {
					pongTimer = undefined;
					emit({ type: "warning", message: "no pong: reconnecting" });
					drop(1006);
				}, pongTimeoutMs);
			}
		}, pingIntervalMs);
	}

	const failPending = (filter: (p: PendingSend) => boolean, error: Error) => {
		for (const [ref, p] of pending) {
			if (!filter(p)) continue;
			clearTimeout(p.timer);
			pending.delete(ref);
			p.reject(error);
		}
	};

	const flushPending = () => {
		for (const p of pending.values()) {
			if (p.written && !p.resend) continue;
			if (rawSend({ t: "send", envelope: p.envelope, ref: p.ref })) {
				p.written = true;
			}
		}
	};

	const stopFor = (reason: StopReason) => {
		stopReason = reason;
		clearTimeout(reconnectTimer);
		clearTimers();
		const socket = ws;
		ws = undefined;
		if (socket) {
			detach(socket);
			try {
				socket.close(CLOSE_CODES.normal);
			} catch {
				// already closed
			}
		}
		failPending(() => true, new NetError("stopped", STOP_MESSAGES[reason]));
		setState("stopped");
	};

	const scheduleReconnect = (immediate = false) => {
		if (state === "stopped") return;
		setState("reconnecting");
		const cap = Math.min(backoff.maxMs, backoff.initialMs * 2 ** attempt);
		// Full jitter, but never zero: at least a quarter of the cap.
		const delay = immediate ? 0 : cap / 4 + random() * (cap * 0.75);
		attempt = Math.min(attempt + 1, 30);
		clearTimeout(reconnectTimer);
		reconnectTimer = setTimeout(() => void open(), delay);
	};

	const onClose = (code: number) => {
		clearTimers();
		ws = undefined;
		// The next connection redelivers whatever was dropped for a full queue.
		overflowed = false;
		if (state === "stopped") return;
		// Live-only sends cannot be retried safely: the server may have pushed them.
		failPending((p) => !p.resend && p.written, new NetError("connection_lost"));
		for (const p of pending.values()) p.written = false;
		const stop = STOP_CODES[code];
		if (stop) {
			stopFor(stop);
			return;
		}
		if (code === CLOSE_CODES.unauthorized) {
			consecutive401 += 1;
			// The next attempt forces a refresh of the rejected token.
			staleToken = currentToken;
			if (consecutive401 >= 2) {
				stopFor("unauthorized");
				return;
			}
			scheduleReconnect(true);
			return;
		}
		scheduleReconnect();
	};

	const listenersOf = new WeakMap<WebSocket, () => void>();
	function detach(socket: WebSocket) {
		listenersOf.get(socket)?.();
	}

	function drop(code: number) {
		const socket = ws;
		if (!socket) return;
		detach(socket);
		try {
			socket.close(CLOSE_CODES.normal);
		} catch {
			// ignore
		}
		onClose(code);
	}

	/**
	 * Queues one delivery (a `deliver` or `group_item` frame) for its callback,
	 * one at a time in arrival order. Beyond the queue bounds it is dropped
	 * without an ack and the connection is re-established once the queue drained.
	 */
	const enqueue = (bytes: number, run: () => Promise<void>) => {
		if (queuedCount >= maxQueued || queuedBytes + bytes > maxQueuedBytes) {
			// Not acked: the server keeps it and delivers it again.
			if (!overflowed) {
				emit({
					type: "warning",
					message: "delivery queue full: items will be delivered again",
				});
			}
			overflowed = true;
			return;
		}
		queuedCount += 1;
		queuedBytes += bytes;
		deliverQueue = deliverQueue
			.then(run)
			.catch((error) =>
				emit({
					type: "warning",
					message: `delivery handling failed: ${errorText(error)}`,
				}),
			)
			.finally(() => {
				queuedCount -= 1;
				queuedBytes -= bytes;
				if (queuedCount === 0 && overflowed) {
					overflowed = false;
					// Reconnect so the server delivers the dropped items again.
					if (state === "connected") drop(1000);
				}
			});
	};

	const onFrame = (socket: WebSocket, data: unknown) => {
		if (!(data instanceof ArrayBuffer) && !ArrayBuffer.isView(data)) {
			emit({ type: "warning", message: "text frame from server ignored" });
			return;
		}
		const bytes =
			data instanceof ArrayBuffer
				? new Uint8Array(data)
				: new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
		if (bytes.length > MAX_FRAME_BYTES) {
			drop(1009);
			return;
		}
		let raw: RawFrame;
		try {
			raw = decodeFrame(bytes);
		} catch {
			emit({ type: "warning", message: "malformed frame from server" });
			return;
		}
		clearTimeout(pongTimer);
		pongTimer = undefined;
		if (state === "connecting") {
			handshake(socket, raw);
			return;
		}
		const parsed = ServerFrame.safeParse(raw);
		if (!parsed.success) {
			const known = [
				"challenge",
				"welcome",
				"deliver",
				"sent",
				"error",
				"pong",
			];
			if (known.includes(raw.t)) {
				emit({ type: "warning", message: `invalid ${raw.t} frame` });
			} else if (raw.t === "group_item" && options.onGroupItem) {
				const onGroupItem = options.onGroupItem;
				const data = (raw as { data?: unknown }).data;
				enqueue(data instanceof Uint8Array ? data.length + 512 : 512, () =>
					onGroupItem(raw),
				);
			} else {
				emit({ type: "frame", frame: raw });
			}
			return;
		}
		const frame = parsed.data;
		switch (frame.t) {
			case "deliver": {
				const envelope = frame.envelope;
				enqueue(envelope.length, () => options.onDeliver(envelope));
				return;
			}
			case "sent": {
				const p = pending.get(frame.ref);
				if (!p) return;
				clearTimeout(p.timer);
				pending.delete(frame.ref);
				p.resolve(frame);
				return;
			}
			case "error": {
				if (frame.ref !== undefined) {
					const p = pending.get(frame.ref);
					if (p) {
						clearTimeout(p.timer);
						pending.delete(frame.ref);
						p.reject(
							new NetError("send_failed", frame.code, {
								protocolCode: frame.code,
							}),
						);
						return;
					}
				}
				emit({ type: "error", error: frame });
				return;
			}
			default:
				return;
		}
	};

	let challenged = false;
	function handshake(socket: WebSocket, raw: RawFrame) {
		if (raw.t === "error") {
			// The close frame follows with the decisive code.
			return;
		}
		if (!challenged) {
			const c = ChallengeFrame.safeParse(raw);
			if (!c.success) {
				drop(CLOSE_CODES.invalid);
				return;
			}
			if (c.data.serverId.replace(/\/+$/, "") !== expectedServerId) {
				stopFor("server_mismatch");
				return;
			}
			challenged = true;
			let signature: Uint8Array;
			try {
				signature = signConnectChallenge(
					options.keys,
					c.data,
					options.deviceId,
					options.instanceId,
				);
			} catch {
				// The keys cannot sign (wiped with their session). That never
				// recovers: stop instead of reconnecting on every backoff.
				stopFor("keys_unavailable");
				return;
			}
			try {
				socket.send(encodeFrame({ t: "auth", signature }));
			} catch {
				drop(1006);
			}
			return;
		}
		const w = WelcomeFrame.safeParse(raw);
		if (!w.success || w.data.deviceId !== options.deviceId) {
			drop(CLOSE_CODES.invalid);
			return;
		}
		clearTimeout(handshakeTimer);
		attempt = 0;
		consecutive401 = 0;
		staleToken = undefined;
		setState("connected");
		emit({ type: "welcome", pending: w.data.pending, version: w.data.version });
		schedulePing();
		flushPending();
	}

	// A function so the check is not narrowed away across an await.
	const isStopped = () => state === "stopped";

	async function open(): Promise<void> {
		if (state === "stopped") return;
		setState("connecting");
		challenged = false;
		let token: string;
		try {
			const stale = staleToken;
			token = await options.tokens.getAccessToken(
				stale !== undefined ? { staleToken: stale } : {},
			);
		} catch (error) {
			if (isStopped()) return;
			if (error instanceof AuthError) {
				if (error.code === "login_required") return stopFor("login_required");
				if (error.code === "not_configured") return stopFor("not_configured");
			}
			emit({ type: "warning", message: `token: ${errorText(error)}` });
			scheduleReconnect();
			return;
		}
		if (isStopped()) return;
		currentToken = token;
		let socket: WebSocket;
		try {
			socket = new WS(wsUrl(options.serverUrl));
		} catch (error) {
			emit({ type: "warning", message: `connect: ${errorText(error)}` });
			scheduleReconnect();
			return;
		}
		socket.binaryType = "arraybuffer";
		ws = socket;
		const onOpen = () => {
			try {
				socket.send(
					encodeFrame({
						t: "hello",
						versions: [...SUPPORTED_PROTOCOL_VERSIONS],
						token,
						deviceId: options.deviceId,
						instanceId: options.instanceId,
						interactive: options.interactive,
					}),
				);
			} catch {
				drop(1006);
			}
		};
		const onMessage = (ev: MessageEvent) => onFrame(socket, ev.data);
		const onCloseEv = (ev: CloseEvent) => {
			detach(socket);
			if (ws === socket) onClose(ev.code);
		};
		const onError = () => {
			// A close event follows.
		};
		socket.addEventListener("open", onOpen);
		socket.addEventListener("message", onMessage);
		socket.addEventListener("close", onCloseEv);
		socket.addEventListener("error", onError);
		listenersOf.set(socket, () => {
			socket.removeEventListener("open", onOpen);
			socket.removeEventListener("message", onMessage);
			socket.removeEventListener("close", onCloseEv);
			socket.removeEventListener("error", onError);
		});
		clearTimeout(handshakeTimer);
		handshakeTimer = setTimeout(() => {
			if (ws === socket && state === "connecting") {
				emit({ type: "warning", message: "handshake timeout" });
				drop(CLOSE_CODES.timeout);
			}
		}, handshakeTimeoutMs);
	}

	return {
		get state() {
			return state;
		},
		get stopReason() {
			return stopReason;
		},
		start() {
			if (state !== "idle") return;
			void open();
		},
		stop() {
			if (state === "stopped") return;
			stopFor("closed");
		},
		waitConnected(timeoutMs = 30_000) {
			if (state === "connected") return Promise.resolve();
			if (state === "stopped") {
				return Promise.reject(
					new NetError("stopped", STOP_MESSAGES[stopReason ?? "closed"]),
				);
			}
			return new Promise<void>((resolve, reject) => {
				const timer = setTimeout(() => {
					unsubscribe();
					reject(new NetError("not_connected", "timed out"));
				}, timeoutMs);
				const unsubscribe = this.subscribe((e) => {
					if (e.type !== "state") return;
					if (e.state === "connected") {
						clearTimeout(timer);
						unsubscribe();
						resolve();
					} else if (e.state === "stopped") {
						clearTimeout(timer);
						unsubscribe();
						reject(
							new NetError("stopped", STOP_MESSAGES[e.stopReason ?? "closed"]),
						);
					}
				});
			});
		},
		send(envelope, ref, { resendOnReconnect }) {
			if (state === "stopped") {
				return Promise.reject(
					new NetError("stopped", STOP_MESSAGES[stopReason ?? "closed"]),
				);
			}
			if (pending.has(ref)) {
				return Promise.reject(
					new NetError("invalid_argument", "duplicate send ref"),
				);
			}
			if (state !== "connected" && !resendOnReconnect) {
				return Promise.reject(new NetError("not_connected"));
			}
			return new Promise<SentFrame>((resolve, reject) => {
				const timer = setTimeout(() => {
					pending.delete(ref);
					reject(new NetError("send_timeout"));
				}, sendTimeoutMs);
				const p: PendingSend = {
					envelope,
					ref,
					resend: resendOnReconnect,
					written: false,
					resolve,
					reject,
					timer,
				};
				pending.set(ref, p);
				if (state === "connected") {
					p.written = rawSend({ t: "send", envelope, ref });
					if (!p.written && !resendOnReconnect) {
						clearTimeout(timer);
						pending.delete(ref);
						reject(new NetError("not_connected"));
					}
				}
			});
		},
		ack(from, itemId) {
			if (state === "connected") rawSend({ t: "ack", from, itemId });
		},
		sendFrame(frame) {
			return state === "connected" ? rawSend(frame) : false;
		},
		subscribe(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
	};
}
