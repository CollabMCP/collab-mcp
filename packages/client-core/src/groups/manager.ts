// Group chats on the device (spec/groups.md): MLS state per group, invitations,
// commits through the relay, and group items into the inbox.
//
// One writer per group: every MLS operation runs inside one store transaction
// (read the state, run the synchronous MLS call, write the new state), so the
// processes of a device never use the same state twice (an encryption reusing a
// secret-tree generation would reuse an AEAD key and nonce). Network calls run
// outside transactions. A commit stays pending in the group row until the relay
// accepts it (then it is merged) or refuses it (then it is cleared); a pending
// commit is resent after a restart (the relay answers a resend of the accepted
// commit again).

import { randomBytes } from "@collabmcp/crypto";
import {
	clearPendingCommit,
	commitGroup,
	createGroup,
	createKeyPackage,
	disposeMlsIdentity,
	encryptGroupMessage,
	exportGroupInfo,
	type GroupMember,
	generateMlsIdentity,
	groupMembers,
	inspectKeyPackage,
	joinFromWelcome,
	MlsError,
	type MlsIdentity,
	mergePendingCommit,
	processGroupMessage,
	proposeLeave,
	resyncGroup,
	unwrapMlsIdentity,
	wrapMlsIdentity,
} from "@collabmcp/crypto/mls";
import {
	base64UrlDecode,
	base64UrlEncode,
	decodeCanonical,
	type ErrorFrame,
	encodeCanonical,
	GroupConnectInvite,
	type GroupInvitePayload,
	GroupItemFrame,
	type GroupJoinPayload,
	GroupPayload,
	type ItemData,
	MAX_INVITE_HANDLES,
	type MessagePayload,
	newId,
	type OutgoingFrame,
	type RawFrame,
	type TaskHints,
} from "@collabmcp/protocol";
import type { ContactBook } from "../contacts/contacts.ts";
import { deriveNeedsDialog } from "../dispatch/rules.ts";
import type { Inbox, InboxItem } from "../inbox/inbox.ts";
import { NetError } from "../net/errors.ts";
import { evaluatePolicy } from "../policy/rules.ts";
import type { Db } from "../store/db.ts";
import type { DeviceIdentity } from "../store/device.ts";
import type { Store } from "../store/store.ts";
import {
	addEvent,
	addKnownDevices,
	answeredOutgoing,
	type GroupEventRow,
	type GroupPolicy,
	type GroupRow,
	type InviteRow,
	insertGroup,
	insertMlsIdentity,
	insertRequest,
	insertReview,
	listEvents,
	listGroups,
	listInvites,
	listRequests,
	listReviews,
	type RequestRow,
	type ReviewRow,
	readGroup,
	readInvite,
	readKnownDevices,
	readMlsIdentity,
	readOutgoing,
	readRequest,
	setGroupFields,
	setInvite,
	setOutgoing,
	setPending,
	setRequest,
	setReview,
	upsertInvite,
	upsertOutgoing,
	writeState,
} from "./store.ts";

/** A relay answer that does not come this long after a group frame counts as lost. */
export const GROUP_REQUEST_TIMEOUT_MS = 30_000;
/** A pending commit older than this is resent (or cleared) on the next occasion. */
export const PENDING_COMMIT_RETRY_MS = 30_000;
/** Each device updates its leaf (new keys) at least this often. */
export const LEAF_REFRESH_MS = 7 * 24 * 60 * 60 * 1000;
/** Devices of one person in a group (spec/groups.md, "Own devices"). */
export const MAX_DEVICES_PER_PERSON = 10;
/** Members commit a departure one after another, this far apart by leaf order. */
export const PROPOSAL_STAGGER_MS = 3_000;
/** Private keys of an accepted invitation are deleted after this long (spec: 24 h). */
export const KEY_PACKAGE_LIFETIME_MS = 24 * 60 * 60 * 1000;
/** User-requested changes are tried this many more times when the group moved on. */
const RETRIES = 4;
const SETTLE_MS = 250;
const ADD_RETRIES = 8;

export class GroupError extends Error {
	readonly code: string;
	constructor(code: string, message: string) {
		super(message);
		this.name = "GroupError";
		this.code = code;
	}
}

/** What the session tells the group manager about (and what it emits back). */
export type GroupEvent =
	| { type: "invite"; invite: InviteRow }
	| { type: "joined"; groupId: string; name: string }
	/** A member asks the admins to add a contact (admin devices only). */
	| { type: "request"; request: RequestRow }
	/** A device added by one of this person's removed devices: keep it? */
	| { type: "review"; review: ReviewRow }
	| { type: "event"; event: GroupEventRow }
	| { type: "warning"; message: string };

export interface GroupMemberView {
	deviceId: string;
	personId: string;
	addedBy: string;
	admin: boolean;
	/** This device. */
	self: boolean;
	/** The local name when the device is a trusted contact (or this device). */
	name: string | undefined;
}

export interface GroupView {
	groupId: string;
	name: string;
	status: GroupRow["status"];
	epoch: number;
	policy: GroupPolicy;
	admin: boolean;
	members: GroupMemberView[];
	/** Distinct persons in the group. */
	people: number;
}

export interface GroupSendInput {
	groupId: string;
	text: string;
	threadId?: string;
	replyTo?: string;
	hints?: TaskHints;
	data?: ItemData;
	itemId?: string;
}

export interface GroupDeps {
	store: Store;
	device: DeviceIdentity;
	contacts: ContactBook;
	inbox: Inbox;
	now: () => number;
	/** Sends a 1:1 payload to a trusted contact (an invitation or its answer). */
	sendPayload(
		to: string,
		payload: GroupInvitePayload | GroupJoinPayload,
	): Promise<{ itemId: string }>;
	sendFrame(frame: OutgoingFrame): boolean;
	/** Hands a stored group item to the dispatcher and the notifier. */
	stored(item: InboxItem): void;
	emit(event: GroupEvent): void;
	/** GET /v1/groups/:id/info: the relay's latest GroupInfo (for resyncs). */
	fetchGroupInfo(
		groupId: string,
	): Promise<{ epoch: number; groupInfo: Uint8Array }>;
	/** GET /v1/groups/:id/devices: revocation states of the roster. */
	fetchGroupDevices(groupId: string): Promise<{
		devices: { deviceId: string; revoked: boolean; handle?: string }[];
	}>;
}

export interface GroupManager {
	list(): GroupView[];
	get(groupId: string): GroupView | undefined;
	/** Finds groups by id or by name (case-insensitive). */
	find(nameOrId: string): GroupView[];
	create(name: string): Promise<GroupView>;
	/** Invites a trusted contact (admins only in this version). */
	invite(groupId: string, contactDeviceId: string): Promise<void>;
	invites(): InviteRow[];
	/** Accepts an invitation (the user's decision): sends a key package. */
	acceptInvite(groupId: string, inviterDevice: string): Promise<void>;
	declineInvite(groupId: string, inviterDevice: string): Promise<void>;
	send(input: GroupSendInput): Promise<{ itemId: string; threadId: string }>;
	/** Leaves the group (a SelfRemove; another member commits it). */
	leave(groupId: string): Promise<void>;
	/** Devices added by one of this person's removed devices, to keep or remove. */
	reviews(groupId?: string): ReviewRow[];
	/** Keeps a reviewed device (the user decided); removing it is `remove`. */
	keep(groupId: string, deviceId: string): void;
	/** Removes member devices (admins only). */
	remove(groupId: string, deviceIds: readonly string[]): Promise<void>;
	/** Changes who are admins (admins only): device ids. */
	setAdmins(groupId: string, deviceIds: readonly string[]): Promise<void>;
	setPolicy(groupId: string, policy: GroupPolicy): void;
	/** Group connect code, owner (an admin): the sealed invitation's content. */
	windowInvitation(groupId: string): Uint8Array;
	/** Group connect code, typer: records the accepted invitation, returns a key package. */
	windowKeyPackage(
		invite: GroupConnectInvite,
		ownerDeviceId: string,
	): Uint8Array;
	/** Group connect code, owner: adds the device the code verified. */
	windowAdd(
		groupId: string,
		deviceId: string,
		keyPackage: Uint8Array,
	): Promise<void>;
	/** Pending add requests (admin devices). */
	requests(groupId?: string): RequestRow[];
	/** Approves a request (the admin's user decided): adds the device. */
	approveRequest(groupId: string, requestId: string): Promise<void>;
	declineRequest(groupId: string, requestId: string): void;
	events(groupId: string, limit?: number): GroupEventRow[];
	/** Applies a `group_invite`/`group_join` inside the receive transaction. */
	applyPayload(
		tx: Db,
		input: {
			from: string;
			itemId: string;
			payload: GroupInvitePayload | GroupJoinPayload;
			createdMs: number;
		},
	): void;
	/** Handles one `group_item` frame from the delivery queue (acks it). */
	handleItem(frame: RawFrame): Promise<void>;
	/** Session events the manager listens to. */
	onFrame(frame: RawFrame): void;
	onServerError(error: ErrorFrame): void;
	/** After a (re)connect and after invitation answers: pending work. */
	resume(): Promise<void>;
	/** Rejoins from the relay's GroupInfo with an external commit (recovery). */
	resync(groupId: string): Promise<void>;
	name(groupId: string): string | undefined;
	close(): void;
}

