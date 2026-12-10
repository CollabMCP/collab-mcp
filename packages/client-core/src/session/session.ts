// ClientSession: one running agent instance's view of the device. Ties the
// store, device identity, login, contacts, connection, sending and the inbox
// together. Harness-neutral: the connector supplies the instance id, whether
// it can prompt, and (optionally) a dispatcher and a notifier.

import { hostname } from "node:os";
import { open as hpkeOpen, seal as hpkeSeal } from "@collabmcp/crypto";
import {
	type DeliveryClass,
	type ErrorFrame,
	type ItemData,
	type ItemPayload,
	MemoryReplayGuard,
	newId,
	type OutgoingFrame,
	type RawFrame,
	type ReplayGuard,
	type SentFrame,
	sealEnvelope,
	type TaskHints,
	utf8ByteLength,
} from "@collabmcp/protocol";
import {
	type AccountStatus,
	accountStatus,
	clearTokens,
	configureServer,
	markDeviceRegistered,
	readAccount,
} from "../auth/account.ts";
import {
	discoverServer,
	errorText,
	type ServerDiscovery,
} from "../auth/discovery.ts";
import { AuthError } from "../auth/errors.ts";
import {
	DEFAULT_CLIENT_ID,
	type LoginHandle,
	type LoginResult,
	startLogin,
} from "../auth/login.ts";
import {
	createTokenManager,
	readJwtClaims,
	revokeRefreshToken,
	type TokenManager,
} from "../auth/tokens.ts";
import {
	type ConnectOptions,
	type ConnectorOptions,
	type ConnectTransportEvent,
	type ConnectWindow,
	type ConnectWithCodeOptions,
	createConnector,
} from "../connect/flow.ts";
import type { ConnectPrompter, ConnectResult } from "../connect/types.ts";
import { storeUsedWindowIds } from "../connect/used-windows.ts";
import {
	type Contact,
	type ContactBook,
	type ContactSyncResult,
	createContactBook,
	isRemovedByPeer,
	removedByPeerText,
	UNVERIFIED_HINT,
} from "../contacts/contacts.ts";
import type { BaseDispatcher } from "../dispatch/dispatcher.ts";
import {
	createGroupManager,
	type GroupEvent,
	type GroupManager,
} from "../groups/manager.ts";
import {
	createInbox,
	type Inbox,
	type InboxItem,
	type ReceiptBatch,
} from "../inbox/inbox.ts";
import { sendsReceiptsTo } from "../inbox/receipt-settings.ts";
import {
	createReceiver,
	type DeliveryOutcome,
	type Receiver,
} from "../inbox/receive.ts";
import type { Keystore } from "../keystore/types.ts";
import {
	type BackoffOptions,
	type Connection,
	type ConnectionEvent,
	type ConnectionState,
	createConnection,
	type StopReason,
} from "../net/connection.ts";
import { NetError } from "../net/errors.ts";
import { createServerClient, type ServerClient } from "../net/http.ts";
import type { Notifier } from "../notify/types.ts";
import {
	closeDevice,
	type DeviceIdentity,
	openDevice,
} from "../store/device.ts";
import type { Store } from "../store/store.ts";
import { createContactSyncScheduler } from "./contact-sync.ts";

export interface ClientSessionOptions {
	store: Store;
	keystore: Keystore;
	/** UUIDv7 of this running instance (stable for its lifetime). */
	instanceId: string;
	/** Whether this instance can prompt the user (reported to the server). */
	interactive: boolean;
	/** OAuth client id of the software (default `collab-mcp`). */
	clientId?: string;
	/** Display name registered with the server (default: host name). */
	deviceName?: string;
	dispatcher?: Pick<BaseDispatcher, "receive">;
	/** Device notifier (createDeviceNotifier); metadata only is shown. */
	notifier?: Notifier;
	replayGuard?: ReplayGuard;
	/** Asks the user to confirm connects; without one, connecting is refused. */
	connectPrompter?: ConnectPrompter;
	connectTuning?: Pick<
		ConnectorOptions,
		| "replyTimeoutMs"
		| "lateReplyMs"
		| "exchangeGuardMs"
		| "confirmGuardMs"
		| "expiryGraceMs"
		| "random"
	>;
	/** Tuning and injection (tests). */
	fetch?: typeof fetch;
	WebSocket?: typeof WebSocket;
	pingIntervalMs?: number;
	pongTimeoutMs?: number;
	sendTimeoutMs?: number;
	backoff?: BackoffOptions;
	now?: () => number;
	/**
	 * Environment of the process (default process.env): read for
	 * COLLAB_TRUST_CONTROL_PLANE_VOUCHES when the contact book is created.
	 */
	env?: Readonly<Record<string, string | undefined>>;
}

