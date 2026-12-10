// Group tables of the device store (store version 14, spec/groups.md "Device
// state"). Synchronous helpers for use inside `db.transaction`.

import type { Db, Row } from "../store/db.ts";

export type GroupStatus = "active" | "left" | "removed";
export type GroupPolicy = "allow" | "ask" | "deny";

export interface GroupRow {
	groupId: string;
	name: string;
	status: GroupStatus;
	/** The MLS state, encrypted under the MLS key. */
	state: Uint8Array;
	/** Counts the writes of `state` (one writer per group). */
	version: number;
	epoch: number;
	/** This device's person in the group (hex) and the device that added it. */
	personId: string;
	addedBy: string;
	policy: GroupPolicy;
	/** Person ids (hex) the `allow` policy covers: the members when it was set. */
	policyPeople: string[];
	/** A commit sent to the relay and not answered yet. */
	pending: {
		commit: Uint8Array;
		groupInfo: Uint8Array;
		welcome: Uint8Array | null;
		epoch: number;
		ref: string;
		at: number;
	} | null;
	leaving: boolean;
	joinedAt: number;
	updatedAt: number;
}

export type InviteStatus =
	| "pending"
	| "accepted"
	| "declined"
	| "joined"
	| "expired";

export interface InviteRow {
	groupId: string;
	inviterDevice: string;
	itemId: string;
	name: string;
	personId: string;
	memberCount: number;
	memberHandles: string[];
	byAdmin: boolean;
	status: InviteStatus;
	pendingId: string | null;
	pendingState: Uint8Array | null;
	receivedAt: number;
	decidedAt: number | null;
}

export type OutgoingStatus =
	| "sent"
	| "answered"
	| "requested"
	| "added"
	| "declined";

export type RequestStatus = "pending" | "approved" | "declined" | "done";

/** A member's request to add a contact of theirs (seen by admins). */
export interface RequestRow {
	groupId: string;
	requestId: string;
	byDevice: string;
	personId: string;
	handle: string | null;
	keyPackage: Uint8Array | null;
	status: RequestStatus;
	at: number;
}

export interface OutgoingRow {
	groupId: string;
	inviteeDevice: string;
	itemId: string;
	personId: string;
	status: OutgoingStatus;
	keyPackage: Uint8Array | null;
	sentAt: number;
	updatedAt: number;
}

export interface GroupEventRow {
	id: number;
	groupId: string;
	at: number;
	kind: string;
	detail: Record<string, unknown>;
}

const n = (v: unknown) => Number(v);
const bytes = (v: unknown) => (v instanceof Uint8Array ? v : null);

function parseList(text: unknown): string[] {
	try {
		const v = JSON.parse(String(text)) as unknown;
		return Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
	} catch {
		return [];
	}
}

function toGroup(r: Row): GroupRow {
	const commit = bytes(r.pending_commit);
	const groupInfo = bytes(r.pending_group_info);
	return {
		groupId: String(r.group_id),
		name: String(r.name),
		status: String(r.status) as GroupStatus,
		state: bytes(r.state) ?? new Uint8Array(),
		version: n(r.version),
		epoch: n(r.epoch),
		personId: String(r.person_id),
		addedBy: String(r.added_by),
		policy: String(r.policy) as GroupPolicy,
		policyPeople: parseList(r.policy_people),
		pending:
			commit && groupInfo
				? {
						commit,
						groupInfo,
						welcome: bytes(r.pending_welcome),
						epoch: n(r.pending_epoch),
						ref: String(r.pending_ref),
						at: n(r.pending_at),
					}
				: null,
		leaving: n(r.leaving) === 1,
		joinedAt: n(r.joined_at),
		updatedAt: n(r.updated_at),
	};
}

