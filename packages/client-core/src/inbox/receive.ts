// Handling of one `deliver` frame: open, store, remember, ack, dispatch,
// notify (spec/envelopes.md sections 8 and 9, spec/transport.md 5.2).
//
// Order matters:
// 1. The sender must be a trusted contact (contacts.ts, trust rule); its
//    pinned keys open the envelope. Items of removed, unverified and
//    needs-reconnecting contacts are acked and dropped unopened: the content is
//    discarded, only the "dropped" outcome (sender, item id, reason) remains as
//    a note for the user. Not acking them would let such a sender fill the
//    server's delivery window and stop all delivery to this device
//    (spec/transport.md 5.3). Unknown senders (perhaps a contact created since
//    the last sync) are dropped without an ack; the session syncs and retries.
// 2. openEnvelope with the replay guard (check only).
// 3. Store in the inbox in one transaction (INSERT OR IGNORE by sender and
//    item id, so concurrent processes of the device store it once).
// 4. Remember in the replay guard only after the commit.
// 5. Ack. A `replay` is acked only when the inbox confirms it holds the item.
// 6. The process that inserted the item hands it to the dispatcher and
//    notifies (metadata only); duplicates do neither.
//
// Policy: `message` and `task_request` are decided by the policy engine.
// Other kinds (task replies and events) carry no policy of their own; they
// are accepted only when they refer to a task this device has with that same
// contact (`referencesOwnTask`), otherwise they count as denied. A denied
// item is acked and stored as metadata only (inbox.ts), never dispatched,
// notified or shown: its content is dropped, and the ack stops redelivery.
//
// Receipts and signals (spec/signals.md): a `receipt` needs no policy and is
// never stored as an item; it only moves the receipt state of messages this
// device sent to that same contact (`Inbox.applyReceipt`), so a replay is
// harmless. A `signal` is data for programs from a contact: it is accepted
// only when the contact's message policy is `allow` (never held for a
// dialog); under `ask` or `deny` it is denied like any item. Stored signals
// are dispatched like messages (to the session of their thread) but never
// notified.
//
// Deleted items: the inbox keeps a tombstone for each deleted item and counts
// it as stored (`has`, `insert`), so a replayed envelope of a deleted item is a
// duplicate (acked, not stored, dispatched or notified), also in the replay
// fallback below. Tombstones expire, so envelopes created more than
// MAX_ITEM_AGE_MS ago are rejected: a replay that outlived its tombstone fails
// closed instead of bringing a deleted item back.

import type { DeviceKeys } from "@collabmcp/crypto";
import {
	EnvelopeError,
	type EnvelopeHeader,
	type GroupInvitePayload,
	type GroupJoinPayload,
	type ItemPayload,
	openEnvelope,
	parseEnvelopeHeader,
	type ReceiptState,
	type ReplayGuard,
} from "@collabmcp/protocol";
import type { ContactBook } from "../contacts/contacts.ts";
import type { BaseDispatcher } from "../dispatch/dispatcher.ts";
import { readDevicePause } from "../dispatch/pause.ts";
import { deriveNeedsDialog } from "../dispatch/rules.ts";
import type { IncomingItem, ItemKind } from "../dispatch/types.ts";
import type { Notifier, NotifyKind } from "../notify/types.ts";
import { evaluatePolicy } from "../policy/rules.ts";
import type { PolicyAction } from "../policy/types.ts";
import type { Db } from "../store/db.ts";
import type { Store } from "../store/store.ts";
import {
	type Inbox,
	type InboxItem,
	type PolicyEffectRecord,
	TOMBSTONE_RETENTION_MS,
} from "./inbox.ts";
import { sendsReceiptsTo } from "./receipt-settings.ts";

/**
 * Oldest envelope (by its authenticated, sender-set creation time) the
 * receiver accepts. Well below TOMBSTONE_RETENTION_MS, so the replay of a
 * deleted item is rejected before its tombstone can expire, and far above any
 * server's queue retention (30 days for the reference server).
 */