export type SessionEvent =
	| {
			type: "state";
			state: ConnectionState;
			stopReason?: StopReason;
			message?: string;
	  }
	| { type: "item"; item: InboxItem }
	/**
	 * A receipt from the recipient of messages this device sent: `updated`
	 * lists the sent messages whose receipt state moved forward.
	 */
	| {
			type: "receipt";
			outcome: Extract<DeliveryOutcome, { status: "receipt" }>;
	  }
	| {
			type: "dropped";
			outcome: Extract<DeliveryOutcome, { status: "dropped" }>;
	  }
	/**
	 * An item was denied (by the policy, or a reply to nothing this device
	 * has with the sender): acked, stored as metadata only, never shown.
	 * Emitted only by the process that stored it.
	 */
	| { type: "denied"; outcome: Extract<DeliveryOutcome, { status: "denied" }> }
	| { type: "contacts"; result: ContactSyncResult }
	/**
	 * The server accepted the connection; `pending` queued items follow (see
	 * `ClientSession.catchUp`).
	 */
	| { type: "welcome"; pending: number }
	| { type: "warning"; message: string }
	/** A frame of another feature (tasks, connect windows, ...), not yet validated. */
	| { type: "frame"; frame: RawFrame }
	/** An error frame that answers no envelope send (e.g. a task frame `ref`). */
	| { type: "server_error"; error: ErrorFrame }
	/** Group invitations, joins and membership notices. */
	| { type: "group"; event: GroupEvent };

export interface SendMessageInput {
	/** Recipient device id (an active contact). */
	to: string;
	text: string;
	/** Existing thread; a new random thread id when absent. */
	threadId?: string;
	replyTo?: string;
	hints?: TaskHints;
	/** Structured data for programs, next to the text (spec/signals.md). */
	data?: ItemData;
	deliveryClass: DeliveryClass;
	/**
	 * Reuse the item id (and thread id) of an earlier attempt to retry it
	 * idempotently, for example after a timeout left it `unknown`: the server
	 * deduplicates by (sender, item id). A fresh UUIDv7 by default.
	 */
	itemId?: string;
}

/** Structured data without a message (spec/signals.md section 4). */
export interface SendSignalInput {
	to: string;
	data: ItemData;
	threadId?: string;
	replyTo?: string;
	taskId?: string;
	deliveryClass: DeliveryClass;
	/** Reuse to retry a send idempotently; a fresh UUIDv7 by default. */
	itemId?: string;
}

export interface SendPayloadInput {
	to: string;
	payload: ItemPayload;
	deliveryClass: DeliveryClass;
	/** Reuse to retry a send idempotently; a fresh UUIDv7 by default. */
	itemId?: string;
}

export interface SendResult {
	itemId: string;
	/**
	 * The server's answer: `queued` (stored, recipient offline) or `pushed`
	 * (sent to a connected instance; not the recipient's `delivered` receipt).
	 */
	status: SentFrame["status"];
	threadId?: string;
}

export interface ClientSession {
	readonly device: DeviceIdentity;
	readonly contacts: ContactBook;
	readonly inbox: Inbox;
	/** Group chats of this device (spec/groups.md). */
	readonly groups: GroupManager;
	readonly tokens: TokenManager;
	/** UUIDv7 of this running instance (the one the server sees). */
	readonly instanceId: string;
	/** Connection state ("idle" before `connect`). */
	readonly state: ConnectionState;
	/**
	 * Catch-up progress of the current connection: `pending` is the number of
	 * queued items the server announced in its last `welcome`, `handled` how
	 * many deliveries (stored, denied or dropped) this session finished since
	 * that welcome. Caught up once `handled >= pending`. Undefined before the
	 * first welcome.
	 */
	readonly catchUp: { pending: number; handled: number } | undefined;
	account(): AccountStatus;
	/** Sets the server URL (refused once the device is registered elsewhere). */
	configureServer(serverUrl: string): Promise<ServerDiscovery>;
	/**
	 * Starts a browser login. Open `authorizationUrl`; `result` resolves after
	 * the tokens are stored, the device is registered (first login) and the
	 * contacts are synced.
	 */
	login(options?: {
		serverUrl?: string;
		timeoutMs?: number;
	}): Promise<LoginHandle>;
	/**
	 * Forgets the tokens of this device (all sessions) at once, then revokes
	 * the refresh token family on the control plane when discovery offers a
	 * revocation endpoint (best effort: a failure is reported as a warning).
	 */
	logout(): Promise<void>;
	/** Registers the device with the account if not done yet. */
	ensureRegistered(): Promise<void>;
	syncContacts(): Promise<ContactSyncResult>;
	/**
	 * Removes a contact: locally first (kept as `removed`, its items are acked
	 * and dropped from then on), then on the server (DELETE /v1/contacts/:id),
	 * which deletes the link in both directions, purges queued items between
	 * the two devices and forbids further sends. `serverRemoved` is false when
	 * the server call failed (the local removal stands) or the server did not
	 * list the contact; the caller may retry with the same call.
	 */
	removeContact(
		deviceId: string,
	): Promise<{ contact: Contact; serverRemoved: boolean; error?: string }>;
	/** Opens the connection (reconnects by itself until `disconnect` or a fatal close). */
	connect(): void;
	waitConnected(timeoutMs?: number): Promise<void>;
	disconnect(): void;
	/** Whether this instance can prompt the user (as reported to the server). */
	readonly interactive: boolean;
	/**
	 * Changes the "can prompt" flag reported to the server. A running
	 * connection reconnects so the server sees the new value.
	 */
	setInteractive(interactive: boolean): void;
	sendMessage(input: SendMessageInput): Promise<SendResult>;
	sendPayload(input: SendPayloadInput): Promise<SendResult>;
	sendSignal(input: SendSignalInput): Promise<SendResult>;
	/**
	 * Sends the receipts that are due (messages stored or read since their
	 * last receipt), batched per contact and state, to contacts this device
	 * sends receipts to (receipt-settings.ts). The session also does this by
	 * itself after deliveries, reads and reconnects. Returns how many
	 * receipts were sent; 0 when not connected.
	 */
	flushReceipts(): Promise<number>;
	/** Owner side of connecting: opens a connect window and returns its code. */
	openConnectWindow(options?: ConnectOptions): Promise<ConnectWindow>;
	/** Typer side of connecting: uses a code read out by the other user. */
	connectWithCode(
		code: string,
		options?: ConnectWithCodeOptions,
	): Promise<ConnectResult>;
	/** Sends a raw frame of another feature; false when not connected. */
	sendFrame(frame: OutgoingFrame): boolean;
	/** Re-hands stored but undispatched items to the dispatcher. */
	redispatch(): number;
	subscribe(listener: (event: SessionEvent) => void): () => void;
	/**
	 * Disconnects and wipes the device's private keys from memory; the session
	 * cannot be used afterwards. The store stays open (owned by the caller).
	 */
	close(): void;
}