function toInvite(r: Row): InviteRow {
	return {
		groupId: String(r.group_id),
		inviterDevice: String(r.inviter_device),
		itemId: String(r.item_id),
		name: String(r.name),
		personId: String(r.person_id),
		memberCount: n(r.member_count),
		memberHandles: parseList(r.member_handles),
		byAdmin: n(r.by_admin) === 1,
		status: String(r.status) as InviteStatus,
		pendingId: r.pending_id === null ? null : String(r.pending_id),
		pendingState: bytes(r.pending_state),
		receivedAt: n(r.received_at),
		decidedAt: r.decided_at === null ? null : n(r.decided_at),
	};
}

function toOutgoing(r: Row): OutgoingRow {
	return {
		groupId: String(r.group_id),
		inviteeDevice: String(r.invitee_device),
		itemId: String(r.item_id),
		personId: String(r.person_id),
		status: String(r.status) as OutgoingStatus,
		keyPackage: bytes(r.key_package),
		sentAt: n(r.sent_at),
		updatedAt: n(r.updated_at),
	};
}

export function readGroup(db: Db, groupId: string): GroupRow | undefined {
	const r = db.prepare("SELECT * FROM groups WHERE group_id = ?").get(groupId);
	return r ? toGroup(r) : undefined;
}

export function listGroups(db: Db): GroupRow[] {
	return db
		.prepare("SELECT * FROM groups ORDER BY name, group_id")
		.all()
		.map(toGroup);
}

export function insertGroup(
	db: Db,
	g: {
		groupId: string;
		name: string;
		state: Uint8Array;
		epoch: number;
		personId: string;
		addedBy: string;
		at: number;
	},
): void {
	db.prepare(
		`INSERT INTO groups (group_id, name, status, state, version, epoch, person_id, added_by, joined_at, updated_at)
		 VALUES (?, ?, 'active', ?, 0, ?, ?, ?, ?, ?)
		 ON CONFLICT (group_id) DO UPDATE SET name = excluded.name, status = 'active', state = excluded.state,
		   version = groups.version + 1, epoch = excluded.epoch, person_id = excluded.person_id,
		   added_by = excluded.added_by, pending_commit = NULL, pending_group_info = NULL,
		   pending_welcome = NULL, pending_epoch = NULL, pending_ref = NULL, pending_at = NULL,
		   leaving = 0, joined_at = excluded.joined_at, updated_at = excluded.updated_at`,
	).run(g.groupId, g.name, g.state, g.epoch, g.personId, g.addedBy, g.at, g.at);
}

/** Writes a new state; false when another writer changed it since `version`. */
export function writeState(
	db: Db,
	groupId: string,
	version: number,
	update: { state: Uint8Array; epoch?: number },
	at: number,
): boolean {
	const r = db
		.prepare(
			"UPDATE groups SET state = ?, epoch = coalesce(?, epoch), version = version + 1, updated_at = ? WHERE group_id = ? AND version = ?",
		)
		.run(update.state, update.epoch ?? null, at, groupId, version);
	return r.changes === 1;
}

export function setPending(
	db: Db,
	groupId: string,
	pending: GroupRow["pending"],
): void {
	db.prepare(
		"UPDATE groups SET pending_commit = ?, pending_group_info = ?, pending_welcome = ?, pending_epoch = ?, pending_ref = ?, pending_at = ? WHERE group_id = ?",
	).run(
		pending?.commit ?? null,
		pending?.groupInfo ?? null,
		pending?.welcome ?? null,
		pending?.epoch ?? null,
		pending?.ref ?? null,
		pending?.at ?? null,
		groupId,
	);
}

export function setGroupFields(
	db: Db,
	groupId: string,
	fields: {
		name?: string;
		status?: GroupStatus;
		leaving?: boolean;
		policy?: GroupPolicy;
		policyPeople?: string[];
	},
	at: number,
): void {
	const sets: string[] = [];
	const params: (string | number)[] = [];
	if (fields.name !== undefined) {
		sets.push("name = ?");
		params.push(fields.name);
	}
	if (fields.status !== undefined) {
		sets.push("status = ?");
		params.push(fields.status);
	}
	if (fields.leaving !== undefined) {
		sets.push("leaving = ?");
		params.push(fields.leaving ? 1 : 0);
	}
	if (fields.policy !== undefined) {
		sets.push("policy = ?");
		params.push(fields.policy);
	}
	if (fields.policyPeople !== undefined) {
		sets.push("policy_people = ?");
		params.push(JSON.stringify(fields.policyPeople));
	}
	if (sets.length === 0) return;
	sets.push("updated_at = ?");
	params.push(at, groupId);
	db.prepare(`UPDATE groups SET ${sets.join(", ")} WHERE group_id = ?`).run(
		...params,
	);
}