export const MAX_ITEM_AGE_MS =
	TOMBSTONE_RETENTION_MS - 30 * 24 * 60 * 60 * 1000;

export type DeliveryOutcome =
	| { status: "stored"; item: InboxItem }
	/** A receipt from the recipient of messages this device sent (acked, not stored). */
	| {
			status: "receipt";
			senderDeviceId: string;
			itemId: string;
			state: ReceiptState;
			/** Every item id the receipt names (untrusted: may name anything). */
			itemIds: string[];
			/** Sent messages whose receipt state moved forward. */
			updated: string[];
	  }
	| { status: "duplicate"; senderDeviceId: string; itemId: string }
	/**
	 * A group invitation or the answer to one (acked, not stored in the inbox):
	 * applied to the group tables by `ReceiverOptions.groupPayload`.
	 */
	| {
			status: "group";
			senderDeviceId: string;
			itemId: string;
			kind: "group_invite" | "group_join";
	  }
	/** Denied by the policy or unrelated to this device: acked, metadata only. */
	| {
			status: "denied";
			senderDeviceId: string;
			itemId: string;
			kind: string;
			/** Task id of a denied task item (for an automatic decline). */
			taskId?: string;
	  }
	| {
			status: "dropped";
			reason:
				| "malformed"
				| "unknown_sender"
				/** Removed locally or by the server: no contact sync, no hold. */
				| "removed_contact"
				/** Listed by the server but not verified (connect with a code). */
				| "unverified"
				| "needs_reconnecting"
				| "rejected"
				| "store_failed";
			senderDeviceId?: string;
			itemId?: string;
			/** EnvelopeError reason when the envelope did not open. */
			detail?: string;
			/**
			 * The item was acked (removed, unverified and needs-reconnecting
			 * senders): the server deleted it, its content is gone.
			 */
			acked?: true;
	  };

export interface ReceiverOptions {
	store: Pick<Store, "db" | "assertCurrent">;
	inbox: Inbox;
	contacts: ContactBook;
	deviceId: string;
	keys: DeviceKeys;
	replayGuard: ReplayGuard;
	ack: (from: string, itemId: string) => void;
	dispatcher?: Pick<BaseDispatcher, "receive">;
	notifier?: Notifier;
	/** Advisory skew check for items from the future (default 10 minutes). */
	maxSkewMs?: number;
	/** Items created longer ago are rejected (default MAX_ITEM_AGE_MS). */
	maxAgeMs?: number;
	now?: () => number;
	onError?: (error: unknown) => void;
	/**
	 * Applies a `group_invite` or `group_join` from a trusted contact inside the
	 * store transaction (spec/groups.md, "Joining"). Without it they are denied.
	 */
	groupPayload?: (
		tx: Db,
		input: {
			from: string;
			itemId: string;
			payload: GroupInvitePayload | GroupJoinPayload;
			createdMs: number;
		},
	) => void;
	/** The name a notification shows for a group item (by group id). */
	groupName?: (groupId: string) => string | undefined;
}

/**
 * Policy action of a payload kind, or undefined when the policy does not
 * apply. A signal is decided by the message policy (only `allow` accepts it).
 */
export function policyActionFor(kind: string): PolicyAction | undefined {
	if (kind === "message" || kind === "signal") return "message";
	if (kind === "task_request") return "task";
	return undefined;
}

/**
 * Dispatch kind of a payload kind; only new conversation items are assigned.
 * Signals are routed like messages (no dialog, headless instances allowed).
 */
export function dispatchKindFor(kind: string): ItemKind | undefined {
	if (kind === "message" || kind === "signal") return "message";
	if (kind === "task_request") return "task";
	return undefined;
}

/**
 * Kinds a worker sends back about a task this device requested, and kinds a
 * requester sends about a task this device received. Anything else outside
 * the policy (file_transfer, unknown kinds) is never accepted.
 */