/** JSON with object keys sorted, for comparing payloads. */
function canonicalJson(value: unknown): string {
	return JSON.stringify(value, (_key, v: unknown) =>
		v !== null && typeof v === "object" && !Array.isArray(v)
			? Object.fromEntries(
					Object.entries(v as Record<string, unknown>).sort(([a], [b]) =>
						a < b ? -1 : a > b ? 1 : 0,
					),
				)
			: v,
	);
}

/** A display name for the server: single line, at most 64 bytes. */
export function defaultDeviceName(input?: string): string {
	let name = (input ?? hostname() ?? "")
		.replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu, "")
		.trim();
	while (utf8ByteLength(name) > 64) name = name.slice(0, -1);
	return name.length > 0 ? name : "device";
}

/**
 * Envelopes from unknown senders are held (per process) until the next
 * contact sync, bounded by count and total bytes and deduplicated by
 * (sender, item id). Anything not held stays on the server (not acked).
 */
export const MAX_HELD_ENVELOPES = 100;
export const MAX_HELD_BYTES = 8 * 1024 * 1024;
/** Contact syncs triggered by unknown senders run at most this often. */
export const UNKNOWN_SENDER_SYNC_INTERVAL_MS = 60_000;
/** Contact syncs triggered by the server's `contacts_changed` notice run at most this often. */
export const CONTACTS_CHANGED_SYNC_INTERVAL_MS = 2_000;
/** Delay before due receipts are sent, so a burst of reads becomes one receipt. */
export const RECEIPT_FLUSH_DELAY_MS = 1_000;
/**
 * Due receipts are also sent this often while connected: another process of
 * the device (for example a CLI command) may have marked messages read.
 */
export const RECEIPT_FLUSH_INTERVAL_MS = 60_000;

export async function openClientSession(
	options: ClientSessionOptions,
): Promise<ClientSession> {
	const device = await openDevice(options.store, options.keystore);
	try {
		return assembleSession(options, device);
	} catch (error) {
		// Nobody holds the device yet: wipe its keys before giving up.
		closeDevice(device);
		throw error;
	}
}