export function readInvite(
	db: Db,
	groupId: string,
	inviterDevice: string,
): InviteRow | undefined {
	const r = db
		.prepare(
			"SELECT * FROM group_invites WHERE group_id = ? AND inviter_device = ?",
		)
		.get(groupId, inviterDevice);
	return r ? toInvite(r) : undefined;
}

export function invitesOf(db: Db, groupId: string): InviteRow[] {
	return db
		.prepare(
			"SELECT * FROM group_invites WHERE group_id = ? ORDER BY received_at",
		)
		.all(groupId)
		.map(toInvite);
}

export function listInvites(db: Db, status?: InviteStatus): InviteRow[] {
	return (
		status === undefined
			? db
					.prepare("SELECT * FROM group_invites ORDER BY received_at DESC")
					.all()
			: db
					.prepare(
						"SELECT * FROM group_invites WHERE status = ? ORDER BY received_at DESC",
					)
					.all(status)
	).map(toInvite);
}

export function upsertInvite(db: Db, i: Omit<InviteRow, "decidedAt">): void {
	db.prepare(
		`INSERT INTO group_invites (group_id, inviter_device, item_id, name, person_id, member_count, member_handles, by_admin, status, pending_id, pending_state, received_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		 ON CONFLICT (group_id, inviter_device) DO UPDATE SET item_id = excluded.item_id, name = excluded.name,
		   person_id = excluded.person_id, member_count = excluded.member_count, member_handles = excluded.member_handles,
		   by_admin = excluded.by_admin, status = excluded.status, pending_id = NULL, pending_state = NULL,
		   received_at = excluded.received_at, decided_at = NULL`,
	).run(
		i.groupId,
		i.inviterDevice,
		i.itemId,
		i.name,
		i.personId,
		i.memberCount,
		JSON.stringify(i.memberHandles),
		i.byAdmin ? 1 : 0,
		i.status,
		i.pendingId,
		i.pendingState,
		i.receivedAt,
	);
}

export function setInvite(
	db: Db,
	groupId: string,
	inviterDevice: string,
	fields: {
		status: InviteStatus;
		pendingId?: string | null;
		pendingState?: Uint8Array | null;
	},
	at: number,
): void {
	db.prepare(
		`UPDATE group_invites SET status = ?, pending_id = CASE WHEN ? THEN ? ELSE pending_id END,
		   pending_state = CASE WHEN ? THEN ? ELSE pending_state END, decided_at = ?
		 WHERE group_id = ? AND inviter_device = ?`,
	).run(
		fields.status,
		fields.pendingId !== undefined ? 1 : 0,
		fields.pendingId ?? null,
		fields.pendingState !== undefined ? 1 : 0,
		fields.pendingState ?? null,
		at,
		groupId,
		inviterDevice,
	);
}

export function readOutgoing(
	db: Db,
	groupId: string,
	inviteeDevice: string,
): OutgoingRow | undefined {
	const r = db
		.prepare(
			"SELECT * FROM group_outgoing WHERE group_id = ? AND invitee_device = ?",
		)
		.get(groupId, inviteeDevice);
	return r ? toOutgoing(r) : undefined;
}

export function answeredOutgoing(db: Db, groupId?: string): OutgoingRow[] {
	return (
		groupId === undefined
			? db
					.prepare(
						"SELECT * FROM group_outgoing WHERE status = 'answered' ORDER BY updated_at",
					)
					.all()
			: db
					.prepare(
						"SELECT * FROM group_outgoing WHERE status = 'answered' AND group_id = ? ORDER BY updated_at",
					)
					.all(groupId)
	).map(toOutgoing);
}