const WORKER_REPLY_KINDS: ReadonlySet<string> = new Set([
	"task_progress",
	"task_input_request",
	"task_result",
	"task_declined",
]);

/**
 * True when an item of a kind outside the policy refers to a task this device
 * has with the same contact: a worker reply to a `task_request` this device
 * sent to it; an answer to a `task_input_request` this device sent to it; a
 * cancel of a `task_request` this device received (and did not deny) from it.
 */
export function referencesOwnTask(
	inbox: Pick<Inbox, "hasSentForTask" | "hasReceivedForTask">,
	senderDeviceId: string,
	payload: ItemPayload,
): boolean {
	const taskId = (payload as { taskId?: unknown }).taskId;
	if (typeof taskId !== "string") return false;
	if (WORKER_REPLY_KINDS.has(payload.kind)) {
		return inbox.hasSentForTask(senderDeviceId, taskId, ["task_request"]);
	}
	if (payload.kind === "task_input_answer") {
		return inbox.hasSentForTask(senderDeviceId, taskId, ["task_input_request"]);
	}
	if (payload.kind === "task_cancel") {
		return inbox.hasReceivedForTask(senderDeviceId, taskId, "task_request");
	}
	return false;
}

function notifyKindFor(kind: string): NotifyKind {
	if (kind === "message") return "message";
	if (kind === "task_result") return "result";
	if (kind === "task_input_request") return "question";
	return "task";
}

export interface Receiver {
	handle(envelope: Uint8Array): Promise<DeliveryOutcome>;
	/**
	 * Dispatches and notifies an item stored by another path (a group item);
	 * a dispatch failure leaves it undispatched for `redispatch`.
	 */
	stored(item: InboxItem): void;
	/** Dispatches items that were stored but not dispatched (crash recovery). */
	redispatch(): number;
}