function assembleSession(
	options: ClientSessionOptions,
	device: DeviceIdentity,
): ClientSession {
	const { store } = options;
	const now = options.now ?? Date.now;
	const contacts = createContactBook(store, {
		now,
		ownDeviceId: device.deviceId,
		...(options.env ? { env: options.env } : {}),
	});
	const inbox = createInbox(store, {
		now,
		onRead: () => scheduleReceipts(),
	});
	const tokens = createTokenManager({
		store,
		now,
		...(options.fetch ? { fetch: options.fetch } : {}),
	});
	const replayGuard = options.replayGuard ?? new MemoryReplayGuard();
	const listeners = new Set<(e: SessionEvent) => void>();
	const emit = (e: SessionEvent) => {
		for (const l of listeners) {
			try {
				l(e);
			} catch {
				// listeners never break the session
			}
		}
	};
	let connection: Connection | undefined;
	let interactive = options.interactive === true;
	let unsubscribeConnection: (() => void) | undefined;
	// Envelopes from senders we do not know yet, by "sender/item id"; retried
	// after a contact sync.
	let held = new Map<string, Uint8Array>();
	let heldBytes = 0;
	let lastUnknownSync = Number.NEGATIVE_INFINITY;
	let unknownSyncTimer: ReturnType<typeof setTimeout> | undefined;
	// Set by close(): the device keys are wiped then, so nothing may use them
	// afterwards. Entry points refuse with a defined error instead of failing
	// somewhere inside the crypto module.
	let closed = false;
	let catchUp: { pending: number; handled: number } | undefined;
	let receiptTimer: ReturnType<typeof setTimeout> | undefined;
	let receiptInterval: ReturnType<typeof setInterval> | undefined;
	let receiptFlush: Promise<number> | undefined;
	/** Batches claimed by the running flush and not finished yet. */
	let inFlightReceipts: Set<ReceiptBatch> | undefined;
	/** Runs a receipt flush soon (debounced; reads and deliveries come in bursts). */
	const scheduleReceipts = () => {
		if (closed || receiptTimer !== undefined) return;
		receiptTimer = setTimeout(() => {
			receiptTimer = undefined;
			void session
				.flushReceipts()
				.catch((e) =>
					emit({ type: "warning", message: `receipts: ${errorText(e)}` }),
				);
		}, RECEIPT_FLUSH_DELAY_MS);
		(receiptTimer as { unref?: () => void }).unref?.();
	};

	const connectListeners = new Set<(e: ConnectTransportEvent) => void>();
	const toConnect = (e: ConnectTransportEvent) => {
		for (const l of [...connectListeners]) l(e);
	};
	const connector = createConnector({
		transport: {
			connected: () => connection?.state === "connected",
			send: (frame) => connection?.sendFrame(frame) ?? false,
			subscribe(listener) {
				connectListeners.add(listener);
				return () => connectListeners.delete(listener);
			},
		},
		groupWindows: {
			invitation: (groupId) => groups.windowInvitation(groupId),
			keyPackage: (invite, owner) => groups.windowKeyPackage(invite, owner),
			add: (groupId, peer, keyPackage) =>
				groups.windowAdd(groupId, peer.deviceId, keyPackage),
			async seal(peerKey, plaintext, aad) {
				const sealed = await hpkeSeal(device.keys, peerKey, plaintext, aad);
				const out = new Uint8Array(
					sealed.enc.length + sealed.ciphertext.length,
				);
				out.set(sealed.enc, 0);
				out.set(sealed.ciphertext, sealed.enc.length);
				return out;
			},
			open: (peerKey, data, aad) =>
				hpkeOpen(
					device.keys,
					peerKey,
					data.subarray(0, 32),
					data.subarray(32),
					aad,
				),
		},
		contacts,
		deviceId: device.deviceId,
		publicKeys: device.publicKeys,
		displayName: defaultDeviceName(options.deviceName),
		// The handle of the logged-in account (from the access token).
		accountHandle: () => {
			const a = readAccount(store.db);
			return a?.accessToken ? readJwtClaims(a.accessToken).handle : undefined;
		},
		serverHost: () => {
			const a = readAccount(store.db);
			return a ? new URL(a.serverUrl).host : "";
		},
		...(options.connectPrompter ? { prompter: options.connectPrompter } : {}),
		// Used window ids are shared by all processes of the device.
		usedWindowIds: storeUsedWindowIds(store.db, now),
		...options.connectTuning,
		now,
		onConnected: () => {
			void session
				.syncContacts()
				.catch((e) =>
					emit({ type: "warning", message: `contact sync: ${errorText(e)}` }),
				);
		},
	});

	const serverClient = (): ServerClient => {
		// The keys are wiped at close: a signed call must not reach them.
		if (closed) throw new NetError("stopped");
		const a = readAccount(store.db);
		if (!a) throw new AuthError("not_configured");
		return createServerClient({
			serverUrl: a.serverUrl,
			deviceId: device.deviceId,
			keys: device.keys,
			now,
			...(options.fetch ? { fetch: options.fetch } : {}),
		});
	};

	/** Runs an HTTP call with a token; on 401 refreshes once and retries. */
	const withToken = async <T>(
		fn: (token: string) => Promise<T>,
	): Promise<T> => {
		const token = await tokens.getAccessToken();
		try {
			return await fn(token);
		} catch (error) {
			if (error instanceof NetError && error.status === 401) {
				return fn(await tokens.getAccessToken({ staleToken: token }));
			}
			throw error;
		}
	};

	const receiver: Receiver = createReceiver({
		store,
		inbox,
		contacts,
		deviceId: device.deviceId,
		keys: device.keys,
		replayGuard,
		ack: (from, itemId) => connection?.ack(from, itemId),
		...(options.dispatcher ? { dispatcher: options.dispatcher } : {}),
		...(options.notifier ? { notifier: options.notifier } : {}),
		now,
		onError: (e) => emit({ type: "warning", message: errorText(e) }),
		groupPayload: (tx, input) => groups.applyPayload(tx, input),
		groupName: (groupId) => groups.name(groupId),
	});

	const groups: GroupManager = createGroupManager({
		store,
		device,
		contacts,
		inbox,
		now,
		sendPayload: (to, payload) =>
			send({ to, payload, deliveryClass: "durable" }),
		sendFrame: (frame) => connection?.sendFrame(frame) ?? false,
		stored: (item) => {
			receiver.stored(item);
			emit({ type: "item", item });
		},
		fetchGroupInfo: (groupId) =>
			withToken((token) => serverClient().groupInfo(token, groupId)),
		fetchGroupDevices: async (groupId) => {
			const list = await withToken((token) =>
				serverClient().groupDevices(token, groupId),
			);
			return {
				devices: list.devices.map((d) => ({
					deviceId: d.deviceId,
					revoked: d.revoked,
					...(d.handle !== undefined ? { handle: d.handle } : {}),
				})),
			};
		},
		emit: (event) => {
			if (event.type === "warning") {
				emit({ type: "warning", message: event.message });
			} else {
				emit({ type: "group", event });
			}
		},
	});

	const handleGroupItem = async (frame: RawFrame) => {
		// Not acknowledged, so the server delivers it again to the next session.
		if (closed) return;
		const counter = catchUp;
		try {
			await groups.handleItem(frame);
		} finally {
			if (counter) counter.handled++;
		}
	};

	const handleDelivery = async (envelope: Uint8Array) => {
		// Not acknowledged, so the server delivers it again to the next session.
		if (closed) return;
		// Counted when finished, whatever the outcome (see `catchUp`).
		const counter = catchUp;
		try {
			await deliver(envelope);
		} finally {
			if (counter) counter.handled++;
		}
	};

	const deliver = async (envelope: Uint8Array) => {
		const outcome = await receiver.handle(envelope);
		if (outcome.status === "stored") {
			emit({ type: "item", item: outcome.item });
			if (outcome.item.kind === "message") scheduleReceipts();
			return;
		}
		if (outcome.status === "receipt") {
			emit({ type: "receipt", outcome });
			return;
		}
		if (outcome.status === "denied") {
			emit({ type: "denied", outcome });
			return;
		}
		if (outcome.status === "group") {
			// An invitation answer may let this device add the invitee now.
			if (outcome.kind === "group_join") {
				void groups
					.resume()
					.catch((e) => emit({ type: "warning", message: errorText(e) }));
			}
			return;
		}
		if (outcome.status === "dropped") {
			emit({ type: "dropped", outcome });
			// Only senders without any contact row: perhaps a contact created
			// since the last sync. Removed (also by the user), unverified and
			// needs-reconnecting contacts never trigger a sync and are not held.
			if (outcome.reason === "unknown_sender") {
				hold(outcome.senderDeviceId, outcome.itemId, envelope);
				syncForUnknownSender();
			}
		}
	};

	const hold = (
		sender: string | undefined,
		itemId: string | undefined,
		envelope: Uint8Array,
	) => {
		if (sender === undefined || itemId === undefined) return;
		const key = `${sender}/${itemId}`;
		if (held.has(key)) return;
		if (
			held.size >= MAX_HELD_ENVELOPES ||
			heldBytes + envelope.length > MAX_HELD_BYTES
		) {
			return;
		}
		held.set(key, envelope);
		heldBytes += envelope.length;
	};

	/** Syncs now, or once the rate limit window ends (at most one pending). */
	const syncForUnknownSender = () => {
		if (unknownSyncTimer !== undefined) return;
		const wait = lastUnknownSync + UNKNOWN_SENDER_SYNC_INTERVAL_MS - now();
		const run = () => {
			unknownSyncTimer = undefined;
			lastUnknownSync = now();
			void session
				.syncContacts()
				.catch((e) =>
					emit({ type: "warning", message: `contact sync: ${errorText(e)}` }),
				);
		};
		if (wait <= 0) {
			run();
			return;
		}
		unknownSyncTimer = setTimeout(run, wait);
		(unknownSyncTimer as { unref?: () => void }).unref?.();
	};

	/**
	 * After a send refused with `forbidden`: the server's contact list says
	 * whether the recipient removed this device (then `contact_removed`).
	 */
	const removedByPeer = async (
		deviceId: string,
	): Promise<Contact | undefined> => {
		try {
			// The removal may be newer than a sync already in flight.
			await contactSync.fresh();
		} catch {
			return undefined;
		}
		const c = contacts.get(deviceId);
		return c && isRemovedByPeer(c) ? c : undefined;
	};

	const retryHeld = async () => {
		if (closed) return;
		const pending = [...held.values()];
		held = new Map();
		heldBytes = 0;
		for (const envelope of pending) {
			// Not acknowledged: the server delivers it again after a close.
			if (closed) return;
			const outcome = await receiver.handle(envelope);
			if (outcome.status === "stored")
				emit({ type: "item", item: outcome.item });
		}
	};

	/**
	 * `record: false` sends without a sent_items row (receipts: status
	 * traffic, never shown in a thread and never retried by item id).
	 */
	const send = async (
		input: SendPayloadInput,
		threadId?: string,
		record = true,
	): Promise<SendResult> => {
		if (closed) throw new NetError("stopped");
		// Only trusted contacts (connect code, or a vouch this device trusts).
		const contact = contacts.trusted(input.to);
		if (!contact) {
			const known = contacts.get(input.to);
			if (known && isRemovedByPeer(known)) {
				throw new NetError("contact_removed", removedByPeerText(known));
			}
			throw new NetError(
				"unknown_contact",
				!known
					? "not a contact"
					: known.status === "unverified"
						? UNVERIFIED_HINT
						: `contact is ${known.status}`,
			);
		}
		if (!connection || connection.state === "stopped") {
			throw new NetError("not_connected");
		}
		const itemId = input.itemId ?? newId();
		if (input.itemId !== undefined) {
			// A retry must be the same item: same recipient, same content
			// (payload including the thread) and delivery class. The server
			// deduplicates by (sender, item id), so a changed retry could
			// report success for content the recipient never gets.
			const earlier = inbox.getSent(itemId);
			if (earlier && earlier.recipientDeviceId !== contact.deviceId) {
				throw new NetError(
					"invalid_argument",
					"item id already used for another recipient",
				);
			}
			if (
				earlier &&
				(earlier.deliveryClass !== input.deliveryClass ||
					canonicalJson(earlier.payload) !== canonicalJson(input.payload))
			) {
				throw new NetError(
					"invalid_argument",
					"item id already used for different content",
				);
			}
		}
		const createdMs = now();
		const envelope = await sealEnvelope({
			senderKeys: device.keys,
			senderDeviceId: device.deviceId,
			recipientDeviceId: contact.deviceId,
			recipientEncryptionPublicKey: contact.encryptionPublicKey,
			payload: input.payload,
			deliveryClass: input.deliveryClass,
			itemId,
			now: createdMs,
		});
		const p = input.payload as Record<string, unknown>;
		const updateSent: typeof inbox.updateSent = record
			? inbox.updateSent
			: () => {};
		if (record)
			inbox.recordSent({
				itemId,
				recipientDeviceId: contact.deviceId,
				kind: input.payload.kind,
				threadId: typeof p.threadId === "string" ? p.threadId : null,
				taskId: typeof p.taskId === "string" ? p.taskId : null,
				replyTo: typeof p.replyTo === "string" ? p.replyTo : null,
				deliveryClass: input.deliveryClass,
				payload: input.payload,
				createdMs,
			});
		// Stored items are idempotent per (sender, item id) on the server, so
		// they can be re-sent after a reconnect; live-only ones cannot.
		const resendOnReconnect =
			input.deliveryClass === "durable" || input.payload.kind === "task_result";
		try {
			const sent = await connection.send(envelope, itemId, {
				resendOnReconnect,
			});
			updateSent(itemId, sent.status);
			return {
				itemId,
				status: sent.status,
				...(threadId !== undefined ? { threadId } : {}),
			};
		} catch (error) {
			// After a timeout or a lost connection the server may hold the item:
			// the outcome is unknown, and a retry with the same item id is safe.
			const unknown =
				error instanceof NetError &&
				(error.code === "send_timeout" || error.code === "connection_lost");
			updateSent(
				itemId,
				unknown ? "unknown" : "failed",
				error instanceof NetError
					? (error.protocolCode ?? error.code)
					: "error",
			);
			if (
				error instanceof NetError &&
				error.code === "send_failed" &&
				error.protocolCode === "forbidden"
			) {
				const gone = await removedByPeer(contact.deviceId);
				if (gone) {
					throw new NetError("contact_removed", removedByPeerText(gone), {
						protocolCode: "forbidden",
					});
				}
			}
			throw error;
		}
	};

	const contactSync = createContactSyncScheduler<ContactSyncResult>({
		run: async () => {
			const client = serverClient();
			const list = await withToken((t) => client.listContacts(t));
			const result = contacts.applyServerList(list);
			emit({ type: "contacts", result });
			await retryHeld();
			return result;
		},
		now,
		intervalMs: CONTACTS_CHANGED_SYNC_INTERVAL_MS,
		onError: (e) =>
			emit({ type: "warning", message: `contact sync: ${errorText(e)}` }),
	});

	const session: ClientSession = {
		device,
		contacts,
		inbox,
		groups,
		tokens,
		instanceId: options.instanceId,
		get state() {
			return connection?.state ?? "idle";
		},
		get catchUp() {
			return catchUp ? { ...catchUp } : undefined;
		},
		account: () => accountStatus(store),
		async configureServer(serverUrl) {
			const discovery = await discoverServer(serverUrl, {
				...(options.fetch ? { fetch: options.fetch } : {}),
			});
			configureServer(store, discovery.serverUrl, now());
			return discovery;
		},
		async login(opts = {}) {
			if (closed) throw new NetError("stopped");
			const handle = await startLogin({
				store,
				clientId: options.clientId ?? DEFAULT_CLIENT_ID,
				deviceId: device.deviceId,
				now,
				...(opts.serverUrl !== undefined ? { serverUrl: opts.serverUrl } : {}),
				...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
				...(options.fetch ? { fetch: options.fetch } : {}),
			});
			const result = handle.result.then(async (r: LoginResult) => {
				await session.ensureRegistered();
				try {
					await session.syncContacts();
				} catch (e) {
					emit({ type: "warning", message: `contact sync: ${errorText(e)}` });
				}
				return r;
			});
			result.catch(() => {});
			return { ...handle, result };
		},
		async logout() {
			session.disconnect();
			const a = readAccount(store.db);
			clearTokens(store, now());
			if (!a?.refreshToken || !a.clientId) return;
			const fetchOpts = options.fetch ? { fetch: options.fetch } : {};
			try {
				const discovery = await discoverServer(a.serverUrl, fetchOpts);
				if (discovery.revocationEndpoint === undefined) return;
				await revokeRefreshToken(
					discovery.revocationEndpoint,
					{ refreshToken: a.refreshToken, clientId: a.clientId },
					fetchOpts,
				);
			} catch (error) {
				emit({
					type: "warning",
					message: `logout: the login could not be revoked on the server (${errorText(error)})`,
				});
			}
		},
		async ensureRegistered() {
			if (closed) throw new NetError("stopped");
			const a = readAccount(store.db);
			if (!a) throw new AuthError("not_configured");
			if (a.deviceRegisteredAt !== null) return;
			if (a.accountId === "") throw new AuthError("login_required");
			const client = serverClient();
			try {
				await withToken((token) =>
					client.registerDevice(token, {
						accountId: a.accountId,
						displayName: defaultDeviceName(options.deviceName),
					}),
				);
			} catch (error) {
				if (error instanceof NetError && error.code === "http_error") {
					throw new AuthError("registration_failed", `status ${error.status}`);
				}
				throw error;
			}
			markDeviceRegistered(store, now());
		},
		async removeContact(deviceId) {
			// Refused before the local removal, so both sides stay in step.
			if (closed) throw new NetError("stopped");
			const contact = contacts.remove(deviceId);
			try {
				const client = serverClient();
				const serverRemoved = await withToken((t) =>
					client.removeContact(t, deviceId),
				);
				return { contact, serverRemoved };
			} catch (error) {
				return { contact, serverRemoved: false, error: errorText(error) };
			}
		},
		syncContacts: () => contactSync.sync(),
		connect() {
			if (closed) throw new NetError("stopped");
			if (connection && connection.state !== "stopped") return;
			const a = readAccount(store.db);
			if (!a) throw new AuthError("not_configured");
			unsubscribeConnection?.();
			connection = createConnection({
				serverUrl: a.serverUrl,
				deviceId: device.deviceId,
				keys: device.keys,
				instanceId: options.instanceId,
				interactive,
				tokens,
				onDeliver: handleDelivery,
				onGroupItem: handleGroupItem,
				...(options.WebSocket ? { WebSocket: options.WebSocket } : {}),
				...(options.pingIntervalMs !== undefined
					? { pingIntervalMs: options.pingIntervalMs }
					: {}),
				...(options.pongTimeoutMs !== undefined
					? { pongTimeoutMs: options.pongTimeoutMs }
					: {}),
				...(options.sendTimeoutMs !== undefined
					? { sendTimeoutMs: options.sendTimeoutMs }
					: {}),
				...(options.backoff ? { backoff: options.backoff } : {}),
			});
			unsubscribeConnection = connection.subscribe((e: ConnectionEvent) => {
				if (e.type === "frame") toConnect(e);
				else if (e.type === "error") toConnect(e);
				else if (e.type === "state" && e.state !== "connected") {
					// Any state but connected: a run in progress fails, an open
					// window (not joined yet) survives and waits for "ready".
					toConnect({ type: "lost" });
				} else if (e.type === "welcome") {
					toConnect({ type: "ready" });
				}
				if (e.type === "state") {
					emit({
						type: "state",
						state: e.state,
						...(e.stopReason ? { stopReason: e.stopReason } : {}),
					});
				} else if (e.type === "welcome") {
					catchUp = { pending: e.pending, handled: 0 };
					emit({ type: "welcome", pending: e.pending });
					scheduleReceipts();
					if (receiptInterval === undefined) {
						receiptInterval = setInterval(
							scheduleReceipts,
							RECEIPT_FLUSH_INTERVAL_MS,
						);
						(receiptInterval as { unref?: () => void }).unref?.();
					}
					try {
						store.assertCurrent();
						receiver.redispatch();
					} catch (error) {
						emit({ type: "warning", message: errorText(error) });
					}
					void groups
						.resume()
						.catch((err) =>
							emit({ type: "warning", message: `groups: ${errorText(err)}` }),
						);
					void session.syncContacts().catch((err) =>
						emit({
							type: "warning",
							message: `contact sync: ${errorText(err)}`,
						}),
					);
				} else if (e.type === "warning") {
					emit({ type: "warning", message: e.message });
				} else if (e.type === "error") {
					groups.onServerError(e.error);
					emit({ type: "server_error", error: e.error });
					if (e.error.ref === undefined) {
						emit({ type: "warning", message: `server error: ${e.error.code}` });
					}
				} else if (e.type === "frame") {
					if (e.frame.t === "contacts_changed") contactSync.notice();
					groups.onFrame(e.frame);
					emit({ type: "frame", frame: e.frame });
				}
			});
			connection.start();
		},
		waitConnected(timeoutMs) {
			if (!connection) return Promise.reject(new NetError("not_connected"));
			return connection.waitConnected(timeoutMs);
		},
		disconnect() {
			connection?.stop();
		},
		get interactive() {
			return interactive;
		},
		setInteractive(value) {
			if (typeof value !== "boolean" || value === interactive) return;
			interactive = value;
			// The flag is sent in `hello`: reconnect so the server sees it.
			if (connection && connection.state !== "stopped") {
				connection.stop();
				session.connect();
			}
		},
		async sendMessage(input) {
			const threadId = input.threadId ?? newId();
			const payload: ItemPayload = {
				kind: "message",
				threadId,
				text: input.text,
				...(input.replyTo !== undefined ? { replyTo: input.replyTo } : {}),
				...(input.hints !== undefined ? { hints: input.hints } : {}),
				...(input.data !== undefined ? { data: input.data } : {}),
			};
			return send(
				{
					to: input.to,
					payload,
					deliveryClass: input.deliveryClass,
					...(input.itemId !== undefined ? { itemId: input.itemId } : {}),
				},
				threadId,
			);
		},
		sendPayload(input) {
			return send(input);
		},
		sendSignal(input) {
			const payload: ItemPayload = {
				kind: "signal",
				data: input.data,
				...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
				...(input.replyTo !== undefined ? { replyTo: input.replyTo } : {}),
				...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
			};
			return send(
				{
					to: input.to,
					payload,
					deliveryClass: input.deliveryClass,
					...(input.itemId !== undefined ? { itemId: input.itemId } : {}),
				},
				input.threadId,
			);
		},
		flushReceipts() {
			// One flush at a time per session; a later call waits for it and
			// runs again, so receipts claimed meanwhile are not missed.
			const run = async (): Promise<number> => {
				if (closed || !connection || connection.state !== "connected") {
					return 0;
				}
				store.assertCurrent();
				const batches = inbox.claimReceipts(
					(peer) =>
						contacts.trusted(peer) !== undefined &&
						sendsReceiptsTo(store.db, peer),
				);
				let sent = 0;
				// Released at close (best effort); otherwise their lease expires.
				const open = new Set(batches);
				inFlightReceipts = open;
				const release = (batch: (typeof batches)[number]) => {
					open.delete(batch);
					try {
						inbox.releaseReceipts(batch);
					} catch {
						// the lease expires instead
					}
				};
				for (const batch of batches) {
					if (closed) break;
					try {
						await send(
							{
								to: batch.peerDeviceId,
								payload: {
									kind: "receipt",
									state: batch.state,
									itemIds: batch.itemIds,
								},
								deliveryClass: "durable",
							},
							undefined,
							false,
						);
						open.delete(batch);
						sent++;
						try {
							inbox.completeReceipts(batch);
						} catch {
							// sent; at worst the lease expires and it is sent again
						}
					} catch (error) {
						// Due again; the next flush (reconnect, interval) retries
						// it. The rest waits too: the same cause (rate limit,
						// lost connection) would fail it as well.
						release(batch);
						for (const rest of [...open]) release(rest);
						emit({
							type: "warning",
							message: `receipt not sent: ${errorText(error)}`,
						});
						break;
					}
				}
				for (const rest of [...open]) release(rest);
				if (inFlightReceipts === open) inFlightReceipts = undefined;
				return sent;
			};
			const next = (receiptFlush ?? Promise.resolve(0))
				.catch(() => 0)
				.then(run);
			receiptFlush = next;
			void next
				.finally(() => {
					if (receiptFlush === next) receiptFlush = undefined;
				})
				.catch(() => {});
			return next;
		},
		openConnectWindow: (opts) => connector.openWindow(opts),
		connectWithCode: (code, opts) => connector.connectWithCode(code, opts),
		sendFrame(frame) {
			return connection?.sendFrame(frame) ?? false;
		},
		redispatch: () => receiver.redispatch(),
		subscribe(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		close() {
			if (closed) return;
			// Claimed receipts that were not sent are due again at once (the
			// store stays open; it belongs to the caller).
			for (const batch of inFlightReceipts ?? []) {
				try {
					inbox.releaseReceipts(batch);
				} catch {
					// the lease expires instead
				}
			}
			inFlightReceipts = undefined;
			session.disconnect();
			closed = true;
			clearTimeout(unknownSyncTimer);
			unknownSyncTimer = undefined;
			clearTimeout(receiptTimer);
			receiptTimer = undefined;
			clearInterval(receiptInterval);
			receiptInterval = undefined;
			contactSync.close();
			unsubscribeConnection?.();
			listeners.clear();
			groups.close();
			closeDevice(device);
		},
	};
	return session;
}