export function upsertOutgoing(
	db: Db,
	o: Omit<OutgoingRow, "keyPackage" | "updatedAt">,
): void {
	db.prepare(
		`INSERT INTO group_outgoing (group_id, invitee_device, item_id, person_id, status, key_package, sent_at, updated_at)
		 VALUES (?, ?, ?, ?, ?, NULL, ?, ?)
		 ON CONFLICT (group_id, invitee_device) DO UPDATE SET item_id = excluded.item_id, person_id = excluded.person_id,
		   status = excluded.status, key_package = NULL, sent_at = excluded.sent_at, updated_at = excluded.updated_at`,
	).run(
		o.groupId,
		o.inviteeDevice,
		o.itemId,
		o.personId,
		o.status,
		o.sentAt,
		o.sentAt,
	);
}

export function setOutgoing(
	db: Db,
	groupId: string,
	inviteeDevice: string,
	status: OutgoingStatus,
	keyPackage: Uint8Array | null,
	at: number,
): void {
	db.prepare(
		"UPDATE group_outgoing SET status = ?, key_package = ?, updated_at = ? WHERE group_id = ? AND invitee_device = ?",
	).run(status, keyPackage, at, groupId, inviteeDevice);
}

export function addEvent(
	db: Db,
	groupId: string,
	kind: string,
	detail: Record<string, unknown>,
	at: number,
): GroupEventRow {
	const r = db
		.prepare(
			"INSERT INTO group_events (group_id, at, kind, detail) VALUES (?, ?, ?, ?) RETURNING id",
		)
		.get(groupId, at, kind, JSON.stringify(detail));
	return { id: n(r?.id), groupId, at, kind, detail };
}

export function listEvents(
	db: Db,
	groupId: string,
	limit = 100,
): GroupEventRow[] {
	return db
		.prepare(
			"SELECT * FROM group_events WHERE group_id = ? ORDER BY id DESC LIMIT ?",
		)
		.all(groupId, limit)
		.map((r) => {
			let detail: Record<string, unknown> = {};
			try {
				detail = JSON.parse(String(r.detail)) as Record<string, unknown>;
			} catch {
				// keep empty
			}
			return {
				id: n(r.id),
				groupId: String(r.group_id),
				at: n(r.at),
				kind: String(r.kind),
				detail,
			};
		});
}

export function readMlsIdentity(db: Db): Uint8Array | undefined {
	const r = db
		.prepare("SELECT wrapped FROM mls_identity WHERE singleton = 1")
		.get();
	return r ? (bytes(r.wrapped) ?? undefined) : undefined;
}

export function insertMlsIdentity(
	db: Db,
	wrapped: Uint8Array,
	at: number,
): void {
	db.prepare(
		"INSERT INTO mls_identity (singleton, wrapped, created_at) VALUES (1, ?, ?)",
	).run(wrapped, at);
}

function toRequest(r: Row): RequestRow {
	return {
		groupId: String(r.group_id),
		requestId: String(r.request_id),
		byDevice: String(r.by_device),
		personId: String(r.person_id),
		handle: r.handle === null ? null : String(r.handle),
		keyPackage: bytes(r.key_package),
		status: String(r.status) as RequestStatus,
		at: n(r.at),
	};
}