export function createReceiver(options: ReceiverOptions): Receiver {
	const now = options.now ?? Date.now;
	const maxSkewMs = options.maxSkewMs ?? 10 * 60_000;
	const maxAgeMs = options.maxAgeMs ?? MAX_ITEM_AGE_MS;
	const report = (e: unknown) => {
		try {
			options.onError?.(e);
		} catch {
			// ignore
		}
	};

	const dispatch = (item: InboxItem) => {
		const kind = dispatchKindFor(item.kind);
		if (!options.dispatcher || kind === undefined || item.threadId === null) {
			options.inbox.markDispatched(item.senderDeviceId, item.itemId);
			return;
		}
		const effect = item.policyEffect;
		// Denied items never reach the dispatcher (nor are they listed).
		if (effect === "deny" || effect === "none") {
			options.inbox.markDispatched(item.senderDeviceId, item.itemId);
			return;
		}
		const hints = (item.payload as { hints?: IncomingItem["hints"] }).hints;
		const r = options.dispatcher.receive(
			{
				itemId: item.itemId,
				threadId: item.threadId,
				kind,
				senderDeviceId: item.senderDeviceId,
				...(hints ? { hints } : {}),
			},
			{ effect, resultCheck: item.policyResultCheck },
		);
		// Dispatch records are keyed by (sender, item id) like the inbox, so a
		// duplicate is this very item handed over before (a crash between the
		// dispatcher and markDispatched). Anything else is a different item:
		// leave it undispatched and report it.
		if (
			r.duplicate &&
			(r.item.senderDeviceId !== item.senderDeviceId ||
				r.item.itemId !== item.itemId ||
				r.item.threadId !== item.threadId ||
				r.item.kind !== kind)
		) {
			throw new Error("dispatcher holds another item with this id");
		}
		options.inbox.markDispatched(item.senderDeviceId, item.itemId);
	};

	const notify = (item: InboxItem) => {
		// Signals are data for programs: no notification for the user.
		if (
			!options.notifier ||
			item.policyEffect === "deny" ||
			item.kind === "signal"
		) {
			return;
		}
		// The user paused collab on this device: no pop-ups either (the item
		// is stored and waits; the pause is shown in every status).
		try {
			if (readDevicePause(options.store.db) !== null) return;
		} catch {
			// unreadable setting: notify as usual
		}
		const contact = options.contacts.directory.lookup(item.senderDeviceId);
		const group =
			item.memberDeviceId === null
				? undefined
				: options.groupName?.(item.senderDeviceId);
		void options.notifier
			.notify({
				id: `item:${item.senderDeviceId}:${item.itemId}`,
				// Only the local name: the server display name is chosen by the peer.
				senderName: group ?? (contact?.localName || item.senderDeviceId),
				kind: notifyKindFor(item.kind),
			})
			.catch(report);
	};

	return {
		async handle(envelope) {
			options.store.assertCurrent();
			let header: EnvelopeHeader;
			try {
				header = parseEnvelopeHeader(envelope);
			} catch (error) {
				return {
					status: "dropped",
					reason: "malformed",
					...(error instanceof EnvelopeError ? { detail: error.reason } : {}),
				};
			}
			const ids = { senderDeviceId: header.from, itemId: header.itemId };
			if (header.to !== options.deviceId) {
				return {
					status: "dropped",
					reason: "rejected",
					detail: "wrong_recipient",
					...ids,
				};
			}
			const known = options.contacts.get(header.from);
			if (!known) {
				return { status: "dropped", reason: "unknown_sender", ...ids };
			}
			// Untrusted senders: ack (frees the delivery window) and drop unopened.
			const ackAndDrop = (
				reason: "removed_contact" | "needs_reconnecting" | "unverified",
			): DeliveryOutcome => {
				options.ack(header.from, header.itemId);
				return { status: "dropped", reason, acked: true, ...ids };
			};
			if (known.status === "removed") return ackAndDrop("removed_contact");
			if (known.status === "needs_reconnecting") {
				return ackAndDrop("needs_reconnecting");
			}
			const contact = options.contacts.trusted(header.from);
			if (!contact) return ackAndDrop("unverified");
			let opened: { header: EnvelopeHeader; payload: ItemPayload };
			try {
				opened = await openEnvelope({
					bytes: envelope,
					recipientKeys: options.keys,
					recipientDeviceId: options.deviceId,
					senderSigningPublicKey: contact.signingPublicKey,
					senderEncryptionPublicKey: contact.encryptionPublicKey,
					maxSkewMs,
					maxAgeMs,
					now: now(),
					replayGuard: options.replayGuard,
				});
			} catch (error) {
				if (error instanceof EnvelopeError && error.reason === "replay") {
					// Remembered in this process; ack only if the store holds it.
					if (options.inbox.has(header.from, header.itemId)) {
						options.ack(header.from, header.itemId);
						return { status: "duplicate", ...ids };
					}
					// Remembered, but neither stored nor tombstoned (removed outside
					// the inbox API, or its tombstone expired): open again without
					// the guard rather than ack an item that is not stored.
					try {
						opened = await openEnvelope({
							bytes: envelope,
							recipientKeys: options.keys,
							recipientDeviceId: options.deviceId,
							senderSigningPublicKey: contact.signingPublicKey,
							senderEncryptionPublicKey: contact.encryptionPublicKey,
							maxSkewMs,
							maxAgeMs,
							now: now(),
						});
					} catch (again) {
						return {
							status: "dropped",
							reason: "rejected",
							...ids,
							...(again instanceof EnvelopeError
								? { detail: again.reason }
								: {}),
						};
					}
				} else {
					return {
						status: "dropped",
						reason: "rejected",
						...ids,
						...(error instanceof EnvelopeError ? { detail: error.reason } : {}),
					};
				}
			}
			const { payload } = opened;
			if (payload.kind === "receipt") {
				let updated: string[];
				try {
					const at = now();
					updated = options.store.db.transaction((tx) =>
						options.inbox.applyReceipt(
							tx,
							header.from,
							payload.state,
							payload.itemIds,
							at,
						),
					);
				} catch (error) {
					report(error);
					return { status: "dropped", reason: "store_failed", ...ids };
				}
				options.replayGuard.remember(header.from, header.itemId);
				options.ack(header.from, header.itemId);
				return {
					status: "receipt",
					...ids,
					state: payload.state,
					itemIds: [...payload.itemIds],
					updated,
				};
			}
			if (
				options.groupPayload &&
				(payload.kind === "group_invite" || payload.kind === "group_join")
			) {
				const apply = options.groupPayload;
				try {
					options.store.db.transaction((tx) =>
						apply(tx, {
							from: header.from,
							itemId: header.itemId,
							payload,
							createdMs: opened.header.createdMs,
						}),
					);
				} catch (error) {
					report(error);
					return { status: "dropped", reason: "store_failed", ...ids };
				}
				options.replayGuard.remember(header.from, header.itemId);
				options.ack(header.from, header.itemId);
				return {
					status: "group",
					senderDeviceId: header.from,
					itemId: header.itemId,
					kind: payload.kind,
				};
			}
			const action = policyActionFor(payload.kind);
			let effect: PolicyEffectRecord = "none";
			let resultCheck = false;
			if (action === undefined) {
				try {
					if (!referencesOwnTask(options.inbox, header.from, payload)) {
						effect = "deny";
					}
				} catch (error) {
					report(error);
					effect = "deny";
				}
			} else {
				try {
					const decision = evaluatePolicy(
						options.store,
						options.contacts.directory,
						{ deviceId: header.from, action },
					);
					effect = decision.effect;
					resultCheck = decision.resultCheck;
					// Signals are never held for a dialog: only `allow` accepts them.
					if (payload.kind === "signal") {
						if (effect !== "allow") effect = "deny";
						resultCheck = false;
					}
				} catch (error) {
					report(error);
					effect = "deny";
				}
			}
			let inserted: boolean;
			const receivedAt = now();
			try {
				inserted = options.store.db.transaction((tx) =>
					options.inbox.insert(
						tx,
						{
							senderDeviceId: header.from,
							itemId: header.itemId,
							payload,
							deliveryClass: opened.header.deliveryClass,
							createdMs: opened.header.createdMs,
							policyEffect: effect,
							policyResultCheck: resultCheck,
							needsDialog:
								effect !== "none" && deriveNeedsDialog({ effect, resultCheck }),
							receiptsOff:
								payload.kind === "message" &&
								!sendsReceiptsTo(options.store.db, header.from),
						},
						receivedAt,
					),
				);
			} catch (error) {
				report(error);
				return { status: "dropped", reason: "store_failed", ...ids };
			}
			options.replayGuard.remember(header.from, header.itemId);
			options.ack(header.from, header.itemId);
			if (!inserted) return { status: "duplicate", ...ids };
			if (effect === "deny") {
				const taskId = (payload as { taskId?: unknown }).taskId;
				return {
					status: "denied",
					...ids,
					kind: payload.kind,
					...(typeof taskId === "string" ? { taskId } : {}),
				};
			}
			const item = options.inbox.get(header.from, header.itemId);
			if (!item) return { status: "duplicate", ...ids };
			try {
				dispatch(item);
			} catch (error) {
				// Stays undispatched; redispatch() retries it.
				report(error);
			}
			notify(item);
			return { status: "stored", item };
		},
		stored(item) {
			try {
				dispatch(item);
			} catch (error) {
				report(error);
			}
			notify(item);
		},
		redispatch() {
			let count = 0;
			for (const item of options.inbox.undispatched()) {
				try {
					dispatch(item);
					count++;
				} catch (error) {
					report(error);
				}
			}
			return count;
		},
	};
}