type Answer =
	| { ok: true; epoch: number }
	| { ok: false; code: string; message: string };

const hex = (b: Uint8Array) =>
	Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const fromHex = (s: string) =>
	Uint8Array.from(s.match(/../g) ?? [], (h) => Number.parseInt(h, 16));

export function createGroupManager(deps: GroupDeps): GroupManager {
	const { store, device, now } = deps;
	const db = store.db;
	const mlsKey = device.mlsKey;
	let identity: MlsIdentity | undefined;
	let closed = false;
	const waiting = new Map<
		string,
		{ resolve: (a: Answer) => void; timer: ReturnType<typeof setTimeout> }
	>();
	/** Groups with a commit in flight from this process. */
	const committing = new Set<string>();
	/** Group codes opened here: the person id offered to the joiner. */
	const windowPersons = new Map<string, string>();

	const warn = (message: string) => deps.emit({ type: "warning", message });
	const event = (
		tx: Db,
		groupId: string,
		kind: string,
		detail: Record<string, unknown>,
	) => {
		const e = addEvent(tx, groupId, kind, detail, now());
		after.push(() => deps.emit({ type: "event", event: e }));
	};
	/** Emits queued after the transaction committed. */
	let after: (() => void)[] = [];
	const tx = <T>(fn: (tx: Db) => T): T => {
		// The identity may need its own transaction: never inside another one.
		mlsIdentity();
		after = [];
		const out = db.transaction(fn);
		const run = after;
		after = [];
		for (const f of run) f();
		return out;
	};

	/** This device's MLS identity: created once, wrapped under the MLS key. */
	const mlsIdentity = (): MlsIdentity => {
		if (closed) throw new GroupError("closed", "the session is closed");
		if (identity) return identity;
		const stored = readMlsIdentity(db);
		if (stored) {
			identity = unwrapMlsIdentity(stored, mlsKey, device.keys);
			return identity;
		}
		const fresh = generateMlsIdentity(device.keys, now());
		const winner = db.transaction((t) => {
			const again = readMlsIdentity(t);
			if (again) return again;
			insertMlsIdentity(t, wrapMlsIdentity(fresh, mlsKey), now());
			return undefined;
		});
		if (winner) {
			disposeMlsIdentity(fresh);
			identity = unwrapMlsIdentity(winner, mlsKey, device.keys);
		} else {
			identity = fresh;
		}
		return identity;
	};

	const membersOf = (row: GroupRow): GroupMember[] =>
		groupMembers({ state: row.state, mlsKey, groupId: row.groupId }).members;

	const view = (row: GroupRow): GroupView => {
		let members: GroupMember[] = [];
		if (row.status === "active") {
			try {
				members = membersOf(row);
			} catch {
				members = [];
			}
		}
		const me = members.find((m) => m.deviceId === device.deviceId);
		return {
			groupId: row.groupId,
			name: row.name,
			status: row.status,
			epoch: row.epoch,
			policy: row.policy,
			admin: me?.admin === true,
			people: new Set(members.map((m) => m.personId)).size,
			members: members.map((m) => ({
				deviceId: m.deviceId,
				personId: m.personId,
				addedBy: m.addedBy,
				admin: m.admin,
				self: m.deviceId === device.deviceId,
				name:
					m.deviceId === device.deviceId
						? "you"
						: deps.contacts.trusted(m.deviceId)?.localName || undefined,
			})),
		};
	};

	const active = (groupId: string): GroupRow => {
		const row = readGroup(db, groupId);
		if (row?.status !== "active") {
			throw new GroupError("not_found", "no such group");
		}
		return row;
	};

	/** Sends a group frame and waits for `group_accepted` or an `error`. */
	const request = (frame: Record<string, unknown>): Promise<Answer> => {
		const ref = newId();
		return new Promise((resolve) => {
			const timer = setTimeout(() => {
				waiting.delete(ref);
				resolve({ ok: false, code: "timeout", message: "no answer" });
			}, GROUP_REQUEST_TIMEOUT_MS);
			(timer as { unref?: () => void }).unref?.();
			waiting.set(ref, { resolve, timer });
			if (!deps.sendFrame({ ...frame, ref } as unknown as OutgoingFrame)) {
				clearTimeout(timer);
				waiting.delete(ref);
				resolve({ ok: false, code: "not_connected", message: "not connected" });
			}
		});
	};

	const failed = (a: Answer): never => {
		if (a.ok) throw new Error("unreachable");
		if (a.code === "not_connected") throw new NetError("not_connected");
		throw new GroupError(a.code, a.message);
	};

	// ---- commits ----

	/**
	 * Builds a commit with `changes` on the current state and sends it; merges
	 * it when the relay accepts it. Returns false when another commit came
	 * first (the caller may retry after processing it).
	 */
	const runCommit = async (
		groupId: string,
		changes: {
			adds?: Uint8Array[];
			removes?: number[];
			admins?: string[];
			revoked?: string[];
		},
		onAccepted?: (t: Db) => void,
	): Promise<boolean> => {
		if (committing.has(groupId)) {
			throw new GroupError("busy", "another change of this group is under way");
		}
		committing.add(groupId);
		try {
			const built = tx((t) => {
				const row = readGroup(t, groupId);
				if (row?.status !== "active") {
					throw new GroupError("not_found", "no such group");
				}
				if (row.pending) {
					throw new GroupError("busy", "a change of this group is under way");
				}
				const out = commitGroup({
					state: row.state,
					identity: mlsIdentity(),
					mlsKey,
					groupId,
					...(changes.adds ? { adds: changes.adds } : {}),
					...(changes.removes ? { removes: changes.removes } : {}),
					...(changes.admins ? { admins: changes.admins } : {}),
					...(changes.revoked ? { revoked: changes.revoked } : {}),
				});
				if (!writeState(t, groupId, row.version, { state: out.state }, now())) {
					throw new GroupError("busy", "the group changed meanwhile");
				}
				const pending = {
					commit: out.commit,
					groupInfo: out.groupInfo,
					welcome: out.welcome ?? null,
					epoch: row.epoch,
					ref: newId(),
					at: now(),
				};
				setPending(t, groupId, pending);
				return pending;
			});
			return await sendPending(groupId, built, onAccepted);
		} finally {
			committing.delete(groupId);
		}
	};

	/** Sends a pending commit and applies the relay's answer. */
	const sendPending = async (
		groupId: string,
		pending: NonNullable<GroupRow["pending"]>,
		onAccepted?: (t: Db) => void,
		resend = false,
	): Promise<boolean> => {
		const answer = await request({
			t: "group_commit",
			groupId,
			epoch: pending.epoch,
			commit: pending.commit,
			groupInfo: pending.groupInfo,
			...(pending.welcome ? { welcome: pending.welcome } : {}),
		});
		if (
			!answer.ok &&
			(answer.code === "timeout" || answer.code === "not_connected")
		) {
			// Unknown outcome: kept pending, resent on the next resume.
			failed(answer);
		}
		return tx((t) => {
			const row = readGroup(t, groupId);
			if (!row?.pending || row.pending.ref !== pending.ref) return false;
			if (answer.ok) {
				const before = membersOf(row);
				const state = mergePendingCommit({ state: row.state, mlsKey, groupId });
				writeState(
					t,
					groupId,
					row.version,
					{ state, epoch: answer.epoch },
					now(),
				);
				setPending(t, groupId, null);
				onAccepted?.(t);
				afterRosterChange(t, groupId, before, state, row.personId);
				// Requests for people who are members now are done (also when the
				// answer to this commit was lost and it was resent).
				const people = new Set(
					groupMembers({ state, mlsKey, groupId }).members.map(
						(m) => m.personId,
					),
				);
				for (const q of listRequests(t, groupId)) {
					if (people.has(q.personId))
						setRequest(t, groupId, q.requestId, "done");
				}
				return true;
			}
			const state = clearPendingCommit({ state: row.state, mlsKey, groupId });
			writeState(t, groupId, row.version, { state }, now());
			setPending(t, groupId, null);
			if (answer.code === "conflict") {
				// A resend refused as stale: the first send may have been accepted
				// with another commit on top. Only a resync is safe then.
				if (resend) after.push(() => void resyncLater(groupId));
				return false;
			}
			failed(answer);
			return false;
		});
	};

	const resyncLater = (groupId: string) =>
		resync(groupId).catch((e) => warn(`group resync: ${(e as Error).message}`));

	/**
	 * Settles a pending commit of the group before items of a later epoch are
	 * handled: resends it (the relay answers an accepted one again) and merges
	 * or clears it; a stale resend resyncs.
	 */
	const resolvePending = async (groupId: string) => {
		const row = readGroup(db, groupId);
		if (!row?.pending) return;
		try {
			await sendPending(groupId, row.pending, undefined, true);
		} catch {
			// unknown outcome (offline): the item handling continues
		}
	};

	/**
	 * Checks a key package before it is committed: the expected device (when
	 * known), the person id that was offered, and the device named as added-by.
	 */
	const expectKeyPackage = (
		keyPackage: Uint8Array,
		expected: { deviceId?: string; personId: string; addedBy: string },
	) => {
		let info: ReturnType<typeof inspectKeyPackage>;
		try {
			info = inspectKeyPackage(keyPackage);
		} catch {
			throw new GroupError(
				"invalid_key_package",
				"the key package is not valid",
			);
		}
		if (
			(expected.deviceId !== undefined &&
				info.deviceId !== expected.deviceId) ||
			info.personId !== expected.personId ||
			info.addedBy !== expected.addedBy
		) {
			throw new GroupError(
				"invalid_key_package",
				"the key package is not the one that was offered",
			);
		}
		return info;
	};

	/** Adds the invitees that answered with a key package. */
	const addAnswered = async (groupId?: string) => {
		const retry = new Set<string>();
		for (const o of answeredOutgoing(db, groupId)) {
			if (!o.keyPackage) continue;
			const row = readGroup(db, o.groupId);
			if (row?.status !== "active") continue;
			if (row.pending) {
				retry.add(o.groupId);
				continue;
			}
			const members = membersOf(row);
			// Added already (a resent commit whose answer was lost).
			if (members.some((m) => m.deviceId === o.inviteeDevice)) {
				tx((t) =>
					setOutgoing(t, o.groupId, o.inviteeDevice, "added", null, now()),
				);
				continue;
			}
			try {
				expectKeyPackage(o.keyPackage, {
					deviceId: o.inviteeDevice,
					personId: o.personId,
					addedBy: device.deviceId,
				});
			} catch (error) {
				tx((t) => {
					setOutgoing(t, o.groupId, o.inviteeDevice, "declined", null, now());
					event(t, o.groupId, "add_failed", {
						device: o.inviteeDevice,
						reason: (error as Error).message,
					});
				});
				continue;
			}
			const me = members.find((m) => m.deviceId === device.deviceId);
			// Not an admin, and not this person's own device: ask the admins.
			if (!me?.admin && o.personId !== row.personId) {
				await requestAdd(row, o).catch((e) =>
					warn(`group request: ${(e as Error).message}`),
				);
				continue;
			}
			try {
				const ok = await runCommit(o.groupId, { adds: [o.keyPackage] }, (t) => {
					setOutgoing(t, o.groupId, o.inviteeDevice, "added", null, now());
					event(t, o.groupId, "added", {
						device: o.inviteeDevice,
						by: device.deviceId,
						verification:
							deps.contacts.trusted(o.inviteeDevice)?.keySource === "vouched"
								? "vouched"
								: o.personId === row.personId
									? "own_device"
									: "verified",
					});
				});
				// Another commit came first: try again on the new state.
				if (!ok) retry.add(o.groupId);
			} catch (error) {
				if (error instanceof GroupError && error.code === "busy") {
					retry.add(o.groupId);
					continue;
				}
				// Unknown outcome: the commit stays pending and is resent.
				if (
					error instanceof NetError ||
					(error instanceof GroupError && error.code === "timeout")
				) {
					continue;
				}
				if (error instanceof MlsError || error instanceof GroupError) {
					tx((t) => {
						setOutgoing(t, o.groupId, o.inviteeDevice, "declined", null, now());
						event(t, o.groupId, "add_failed", {
							device: o.inviteeDevice,
							reason: error.message,
						});
					});
					continue;
				}
				throw error;
			}
		}
		if (groupId !== undefined && !retry.has(groupId))
			addRetries.delete(groupId);
		for (const g of retry) scheduleAdd(g);
	};

	/**
	 * Tries the answered invitations of a group again shortly (its commit lost
	 * a race or the group was busy); a few times, then the next commit or
	 * connect triggers it.
	 */
	const addRetries = new Map<string, number>();
	const scheduleAdd = (groupId: string) => {
		const n = addRetries.get(groupId) ?? 0;
		if (closed || n >= ADD_RETRIES) {
			addRetries.delete(groupId);
			return;
		}
		addRetries.set(groupId, n + 1);
		const timer = setTimeout(
			() => {
				void addAnswered(groupId).catch(() => {});
			},
			SETTLE_MS * (n + 1) * 2,
		);
		(timer as { unref?: () => void }).unref?.();
	};

	/** Posts an `add_request` with the invitee's key package to the group. */
	const requestAdd = async (
		row: GroupRow,
		o: {
			groupId: string;
			inviteeDevice: string;
			personId: string;
			keyPackage: Uint8Array | null;
		},
	) => {
		if (!o.keyPackage) return;
		const handle = deps.contacts.trusted(o.inviteeDevice)?.handle;
		const plaintext = encodeCanonical(
			GroupPayload.parse({
				kind: "add_request",
				keyPackage: base64UrlEncode(o.keyPackage),
				personId: o.personId,
				...(handle?.handle ? { handle: handle.handle } : {}),
			}),
		);
		const enc = tx((t) => {
			const r = active(row.groupId);
			const out = encryptGroupMessage({
				state: r.state,
				identity: mlsIdentity(),
				mlsKey,
				groupId: r.groupId,
				plaintext,
			});
			writeState(t, r.groupId, r.version, { state: out.state }, now());
			return { message: out.message, epoch: r.epoch };
		});
		const answer = await request({
			t: "group_send",
			groupId: row.groupId,
			epoch: enc.epoch,
			itemId: newId(),
			message: enc.message,
		});
		if (!answer.ok) failed(answer);
		tx((t) => {
			setOutgoing(
				t,
				o.groupId,
				o.inviteeDevice,
				"requested",
				o.keyPackage,
				now(),
			);
			event(t, o.groupId, "requested", { device: o.inviteeDevice });
		});
	};

	/** Commits pending self-removals of other members (any member may). */
	const commitProposals = async (groupId: string) => {
		// Every member may commit a departure; the lowest leaves go first and
		// the others only if nobody did (a commit advances the epoch).
		const row = readGroup(db, groupId);
		if (!row) return;
		const rank = membersOf(row)
			.sort((a, b) => a.index - b.index)
			.findIndex((m) => m.deviceId === device.deviceId);
		if (rank > 0) {
			await new Promise((r) => {
				const timer = setTimeout(r, Math.min(rank, 10) * PROPOSAL_STAGGER_MS);
				(timer as { unref?: () => void }).unref?.();
			});
			if (closed || readGroup(db, groupId)?.epoch !== row.epoch) return;
		}
		try {
			await runCommit(groupId, {});
		} catch (error) {
			if (error instanceof GroupError && error.code === "busy") return;
			if (error instanceof NetError) return;
			warn(`group commit: ${(error as Error).message}`);
		}
	};

	/**
	 * After a commit that removed devices of this person: the devices they had
	 * added are for the user to review (keep or remove). Also remembers every
	 * device seen in the roster (own devices among them are not invited back).
	 */
	const afterRosterChange = (
		t: Db,
		groupId: string,
		before: readonly GroupMember[],
		state: Uint8Array,
		myPerson: string,
	) => {
		const now_ = groupMembers({ state, mlsKey, groupId }).members;
		addKnownDevices(
			t,
			groupId,
			[...before, ...now_].map((m) => m.deviceId),
		);
		const gone = before.filter(
			(m) =>
				m.personId === myPerson &&
				m.deviceId !== device.deviceId &&
				!now_.some((a) => a.deviceId === m.deviceId),
		);
		for (const g of gone) {
			for (const m of now_) {
				if (m.addedBy !== g.deviceId || m.deviceId === device.deviceId)
					continue;
				if (
					insertReview(t, {
						groupId,
						deviceId: m.deviceId,
						removedAdder: g.deviceId,
						at: now(),
					})
				) {
					const review = listReviews(t, groupId).find(
						(r) => r.deviceId === m.deviceId,
					);
					if (review) after.push(() => deps.emit({ type: "review", review }));
				}
			}
		}
		// Reviews of devices that are gone themselves are done.
		for (const r of listReviews(t, groupId)) {
			if (!now_.some((m) => m.deviceId === r.deviceId)) {
				setReview(t, groupId, r.deviceId, "gone");
			}
		}
	};

	// ---- recovery and housekeeping ----

	/** The relay-attested handles of the members (labels only), for an invitation. */
	const handlesOf = async (groupId: string): Promise<string[]> => {
		try {
			const list = await deps.fetchGroupDevices(groupId);
			const handles = new Set<string>();
			for (const d of list.devices) {
				if (d.handle && !d.revoked) handles.add(d.handle);
			}
			return [...handles].slice(0, MAX_INVITE_HANDLES);
		} catch {
			return [];
		}
	};

	/** Revoked roster devices per the relay; undefined when it cannot be asked. */
	const revokedIn = async (groupId: string): Promise<string[] | undefined> => {
		try {
			const list = await deps.fetchGroupDevices(groupId);
			return list.devices.filter((d) => d.revoked).map((d) => d.deviceId);
		} catch {
			return undefined;
		}
	};

	/**
	 * Rejoins with an external commit from the relay's latest GroupInfo,
	 * replacing this device's own leaf with the same person (spec/groups.md,
	 * "Resync"). A GroupInfo older than the last epoch this device knew is refused.
	 */
	const resync = async (groupId: string): Promise<void> => {
		if (committing.has(groupId)) return;
		committing.add(groupId);
		try {
			for (let attempt = 0; attempt < 3; attempt++) {
				const row = active(groupId);
				const info = await deps.fetchGroupInfo(groupId);
				const out = resyncGroup({
					identity: mlsIdentity(),
					mlsKey,
					groupId,
					groupInfo: info.groupInfo,
					personId: fromHex(row.personId),
					addedBy: row.addedBy,
					minEpoch: row.epoch,
				});
				const answer = await request({
					t: "group_commit",
					groupId,
					epoch: info.epoch,
					commit: out.commit,
					groupInfo: out.groupInfo,
				});
				if (answer.ok) {
					tx((t) => {
						const now_ = readGroup(t, groupId);
						if (!now_) return;
						writeState(
							t,
							groupId,
							now_.version,
							{ state: out.state, epoch: answer.epoch },
							now(),
						);
						setPending(t, groupId, null);
						event(t, groupId, "resynced", { epoch: answer.epoch });
					});
					return;
				}
				if (answer.code !== "conflict") failed(answer);
			}
			throw new GroupError(
				"conflict",
				"the group keeps changing; resync later",
			);
		} finally {
			committing.delete(groupId);
		}
	};

	/** Invites this person's confirmed own devices that are not in the group. */
	const inviteOwnDevices = async (groupId: string) => {
		const row = readGroup(db, groupId);
		if (row?.status !== "active" || row.leaving) return;
		const members = membersOf(row);
		const me = members.find((m) => m.deviceId === device.deviceId);
		if (!me) return;
		tx((t) =>
			addKnownDevices(
				t,
				groupId,
				members.map((m) => m.deviceId),
			),
		);
		const known = new Set(readKnownDevices(db, groupId));
		const mine = members.filter((m) => m.personId === me.personId).length;
		let room = MAX_DEVICES_PER_PERSON - mine;
		for (const c of deps.contacts.list()) {
			if (room <= 0) break;
			if (!c.ownDeviceConfirmed || !deps.contacts.trusted(c.deviceId)) continue;
			if (members.some((m) => m.deviceId === c.deviceId)) continue;
			// Once in the group (then removed, or left): never invited back by
			// itself; that is the user's decision (groups action invite).
			if (known.has(c.deviceId)) continue;
			const o = readOutgoing(db, groupId, c.deviceId);
			if (o) continue;
			const sent = await deps.sendPayload(c.deviceId, {
				kind: "group_invite",
				groupId,
				groupName: row.name,
				personId: row.personId,
				memberCount: new Set(members.map((m) => m.personId)).size,
				byAdmin: me.admin,
				memberHandles: [],
			});
			tx((t) =>
				upsertOutgoing(t, {
					groupId,
					inviteeDevice: c.deviceId,
					itemId: sent.itemId,
					personId: row.personId,
					status: "sent",
					sentAt: now(),
				}),
			);
			room--;
		}
	};

	/** Last time this device refreshed its leaf in the group (or joined it). */
	const lastRefresh = (groupId: string, joinedAt: number) => {
		const e = listEvents(db, groupId, 200).find(
			(x) => x.kind === "refreshed" || x.kind === "resynced",
		);
		return e ? e.at : joinedAt;
	};

	/** An update commit of this device's own leaf (new keys). */
	const refresh = async (groupId: string) => {
		const ok = await runCommit(groupId, {}, (t) =>
			event(t, groupId, "refreshed", {}),
		);
		if (!ok) return;
	};

	/** Right after joining: a fresh leaf, then the person's other devices. */
	const afterJoin = async (groupId: string) => {
		const row = readGroup(db, groupId);
		if (row?.status !== "active") return;
		try {
			await refresh(groupId);
		} catch (error) {
			if (!(error instanceof GroupError && error.code === "busy")) throw error;
		}
		await inviteOwnDevices(groupId);
	};

	/**
	 * Per group after a connect: remove revoked non-admin devices, refresh the
	 * own leaf when due, and invite own devices linked since that were never in
	 * the group (a removed or departed own device is never invited back).
	 */
	const housekeeping = async (groupId: string) => {
		const row = readGroup(db, groupId);
		if (row?.status !== "active" || row.leaving || row.pending) return;
		const revoked = (await revokedIn(groupId)) ?? [];
		if (revoked.length > 0) {
			const members = membersOf(row);
			// Only non-admin devices: the relay's word is enough to remove those,
			// never an admin (spec/groups.md, "Security and privacy").
			const removable = members.filter(
				(m) =>
					revoked.includes(m.deviceId) &&
					m.deviceId !== device.deviceId &&
					!m.admin,
			);
			if (removable.length > 0) {
				try {
					await runCommit(
						groupId,
						{ removes: removable.map((m) => m.index), revoked },
						(t) =>
							event(t, groupId, "removed_revoked", {
								devices: removable.map((m) => m.deviceId),
							}),
					);
				} catch (error) {
					if (!(error instanceof GroupError && error.code === "busy")) {
						warn(`remove revoked: ${(error as Error).message}`);
					}
				}
				return;
			}
		}
		if (now() - lastRefresh(groupId, row.joinedAt) > LEAF_REFRESH_MS) {
			await refresh(groupId).catch(() => {});
		}
		// A device the person linked since (never in this group) follows.
		await inviteOwnDevices(groupId).catch((e) =>
			warn(`group own devices: ${(e as Error).message}`),
		);
	};

	// ---- group items ----

	const ack = (frame: GroupItemFrame) => {
		deps.sendFrame({
			t: "ack",
			from: frame.sender,
			itemId: frame.itemId,
		} as OutgoingFrame);
	};

	const policyEffect = (row: GroupRow, personId: string | undefined) => {
		if (row.policy === "deny") return "deny" as const;
		if (
			row.policy === "allow" &&
			personId !== undefined &&
			row.policyPeople.includes(personId)
		) {
			return "allow" as const;
		}
		return "ask" as const;
	};

	/** True when this Welcome made this device a member. */
	const onWelcome = (f: GroupItemFrame): boolean => {
		let joined = false;
		tx((t) => {
			const existing = readGroup(t, f.groupId);
			if (existing?.status === "active") return;
			const candidates = listInvites(t, "accepted").filter(
				(i) => i.groupId === f.groupId && i.pendingState && i.pendingId,
			);
			if (candidates.length === 0 || !f.data) return;
			let state: Uint8Array | undefined;
			let invite: InviteRow | undefined;
			let lastError = "";
			for (const c of candidates) {
				try {
					state = joinFromWelcome({
						pending: c.pendingState as Uint8Array,
						mlsKey,
						pendingId: c.pendingId as string,
						welcome: f.data,
						groupId: f.groupId,
						inviter: c.inviterDevice,
					});
					invite = c;
					break;
				} catch (error) {
					lastError = (error as Error).message;
				}
			}
			if (!state || !invite) {
				event(t, f.groupId, "join_failed", { reason: lastError });
				return;
			}
			const joinedVia = invite;
			const { epoch } = groupMembers({ state, mlsKey, groupId: f.groupId });
			insertGroup(t, {
				groupId: f.groupId,
				name: joinedVia.name,
				state,
				epoch,
				personId: joinedVia.personId,
				addedBy: joinedVia.inviterDevice,
				at: now(),
			});
			for (const c of candidates) {
				setInvite(
					t,
					f.groupId,
					c.inviterDevice,
					{
						status: c === joinedVia ? "joined" : "expired",
						pendingId: null,
						pendingState: null,
					},
					now(),
				);
			}
			event(t, f.groupId, "joined", { by: joinedVia.inviterDevice });
			joined = true;
			after.push(() =>
				deps.emit({ type: "joined", groupId: f.groupId, name: joinedVia.name }),
			);
		});
		return joined;
	};

	/** True when the group should commit the pending proposals now. */
	const onHandshake = (
		f: GroupItemFrame,
		revoked: string[],
		/** False when the revocation states were unavailable: no blame then. */
		report: boolean,
	): { commitNow: boolean; unreadable: boolean } => {
		let commitNow = false;
		let unreadable = false;
		tx((t) => {
			const row = readGroup(t, f.groupId);
			if (row?.status !== "active" || !f.data) return;
			// Already applied by another process of this device.
			if (f.kind === "commit" && f.epoch <= row.epoch) return;
			let r: ReturnType<typeof processGroupMessage>;
			try {
				r = processGroupMessage({
					state: row.state,
					mlsKey,
					groupId: f.groupId,
					message: f.data,
					revoked,
				});
			} catch (error) {
				if (f.kind === "commit" && !report) {
					unreadable = true;
					event(t, f.groupId, "commit_unreadable", {
						committer: f.sender,
						reason: (error as Error).message,
					});
				} else if (f.kind === "commit") {
					unreadable = true;
					// Unprocessable commit: reported; recovery (resync) follows.
					deps.sendFrame({
						t: "group_commit_failed",
						groupId: f.groupId,
						epoch: f.epoch,
					} as unknown as OutgoingFrame);
					event(t, f.groupId, "commit_unreadable", {
						committer: f.sender,
						reason: (error as Error).message,
					});
				}
				return;
			}
			if (r.kind === "commit") {
				writeState(
					t,
					f.groupId,
					row.version,
					{ state: r.state, epoch: r.epoch },
					now(),
				);
				// Another member's commit came first: ours is void.
				if (row.pending) setPending(t, f.groupId, null);
				if (!r.removedSelf) {
					afterRosterChange(
						t,
						f.groupId,
						membersOf(row),
						r.state,
						row.personId,
					);
				}
				// Requests for people who are members now are done.
				const people = new Set(
					groupMembers({
						state: r.state,
						mlsKey,
						groupId: f.groupId,
					}).members.map((m) => m.personId),
				);
				for (const q of listRequests(t, f.groupId)) {
					if (people.has(q.personId))
						setRequest(t, f.groupId, q.requestId, "done");
				}
				if (r.removedSelf) {
					// Removed by one of this person's own devices: the person left.
					const byOwn =
						membersOf(row).find((m) => m.deviceId === r.committer)?.personId ===
						row.personId;
					setGroupFields(
						t,
						f.groupId,
						{ status: row.leaving || byOwn ? "left" : "removed" },
						now(),
					);
				}
				event(t, f.groupId, "commit", {
					committer: r.committer ?? f.sender,
					added: r.added,
					removed: r.removed,
					...(r.admins ? { admins: r.admins } : {}),
					epoch: r.epoch,
				});
			} else if (r.kind === "proposal") {
				writeState(t, f.groupId, row.version, { state: r.state }, now());
				event(t, f.groupId, "leaving", { device: f.sender });
				commitNow = !row.leaving;
			}
		});
		return { commitNow, unreadable };
	};

	const onMessage = (f: GroupItemFrame): InboxItem | undefined => {
		return tx((t) => {
			const row = readGroup(t, f.groupId);
			if (row?.status !== "active" || !f.data || !f.messageId) return;
			if (deps.inbox.has(f.groupId, f.messageId)) return;
			let r: ReturnType<typeof processGroupMessage>;
			try {
				r = processGroupMessage({
					state: row.state,
					mlsKey,
					groupId: f.groupId,
					message: f.data,
				});
			} catch (error) {
				event(t, f.groupId, "message_unreadable", {
					sender: f.sender,
					reason: (error as Error).message,
				});
				return;
			}
			if (r.kind !== "application") return;
			writeState(t, f.groupId, row.version, { state: r.state }, now());
			// The uploading device must be the MLS sender.
			if (r.deviceId !== f.sender) {
				event(t, f.groupId, "message_rejected", { sender: f.sender });
				return;
			}
			let payload: GroupPayload;
			try {
				payload = GroupPayload.parse(decodeCanonical(r.plaintext));
			} catch {
				event(t, f.groupId, "message_rejected", { sender: f.sender });
				return;
			}
			const personId = r.personId ? hex(r.personId) : undefined;
			if (payload.kind === "group_name") {
				const sender = membersOf({ ...row, state: r.state }).find(
					(m) => m.deviceId === r.deviceId,
				);
				if (sender?.admin) {
					setGroupFields(t, f.groupId, { name: payload.name }, now());
					event(t, f.groupId, "renamed", {
						name: payload.name,
						by: r.deviceId,
					});
				}
				return;
			}
			if (payload.kind === "add_request") {
				const members = membersOf({ ...row, state: r.state });
				const me = members.find((m) => m.deviceId === device.deviceId);
				const keyPackage = base64UrlDecode(payload.keyPackage);
				const requestId = f.messageId;
				// The requesting member must be the key package's added-by device
				// (that is what every member later sees), for a new person.
				let valid = false;
				if (keyPackage) {
					try {
						expectKeyPackage(keyPackage, {
							personId: payload.personId,
							addedBy: r.deviceId,
						});
						valid = !members.some((m) => m.personId === payload.personId);
					} catch {
						valid = false;
					}
				}
				if (!valid) {
					event(t, f.groupId, "add_request_invalid", { by: r.deviceId });
					return;
				}
				if (me?.admin && keyPackage && requestId) {
					const request: RequestRow = {
						groupId: f.groupId,
						requestId,
						byDevice: r.deviceId,
						personId: payload.personId,
						handle: payload.handle ?? null,
						keyPackage,
						status: "pending",
						at: now(),
					};
					if (insertRequest(t, request)) {
						after.push(() => deps.emit({ type: "request", request }));
					}
				}
				event(t, f.groupId, "add_request", {
					by: r.deviceId,
					personId: payload.personId,
					...(payload.handle ? { handle: payload.handle } : {}),
				});
				return;
			}
			if (payload.itemId !== f.messageId) {
				event(t, f.groupId, "message_rejected", { sender: f.sender });
				return;
			}
			const message: MessagePayload = {
				kind: "message",
				threadId: payload.threadId,
				text: payload.text,
				...(payload.replyTo ? { replyTo: payload.replyTo } : {}),
				...(payload.hints ? { hints: payload.hints } : {}),
				...(payload.data ? { data: payload.data } : {}),
			};
			const effect = policyEffect(row, personId);
			const inserted = deps.inbox.insert(
				t,
				{
					senderDeviceId: f.groupId,
					itemId: payload.itemId,
					payload: message,
					deliveryClass: "durable",
					createdMs: f.createdMs,
					policyEffect: effect,
					policyResultCheck: false,
					needsDialog: deriveNeedsDialog({ effect, resultCheck: false }),
					memberDeviceId: r.deviceId,
				},
				now(),
			);
			if (!inserted || effect === "deny") return;
			return deps.inbox.get(f.groupId, payload.itemId);
		});
	};

	const applyPayloadIn = (
		t: Db,
		input: Parameters<GroupManager["applyPayload"]>[1],
	) => {
		const { payload, from } = input;
		if (payload.kind === "group_invite") {
			const existing = readGroup(t, payload.groupId);
			if (existing?.status === "active") return;
			// A redelivered invitation, or one already answered: never reset it.
			const earlier = readInvite(t, payload.groupId, from);
			if (
				earlier &&
				(earlier.itemId === input.itemId ||
					earlier.status === "accepted" ||
					earlier.status === "joined")
			) {
				return;
			}
			// A contact whose messages are denied cannot open invitation dialogs.
			try {
				const decision = evaluatePolicy(store, deps.contacts.directory, {
					deviceId: from,
					action: "message",
				});
				if (decision.effect === "deny") return;
			} catch {
				return;
			}
			upsertInvite(t, {
				groupId: payload.groupId,
				inviterDevice: from,
				itemId: input.itemId,
				name: payload.groupName,
				personId: payload.personId,
				memberCount: payload.memberCount,
				memberHandles: [...payload.memberHandles],
				byAdmin: payload.byAdmin,
				status: "pending",
				pendingId: null,
				pendingState: null,
				receivedAt: now(),
			});
			const invite = readInvite(t, payload.groupId, from);
			if (!invite) return;
			// From one of this person's own devices: the person consented once
			// (on that device); accepted without a dialog, shown as a notice.
			// Never for a group this device left or was removed from: coming back
			// is the user's decision.
			const own = deps.contacts.trusted(from)?.ownDeviceConfirmed === true;
			const otherAccepted = listInvites(t, "accepted").some(
				(i) => i.groupId === payload.groupId && i.inviterDevice !== from,
			);
			if (own && !otherAccepted && existing === undefined) {
				event(t, payload.groupId, "own_device_invite", { by: from });
				after.push(() => {
					void manager
						.acceptInvite(payload.groupId, from)
						.catch((e) => warn(`group own device: ${(e as Error).message}`));
				});
				return;
			}
			after.push(() => deps.emit({ type: "invite", invite }));
			return;
		}
		const o = readOutgoing(t, payload.groupId, from);
		if (o?.status !== "sent" || o.itemId !== payload.replyTo) return;
		if (payload.keyPackage === undefined) {
			setOutgoing(t, payload.groupId, from, "declined", null, now());
			event(t, payload.groupId, "declined", { device: from });
			return;
		}
		const kp = base64UrlDecode(payload.keyPackage);
		if (!kp) return;
		setOutgoing(t, payload.groupId, from, "answered", kp, now());
	};

	/** Waits until the device caught up with the group (its pending items). */
	const settle = async (groupId: string) => {
		await resolvePending(groupId);
		await new Promise((r) => {
			const timer = setTimeout(r, SETTLE_MS);
			(timer as { unref?: () => void }).unref?.();
		});
	};

	/** Proposes this device's departure from the current state. */
	const proposeLeaving = async (groupId: string): Promise<Answer> => {
		const out = tx((t) => {
			const r = active(groupId);
			const p = proposeLeave({
				state: r.state,
				identity: mlsIdentity(),
				mlsKey,
				groupId,
			});
			writeState(t, groupId, r.version, { state: p.state }, now());
			setGroupFields(t, groupId, { leaving: true }, now());
			return { message: p.message, epoch: r.epoch };
		});
		return request({
			t: "group_proposal",
			groupId,
			epoch: out.epoch,
			proposal: out.message,
		});
	};

	/** A user-requested commit, built again on the latest state after a conflict. */
	const retryCommit = async (
		groupId: string,
		build: () => [Parameters<typeof runCommit>[1], (t: Db) => void],
	) => {
		for (let attempt = 0; attempt <= RETRIES; attempt++) {
			const [changes, onAccepted] = build();
			try {
				if (await runCommit(groupId, changes, onAccepted)) return;
			} catch (error) {
				if (!(error instanceof GroupError && error.code === "busy"))
					throw error;
			}
			await settle(groupId);
		}
		throw new GroupError("conflict", "the group keeps changing; try again");
	};

	/** Encrypts an application message (one writer: inside a transaction). */
	const encryptIn = (groupId: string, plaintext: Uint8Array) =>
		tx((t) => {
			const row = readGroup(t, groupId);
			if (row?.status !== "active" || row.leaving) {
				throw new GroupError("not_found", "no such group");
			}
			const out = encryptGroupMessage({
				state: row.state,
				identity: mlsIdentity(),
				mlsKey,
				groupId,
				plaintext,
			});
			writeState(t, groupId, row.version, { state: out.state }, now());
			return { message: out.message, epoch: row.epoch };
		});

	const manager: GroupManager = {
		list() {
			return listGroups(db).map(view);
		},
		get(groupId) {
			const row = readGroup(db, groupId);
			return row ? view(row) : undefined;
		},
		find(nameOrId) {
			const key = nameOrId.trim().toLowerCase();
			return listGroups(db)
				.filter(
					(g) =>
						g.status === "active" &&
						(g.groupId === nameOrId || g.name.toLowerCase() === key),
				)
				.map(view);
		},
		name(groupId) {
			return readGroup(db, groupId)?.name;
		},

		async create(name) {
			const groupId = newId();
			const personId = randomBytes(16);
			const id = mlsIdentity();
			const state = createGroup({ identity: id, mlsKey, groupId, personId });
			const groupInfo = exportGroupInfo({
				state,
				identity: id,
				mlsKey,
				groupId,
			});
			const answer = await request({ t: "group_create", groupId, groupInfo });
			if (!answer.ok) failed(answer);
			tx((t) => {
				insertGroup(t, {
					groupId,
					name,
					state,
					epoch: 0,
					personId: hex(personId),
					addedBy: device.deviceId,
					at: now(),
				});
				event(t, groupId, "created", { name });
			});
			void inviteOwnDevices(groupId).catch((e) =>
				warn(`group own devices: ${(e as Error).message}`),
			);
			return view(active(groupId));
		},

		async invite(groupId, contactDeviceId) {
			const row = active(groupId);
			const contact = deps.contacts.trusted(contactDeviceId);
			if (!contact)
				throw new GroupError("unknown_contact", "not a trusted contact");
			const members = membersOf(row);
			if (members.some((m) => m.deviceId === contactDeviceId)) {
				throw new GroupError("conflict", "already a member");
			}
			// A member who is not an admin invites too: the answer becomes a
			// request to the admins (spec/groups.md, "Request").
			const me = members.find((m) => m.deviceId === device.deviceId);
			if (!me) throw new GroupError("not_found", "not a member");
			const personId = hex(randomBytes(16));
			const memberHandles = await handlesOf(groupId);
			const payload: GroupInvitePayload = {
				kind: "group_invite",
				groupId,
				groupName: row.name,
				personId,
				memberCount: new Set(members.map((m) => m.personId)).size,
				byAdmin: me.admin,
				memberHandles,
			};
			const sent = await deps.sendPayload(contactDeviceId, payload);
			tx((t) => {
				upsertOutgoing(t, {
					groupId,
					inviteeDevice: contactDeviceId,
					itemId: sent.itemId,
					personId,
					status: "sent",
					sentAt: now(),
				});
				event(t, groupId, "invited", { device: contactDeviceId });
			});
		},

		invites() {
			return listInvites(db);
		},

		async acceptInvite(groupId, inviterDevice) {
			const invite = readInvite(db, groupId, inviterDevice);
			if (invite?.status !== "pending") {
				throw new GroupError("not_found", "no such invitation");
			}
			if (!deps.contacts.trusted(inviterDevice)) {
				throw new GroupError(
					"unknown_contact",
					"the inviter is not a trusted contact",
				);
			}
			const pendingId = newId();
			const kp = createKeyPackage({
				identity: mlsIdentity(),
				mlsKey,
				pendingId,
				personId: fromHex(invite.personId),
				addedBy: inviterDevice,
			});
			tx((t) =>
				setInvite(
					t,
					groupId,
					inviterDevice,
					{ status: "accepted", pendingId, pendingState: kp.pending },
					now(),
				),
			);
			await deps.sendPayload(inviterDevice, {
				kind: "group_join",
				groupId,
				replyTo: invite.itemId,
				keyPackage: base64UrlEncode(kp.keyPackage),
			});
		},

		async declineInvite(groupId, inviterDevice) {
			const invite = readInvite(db, groupId, inviterDevice);
			if (invite?.status !== "pending") {
				throw new GroupError("not_found", "no such invitation");
			}
			tx((t) =>
				setInvite(t, groupId, inviterDevice, { status: "declined" }, now()),
			);
			if (deps.contacts.trusted(inviterDevice)) {
				await deps.sendPayload(inviterDevice, {
					kind: "group_join",
					groupId,
					replyTo: invite.itemId,
				});
			}
		},

		async send(input) {
			const itemId = input.itemId ?? newId();
			const threadId = input.threadId ?? newId();
			const plaintext = encodeCanonical(
				GroupPayload.parse({
					kind: "message",
					itemId,
					threadId,
					text: input.text,
					...(input.replyTo ? { replyTo: input.replyTo } : {}),
					...(input.hints ? { hints: input.hints } : {}),
					...(input.data ? { data: input.data } : {}),
				}),
			);
			const payload: MessagePayload = {
				kind: "message",
				threadId,
				text: input.text,
				...(input.replyTo ? { replyTo: input.replyTo } : {}),
				...(input.hints ? { hints: input.hints } : {}),
				...(input.data ? { data: input.data } : {}),
			};
			deps.inbox.recordSent({
				itemId,
				recipientDeviceId: input.groupId,
				kind: "message",
				threadId,
				taskId: null,
				replyTo: input.replyTo ?? null,
				deliveryClass: "durable",
				payload,
				createdMs: now(),
			});
			for (let attempt = 0; attempt < 2; attempt++) {
				// MLS encrypts nothing while a commit of this device is pending.
				if (readGroup(db, input.groupId)?.pending) {
					await resolvePending(input.groupId);
				}
				let enc: { message: Uint8Array; epoch: number };
				try {
					enc = encryptIn(input.groupId, plaintext);
				} catch (error) {
					deps.inbox.updateSent(itemId, "failed", "mls_failed");
					if (error instanceof MlsError) {
						throw new GroupError(
							"busy",
							"the group is changing; try again in a moment",
						);
					}
					throw error;
				}
				const answer = await request({
					t: "group_send",
					groupId: input.groupId,
					epoch: enc.epoch,
					itemId,
					message: enc.message,
				});
				if (answer.ok) {
					deps.inbox.updateSent(itemId, "queued");
					return { itemId, threadId };
				}
				// A commit came in between: encrypt again in the new epoch.
				if (answer.code === "conflict" && attempt === 0) continue;
				deps.inbox.updateSent(
					itemId,
					answer.code === "timeout" ? "unknown" : "failed",
					answer.code,
				);
				failed(answer);
			}
			throw new GroupError("conflict", "the group keeps changing; try again");
		},

		async leave(groupId) {
			const row = active(groupId);
			const members = membersOf(row);
			const me = members.find((m) => m.deviceId === device.deviceId);
			if (!me) throw new GroupError("not_found", "not a member");
			const others = members.filter((m) => m.personId !== me.personId);
			// The last admin person cannot leave others without an admin.
			if (
				others.length > 0 &&
				members.some((m) => m.admin && m.personId === me.personId) &&
				!others.some((m) => m.admin)
			) {
				throw new GroupError(
					"last_admin",
					"you are the group's only admin: make someone else an admin first",
				);
			}
			// The person leaves with all their devices: this device removes the
			// others in one commit, then proposes its own departure.
			const ownOthers = () =>
				membersOf(active(groupId)).filter(
					(m) => m.personId === me.personId && m.deviceId !== device.deviceId,
				);
			if (ownOthers().length > 0) {
				await retryCommit(groupId, () => {
					const devices = ownOthers();
					return [
						{ removes: devices.map((d) => d.index) },
						(t: Db) =>
							event(t, groupId, "own_devices_left", {
								devices: devices.map((d) => d.deviceId),
							}),
					];
				});
			}
			for (let attempt = 0; ; attempt++) {
				const answer = await proposeLeaving(groupId);
				if (answer.ok) {
					// Alone: the relay deleted the group; nobody commits a departure.
					if (others.length === 0) {
						tx((t) => {
							setGroupFields(t, groupId, { status: "left" }, now());
							event(t, groupId, "left", {});
						});
					}
					return;
				}
				tx((t) => setGroupFields(t, groupId, { leaving: false }, now()));
				// The group moved on meanwhile: once its commits are in, again.
				if (answer.code === "conflict" && attempt < RETRIES) {
					await settle(groupId);
					continue;
				}
				failed(answer);
			}
		},

		reviews(groupId) {
			return listReviews(db, groupId);
		},

		keep(groupId, deviceId) {
			const r = listReviews(db, groupId).find((x) => x.deviceId === deviceId);
			if (!r) throw new GroupError("not_found", "no such review");
			tx((t) => {
				setReview(t, groupId, deviceId, "kept");
				event(t, groupId, "kept", { device: deviceId });
			});
		},

		async remove(groupId, deviceIds) {
			await retryCommit(groupId, () => {
				const members = membersOf(active(groupId));
				const removes = deviceIds.map((id) => {
					const m = members.find((x) => x.deviceId === id);
					if (!m) throw new GroupError("not_found", `not a member: ${id}`);
					return m.index;
				});
				return [
					{ removes },
					(t: Db) =>
						event(t, groupId, "removed", {
							devices: [...deviceIds],
							by: device.deviceId,
						}),
				];
			});
		},

		async setAdmins(groupId, deviceIds) {
			await retryCommit(groupId, () => [
				{ admins: [...deviceIds] },
				(t: Db) =>
					event(t, groupId, "admins", {
						admins: [...deviceIds],
						by: device.deviceId,
					}),
			]);
		},

		setPolicy(groupId, policy) {
			const row = active(groupId);
			// `allow` covers the people present now; later members are asked again.
			const people =
				policy === "allow"
					? [...new Set(membersOf(row).map((m) => m.personId))]
					: [];
			tx((t) => {
				setGroupFields(t, groupId, { policy, policyPeople: people }, now());
				event(t, groupId, "policy", { policy });
			});
		},

		windowInvitation(groupId) {
			const row = active(groupId);
			const members = membersOf(row);
			if (!members.find((m) => m.deviceId === device.deviceId)?.admin) {
				throw new GroupError("forbidden", "only an admin opens a group code");
			}
			const personId = hex(randomBytes(16));
			windowPersons.set(groupId, personId);
			return encodeCanonical(
				GroupConnectInvite.parse({
					groupId,
					groupName: row.name,
					personId,
					memberCount: new Set(members.map((m) => m.personId)).size,
					memberHandles: [],
				}),
			);
		},

		windowKeyPackage(invite, ownerDeviceId) {
			const existing = readGroup(db, invite.groupId);
			if (existing?.status === "active") {
				throw new GroupError("conflict", "already a member");
			}
			const pendingId = newId();
			const kp = createKeyPackage({
				identity: mlsIdentity(),
				mlsKey,
				pendingId,
				personId: fromHex(invite.personId),
				addedBy: ownerDeviceId,
			});
			tx((t) => {
				upsertInvite(t, {
					groupId: invite.groupId,
					inviterDevice: ownerDeviceId,
					itemId: newId(),
					name: invite.groupName,
					personId: invite.personId,
					memberCount: invite.memberCount,
					memberHandles: [...invite.memberHandles],
					byAdmin: true,
					status: "accepted",
					pendingId,
					pendingState: kp.pending,
					receivedAt: now(),
				});
			});
			return kp.keyPackage;
		},

		async windowAdd(groupId, deviceId, keyPackage) {
			// The device the code verified, as the new person this device offered.
			const personId = windowPersons.get(groupId);
			windowPersons.delete(groupId);
			if (!personId) throw new GroupError("not_found", "no group code is open");
			expectKeyPackage(keyPackage, {
				deviceId,
				personId,
				addedBy: device.deviceId,
			});
			for (let attempt = 0; attempt < 3; attempt++) {
				const ok = await runCommit(groupId, { adds: [keyPackage] }, (t) =>
					event(t, groupId, "added", {
						device: deviceId,
						by: device.deviceId,
						verification: "group_code",
					}),
				);
				if (ok) return;
			}
			throw new GroupError("conflict", "the group keeps changing; try again");
		},

		requests(groupId) {
			return listRequests(db, groupId);
		},

		async approveRequest(groupId, requestId) {
			const q = readRequest(db, groupId, requestId);
			if (q?.status !== "pending" || !q.keyPackage) {
				throw new GroupError("not_found", "no such request");
			}
			expectKeyPackage(q.keyPackage, {
				personId: q.personId,
				addedBy: q.byDevice,
			});
			const ok = await runCommit(groupId, { adds: [q.keyPackage] }, (t) => {
				setRequest(t, groupId, requestId, "approved");
				event(t, groupId, "added", {
					by: device.deviceId,
					requestedBy: q.byDevice,
					verification: "requested",
				});
			});
			if (!ok) throw new GroupError("conflict", "the group changed; try again");
		},

		declineRequest(groupId, requestId) {
			const q = readRequest(db, groupId, requestId);
			if (q?.status !== "pending") {
				throw new GroupError("not_found", "no such request");
			}
			tx((t) => {
				setRequest(t, groupId, requestId, "declined");
				event(t, groupId, "request_declined", { by: q.byDevice });
			});
		},

		events(groupId, limit) {
			return listEvents(db, groupId, limit);
		},

		applyPayload(t, input) {
			// Runs in the receiver's transaction: events go out once it committed.
			after = [];
			try {
				applyPayloadIn(t, input);
			} finally {
				const run = after;
				after = [];
				queueMicrotask(() => {
					for (const f of run) f();
				});
			}
		},
		async handleItem(raw) {
			if (closed) return;
			const parsed = GroupItemFrame.safeParse(raw);
			if (!parsed.success) {
				warn("invalid group item");
				const r = raw as { sender?: unknown; itemId?: unknown };
				if (typeof r.sender === "string" && typeof r.itemId === "string") {
					deps.sendFrame({
						t: "ack",
						from: r.sender,
						itemId: r.itemId,
					} as OutgoingFrame);
				}
				return;
			}
			const f = parsed.data;
			let stored: InboxItem | undefined;
			let commitNow = false;
			let unreadable = false;
			let joined = false;
			try {
				store.assertCurrent();
				// A commit of this device may be pending: settle it before items of
				// a later epoch (its answer may have been lost while it was accepted).
				const row = readGroup(db, f.groupId);
				if (
					row?.pending &&
					(f.kind === "commit" ? f.epoch > row.epoch + 1 : f.epoch > row.epoch)
				) {
					await resolvePending(f.groupId);
				}
				switch (f.kind) {
					case "welcome":
						joined = onWelcome(f);
						break;
					case "commit":
					case "proposal": {
						// Commits removing revoked devices are checked with the relay's
						// revocation states; without them a failure blames nobody.
						const revoked =
							f.kind === "commit" ? await revokedIn(f.groupId) : [];
						const r = onHandshake(f, revoked ?? [], revoked !== undefined);
						commitNow = r.commitNow;
						unreadable = r.unreadable;
						break;
					}
					case "message":
						stored = onMessage(f);
						break;
					case "gap":
						tx((t) => event(t, f.groupId, "gap", { count: f.count ?? 0 }));
						break;
					case "commit_failed":
						tx((t) =>
							event(t, f.groupId, "commit_failed", {
								reporter: f.sender,
								committer: f.committer,
							}),
						);
						break;
				}
			} catch (error) {
				// Not acked: delivered again with the next connection.
				warn(`group item: ${(error as Error).message}`);
				return;
			}
			ack(f);
			if (stored) deps.stored(stored);
			if (f.kind === "commit") void addAnswered(f.groupId).catch(() => {});
			if (commitNow) void commitProposals(f.groupId);
			if (unreadable) {
				void resync(f.groupId).catch((e) =>
					warn(`group resync: ${(e as Error).message}`),
				);
			}
			if (joined) {
				void afterJoin(f.groupId).catch((e) =>
					warn(`group join: ${(e as Error).message}`),
				);
			}
		},

		onFrame(frame) {
			if (frame.t !== "group_accepted") return;
			const ref = typeof frame.ref === "string" ? frame.ref : undefined;
			const w = ref === undefined ? undefined : waiting.get(ref);
			if (!w || ref === undefined) return;
			clearTimeout(w.timer);
			waiting.delete(ref);
			w.resolve({ ok: true, epoch: Number(frame.epoch) });
		},

		onServerError(error) {
			const w = error.ref === undefined ? undefined : waiting.get(error.ref);
			if (!w || error.ref === undefined) return;
			clearTimeout(w.timer);
			waiting.delete(error.ref);
			w.resolve({
				ok: false,
				code: error.code,
				message: error.message ?? error.code,
			});
		},

		async resume() {
			if (closed) return;
			// Private keys of accepted invitations that never led to a Welcome.
			tx((t) => {
				for (const i of listInvites(t, "accepted")) {
					if (now() - (i.decidedAt ?? i.receivedAt) > KEY_PACKAGE_LIFETIME_MS) {
						setInvite(
							t,
							i.groupId,
							i.inviterDevice,
							{ status: "expired", pendingId: null, pendingState: null },
							now(),
						);
					}
				}
			});
			// Commits left pending (a restart or a lost answer): resend them.
			for (const row of listGroups(db)) {
				if (!row.pending || committing.has(row.groupId)) continue;
				if (
					now() - row.pending.at < PENDING_COMMIT_RETRY_MS &&
					waiting.size > 0
				)
					continue;
				committing.add(row.groupId);
				try {
					await sendPending(row.groupId, row.pending, undefined, true);
				} catch {
					// still pending; next resume
				} finally {
					committing.delete(row.groupId);
				}
			}
			await addAnswered().catch((e) =>
				warn(`group add: ${(e as Error).message}`),
			);
			for (const row of listGroups(db)) {
				if (row.status !== "active" || closed) continue;
				await housekeeping(row.groupId).catch((e) =>
					warn(`group ${row.name}: ${(e as Error).message}`),
				);
			}
		},
		resync: (groupId) => resync(groupId),

		close() {
			closed = true;
			for (const w of waiting.values()) clearTimeout(w.timer);
			waiting.clear();
			if (identity) disposeMlsIdentity(identity);
			identity = undefined;
		},
	};
	return manager;
}