export function insertRequest(db: Db, r: RequestRow): boolean {
	return (
		db
			.prepare(
				`INSERT OR IGNORE INTO group_requests (group_id, request_id, by_device, person_id, handle, key_package, status, at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				r.groupId,
				r.requestId,
				r.byDevice,
				r.personId,
				r.handle,
				r.keyPackage,
				r.status,
				r.at,
			).changes === 1
	);
}

export function readRequest(
	db: Db,
	groupId: string,
	requestId: string,
): RequestRow | undefined {
	const r = db
		.prepare(
			"SELECT * FROM group_requests WHERE group_id = ? AND request_id = ?",
		)
		.get(groupId, requestId);
	return r ? toRequest(r) : undefined;
}

export function listRequests(
	db: Db,
	groupId?: string,
	status: RequestStatus = "pending",
): RequestRow[] {
	return (
		groupId === undefined
			? db
					.prepare("SELECT * FROM group_requests WHERE status = ? ORDER BY at")
					.all(status)
			: db
					.prepare(
						"SELECT * FROM group_requests WHERE group_id = ? AND status = ? ORDER BY at",
					)
					.all(groupId, status)
	).map(toRequest);
}

/** Sets a request's status; the key package is dropped once it is decided. */
export function setRequest(
	db: Db,
	groupId: string,
	requestId: string,
	status: RequestStatus,
): void {
	db.prepare(
		"UPDATE group_requests SET status = ?, key_package = CASE WHEN ? = 'pending' THEN key_package ELSE NULL END WHERE group_id = ? AND request_id = ?",
	).run(status, status, groupId, requestId);
}

/** A group's name by id (hooks and summaries; read-only, no MLS). */
export function groupNameOf(db: Db, groupId: string): string | undefined {
	const r = db
		.prepare("SELECT name FROM groups WHERE group_id = ?")
		.get(groupId);
	return r ? String(r.name) : undefined;
}

/** Decisions waiting for the user: invitations and (admin) add requests. */
export function pendingGroupDecisions(db: Db): {
	invites: InviteRow[];
	requests: RequestRow[];
	reviews: ReviewRow[];
} {
	return {
		invites: listInvites(db, "pending"),
		requests: listRequests(db),
		reviews: listReviews(db),
	};
}

/** Devices ever seen in the group's roster (own devices among them are never re-invited). */
export function readKnownDevices(db: Db, groupId: string): string[] {
	const r = db
		.prepare("SELECT known_devices FROM groups WHERE group_id = ?")
		.get(groupId);
	return r ? parseList(r.known_devices) : [];
}

export function addKnownDevices(
	db: Db,
	groupId: string,
	devices: readonly string[],
): void {
	const known = new Set(readKnownDevices(db, groupId));
	let changed = false;
	for (const d of devices) {
		if (!known.has(d)) {
			known.add(d);
			changed = true;
		}
	}
	if (!changed) return;
	db.prepare("UPDATE groups SET known_devices = ? WHERE group_id = ?").run(
		JSON.stringify([...known]),
		groupId,
	);
}

export type ReviewStatus = "pending" | "kept" | "removed" | "gone";

/** A device added by one of this person's devices that was removed or revoked. */
export interface ReviewRow {
	groupId: string;
	deviceId: string;
	removedAdder: string;
	status: ReviewStatus;
	at: number;
}

export function insertReview(db: Db, r: Omit<ReviewRow, "status">): boolean {
	return (
		db
			.prepare(
				"INSERT OR IGNORE INTO group_reviews (group_id, device_id, removed_adder, status, at) VALUES (?, ?, ?, 'pending', ?)",
			)
			.run(r.groupId, r.deviceId, r.removedAdder, r.at).changes === 1
	);
}

export function listReviews(db: Db, groupId?: string): ReviewRow[] {
	const rows =
		groupId === undefined
			? db
					.prepare(
						"SELECT * FROM group_reviews WHERE status = 'pending' ORDER BY at",
					)
					.all()
			: db
					.prepare(
						"SELECT * FROM group_reviews WHERE status = 'pending' AND group_id = ? ORDER BY at",
					)
					.all(groupId);
	return rows.map((r) => ({
		groupId: String(r.group_id),
		deviceId: String(r.device_id),
		removedAdder: String(r.removed_adder),
		status: String(r.status) as ReviewStatus,
		at: n(r.at),
	}));
}

export function setReview(
	db: Db,
	groupId: string,
	deviceId: string,
	status: ReviewStatus,
): void {
	db.prepare(
		"UPDATE group_reviews SET status = ? WHERE group_id = ? AND device_id = ?",
	).run(status, groupId, deviceId);
}
