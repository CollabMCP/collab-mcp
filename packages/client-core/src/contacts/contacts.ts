// Local contact book: one row per peer device with its public keys.
//
// @security Trust rule. A contact is trusted (sending, opening its items,
// policy, own-device label, name lookup) only when
// (a) its keys were pinned by the local connect flow (PAKE,
//     `key_source = 'connect'`), or
// (b) the single exception: this device is configured LOCALLY to trust
//     control-plane vouches (meta `trust_control_plane_vouches`, default off,
//     never taken from the server or discovery) AND the server marks the link
//     as `vouched` (`key_source = 'vouched'`).
// Every other device in the server's contact list is stored as `unverified`
// (`key_source = 'server'`): shown as "unverified, connect with a code", its
// listed keys are not pins, and it is never used for anything. The server's
// link flag alone protects nothing; the local opt-in is the boundary.
//
// Pinned keys never change silently: when the server reports other keys for
// a trusted device, the contact goes to `needs_reconnecting` and keeps its
// old pinned keys until the user reconnects. The own-device label counts only
// when the user confirmed it locally for a trusted contact; the server's
// same-account flag is a hint.

import { constantTimeEqual, deviceIdFromSigningKey } from "@collab-mcp/crypto";
import {
	AccountHandle,
	base64UrlDecode,
	type ContactList,
	DEVICE_ID_PATTERN,
	type DeviceId,
	ServerHost,
	SupportedProtocolVersions,
} from "@collab-mcp/protocol";
import type { ContactDirectory, ContactRecord } from "../policy/contacts.ts";
import type { Db, Row } from "../store/db.ts";
import type { Store } from "../store/store.ts";

export const CONTACT_STATUSES = [
	"active",
	/** Listed by the server but not verified: never used until connected with a code. */
	"unverified",
	"needs_reconnecting",
	"removed",
] as const;
export type ContactStatus = (typeof CONTACT_STATUSES)[number];

export type ContactStatusReason =
	| "key_changed"
	| "server_missing"
	| "revoked"
	| "user_removed"
	/** Keys known only from the server's contact list. */
	| "not_verified";

/** How an unverified contact is shown to the user. */
export const UNVERIFIED_HINT = "unverified, connect with a code";

/** Meta key of the local opt-in to trust control-plane vouches ('1' = on). */
export const TRUST_VOUCHES_META_KEY = "trust_control_plane_vouches";

/** How the keys were obtained. */
export type KeySource =
	/** Only from the server's contact list: not pinned, not trusted (`unverified`). */
	| "server"
	/** Verified by the connect flow (PAKE). */
	| "connect"
	/**
	 * Vouched by the control plane (link `vouched`) and accepted because this
	 * device trusts control-plane vouches (local setting). Never `connect`.
	 */
	| "vouched";

export const MAX_LOCAL_NAME_LENGTH = 64;

/** Where a contact's account handle came from. */
export type HandleSource =
	/** Reported by the server during the connect flow; not verified by the code. */
	"server-attested";

/** The peer's account handle, shown as `handle@host`. */
export interface ContactHandle {
	handle: string;
	host: string;
	source: HandleSource;
}

export interface Contact {
	deviceId: DeviceId;
	signingPublicKey: Uint8Array;
	encryptionPublicKey: Uint8Array;
	keySource: KeySource;
	/** Name the user gave locally ("" when none). */
	localName: string;
	/** Own-device label ("laptop"); counts only when `ownDeviceConfirmed`. */
	ownDeviceLabel: string | null;
	ownDeviceConfirmed: boolean;
	/** Display name the device registered with the server. Untrusted: display only, never for lookup. */
	serverDisplayName: string;
	/** Server hint only: same account as this device. */
	sameAccountHint: boolean;
	/** Account handle from the connect flow (server-attested), or null. */
	handle: ContactHandle | null;
	supportedVersions: number[];
	status: ContactStatus;
	statusReason: ContactStatusReason | null;
	/** Keys the server reported when they differed from the pinned ones. */
	observedKeys: { signing: Uint8Array; encryption: Uint8Array } | null;
	serverCreatedAt: number | null;
	createdAt: number;
	updatedAt: number;
}

export class ContactError extends Error {
	/** `pinned`: the trust-vouches setting is fixed by the environment. */
	readonly code: "invalid_input" | "not_found" | "pinned";
	constructor(code: "invalid_input" | "not_found" | "pinned", message: string) {
		super(message);
		this.name = "ContactError";
		this.code = code;
	}
}

const COLUMNS =
	"device_id, signing_public_key, encryption_public_key, key_source, local_name, own_device_label, own_device_confirmed, server_display_name, same_account_hint, supported_versions, status, status_reason, observed_signing_public_key, observed_encryption_public_key, server_created_at, created_at, updated_at, handle, handle_host, handle_source";

/** `handle@host` of a contact, or undefined. */
export function formatHandle(h: ContactHandle | null): string | undefined {
	return h ? `${h.handle}@${h.host}` : undefined;
}

function toHandle(row: Row): ContactHandle | null {
	const handle = row.handle;
	const host = row.handle_host;
	if (
		typeof handle !== "string" ||
		typeof host !== "string" ||
		row.handle_source !== "server-attested" ||
		!AccountHandle.safeParse(handle).success ||
		!ServerHost.safeParse(host).success
	) {
		return null;
	}
	return { handle, host, source: "server-attested" };
}

function bytes(v: unknown): Uint8Array {
	if (!(v instanceof Uint8Array) || v.length !== 32) {
		throw new Error("contact row: bad key");
	}
	return new Uint8Array(v);
}

function num(v: unknown): number {
	return typeof v === "bigint" ? Number(v) : Number(v);
}

function parseVersions(text: unknown): number[] {
	try {
		const r = SupportedProtocolVersions.safeParse(JSON.parse(String(text)));
		return r.success ? r.data : [];
	} catch {
		return [];
	}
}

function toContact(row: Row): Contact {
	const observed =
		row.observed_signing_public_key instanceof Uint8Array &&
		row.observed_encryption_public_key instanceof Uint8Array
			? {
					signing: bytes(row.observed_signing_public_key),
					encryption: bytes(row.observed_encryption_public_key),
				}
			: null;
	return {
		deviceId: String(row.device_id),
		signingPublicKey: bytes(row.signing_public_key),
		encryptionPublicKey: bytes(row.encryption_public_key),
		keySource:
			row.key_source === "connect" || row.key_source === "vouched"
				? row.key_source
				: "server",
		localName: String(row.local_name ?? ""),
		ownDeviceLabel:
			typeof row.own_device_label === "string" ? row.own_device_label : null,
		ownDeviceConfirmed: num(row.own_device_confirmed) === 1,
		serverDisplayName: String(row.server_display_name ?? ""),
		sameAccountHint: num(row.same_account_hint) === 1,
		handle: toHandle(row),
		supportedVersions: parseVersions(row.supported_versions),
		status: (CONTACT_STATUSES as readonly string[]).includes(String(row.status))
			? (row.status as ContactStatus)
			: "removed",
		statusReason:
			typeof row.status_reason === "string"
				? (row.status_reason as ContactStatusReason)
				: null,
		observedKeys: observed,
		serverCreatedAt:
			row.server_created_at === null ? null : num(row.server_created_at),
		createdAt: num(row.created_at),
		updatedAt: num(row.updated_at),
	};
}

/** Single line, no control/format characters, 1..64 characters. */
function checkName(name: unknown, what: string): string {
	if (
		typeof name !== "string" ||
		name.trim().length === 0 ||
		name.length > MAX_LOCAL_NAME_LENGTH ||
		/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(name)
	) {
		throw new ContactError("invalid_input", `invalid ${what}`);
	}
	return name.trim();
}

function checkDeviceId(id: unknown): DeviceId {
	if (typeof id !== "string" || !DEVICE_ID_PATTERN.test(id)) {
		throw new ContactError("invalid_input", "invalid device id");
	}
	return id;
}

/**
 * Environment variable a deployment's installer (the trusted parent process
 * that starts the client, never the agent) sets to fix the trust-vouches
 * setting without a dialog: `1` trusts control-plane vouches, any other
 * non-empty value does not. Read once when a contact book is created; nothing
 * is written, so unsetting it falls back to the stored setting.
 */
export const TRUST_VOUCHES_ENV = "COLLAB_TRUST_CONTROL_PLANE_VOUCHES";

/**
 * The environment's pin of the trust-vouches setting: true (`1`), false (any
 * other non-empty value: an unclear value never loosens trust), or undefined
 * (unset or empty: the stored setting applies).
 */
export function trustVouchesPin(
	env: Readonly<Record<string, string | undefined>> = process.env,
): boolean | undefined {
	const raw = env[TRUST_VOUCHES_ENV]?.trim();
	if (raw === undefined || raw === "") return undefined;
	return raw === "1";
}

/** The stored trust-vouches setting ('1' = on; default off). Ignores the environment. */
export function readTrustControlPlaneVouches(db: Db): boolean {
	const row = db
		.prepare("SELECT value FROM meta WHERE key = ?")
		.get(TRUST_VOUCHES_META_KEY);
	return row?.value === "1";
}

/** Whether `c` may be used: sending, opening, policy, own-device label, lookup. */
export function isTrustedContact(c: Contact, trustVouches: boolean): boolean {
	if (c.status !== "active") return false;
	return (
		c.keySource === "connect" || (c.keySource === "vouched" && trustVouches)
	);
}

/**
 * A contact this device could use (keys pinned by a connect, or vouched)
 * that the server no longer lists: the other side removed this device, or
 * their device or account is gone. Not a removal by this device's user, and
 * not an unverified device the server stopped listing (those stay hidden).
 * Only the server's list says so, so the text never claims who ended it.
 */
export function isRemovedByPeer(c: Contact): boolean {
	return (
		c.status === "removed" &&
		c.statusReason === "server_missing" &&
		c.keySource !== "server"
	);
}

/** The user's name for a contact, else its device id. */
function nameForText(c: Contact): string {
	if (c.localName) return `"${c.localName}"`;
	if (c.ownDeviceConfirmed && c.ownDeviceLabel) return `"${c.ownDeviceLabel}"`;
	return `device ${c.deviceId}`;
}

/** Plain text for a contact the server no longer lists (`isRemovedByPeer`). */
export function removedByPeerText(c: Contact): string {
	return `${nameForText(c)} is no longer reachable (they removed you, or their device was deleted); reconnect with a new connect code`;
}

export interface ContactSyncResult {
	/** New trusted contacts (vouched links on a device that trusts vouches). */
	added: DeviceId[];
	/** Devices that are unverified after this sync: new ones and downgraded ones. */
	unverified: DeviceId[];
	updated: DeviceId[];
	keyChanged: DeviceId[];
	removed: DeviceId[];
	restored: DeviceId[];
}

export interface ContactBook {
	/** Active, unverified and needs_reconnecting contacts (and removed ones on request). */
	list(options?: { includeRemoved?: boolean }): Contact[];
	/** Any stored contact, trusted or not (for display). */
	get(deviceId: string): Contact | undefined;
	/** The contact when it is trusted (see the trust rule above), else undefined. */
	trusted(deviceId: string): Contact | undefined;
	/**
	 * Trusted contacts by name (case-insensitive), first match wins: local
	 * name or confirmed own-device label; else account handle (`handle` or
	 * `handle@host`); else device id. The server display name is chosen by
	 * the peer and is never used for lookup.
	 */
	find(name: string): Contact[];
	/** The policy engine's view: only trusted contacts; ownDevice only when user-confirmed. */
	readonly directory: ContactDirectory;
	/**
	 * Whether this device trusts control-plane vouches now: the environment's
	 * pin (`COLLAB_TRUST_CONTROL_PLANE_VOUCHES`) if set, else the stored local
	 * opt-in (default off).
	 */
	trustsControlPlaneVouches(): boolean;
	/** True when `COLLAB_TRUST_CONTROL_PLANE_VOUCHES` fixes the setting. */
	trustVouchesPinned(): boolean;
	/**
	 * Sets the stored local opt-in. Only the user or the deployment's
	 * installer may call this, never anything the server says. Turning it off
	 * makes vouched contacts unverified at once; turning it on takes effect at
	 * the next sync. Connectors and the CLI use `requestTrustVouchesChange` (a
	 * confirmed prompt) instead; this raw setter is for installers and tests.
	 * While the environment pins the setting it throws `pinned` and writes
	 * nothing.
	 */
	setTrustControlPlaneVouches(on: boolean): void;
	setLocalName(deviceId: string, name: string): Contact;
	/**
	 * Records the own-device label of a trusted contact. Call only after the
	 * user confirmed ("this is your other device?") outside the model.
	 * Refused (`invalid_input`) for contacts that are not trusted.
	 */
	confirmOwnDevice(deviceId: string, label: string): Contact;
	clearOwnDevice(deviceId: string): Contact;
	/** Removes a contact locally (kept as `removed`; a sync does not bring it back). */
	remove(deviceId: string): Contact;
	/**
	 * Adds or re-pins a contact with keys verified by the connect flow. A
	 * contact in `needs_reconnecting` or `unverified` becomes active with the
	 * verified keys (`key_source = 'connect'`). A re-pin clears the own-device
	 * label (in the same transaction: the user confirms it again) and replaces
	 * the handle with `handle` (or none).
	 */
	pinVerified(input: {
		deviceId: string;
		signingPublicKey: Uint8Array;
		encryptionPublicKey: Uint8Array;
		localName?: string;
		serverDisplayName?: string;
		sameAccountHint?: boolean;
		supportedVersions?: readonly number[];
		/** Server-attested account handle from the connect flow. */
		handle?: { handle: string; host: string; source?: HandleSource };
	}): Contact;
	/**
	 * Applies the server's contact list (GET /v1/contacts). New devices are
	 * unverified unless the link is vouched and this device trusts vouches.
	 */
	applyServerList(list: ContactList): ContactSyncResult;
}

export function createContactBook(
	store: Pick<Store, "db">,
	options: {
		now?: () => number;
		ownDeviceId?: string;
		/** Read for `COLLAB_TRUST_CONTROL_PLANE_VOUCHES` (default process.env). */
		env?: Readonly<Record<string, string | undefined>>;
	} = {},
): ContactBook {
	const now = options.now ?? Date.now;
	const db = store.db;
	const pin = trustVouchesPin(options.env);
	/** The effective setting, read inside the caller's transaction. */
	const trustIn = (tx: Db): boolean => pin ?? readTrustControlPlaneVouches(tx);

	const get = (tx: Db, id: string): Contact | undefined => {
		const row = tx
			.prepare(`SELECT ${COLUMNS} FROM contacts WHERE device_id = ?`)
			.get(id);
		return row ? toContact(row) : undefined;
	};
	const mustGet = (tx: Db, id: string): Contact => {
		const c = get(tx, checkDeviceId(id));
		if (!c) throw new ContactError("not_found", "unknown contact");
		return c;
	};
	const trustVouches = () => trustIn(db);

	const book: ContactBook = {
		list(opts = {}) {
			return db
				.prepare(
					`SELECT ${COLUMNS} FROM contacts ${opts.includeRemoved ? "" : "WHERE status <> 'removed'"} ORDER BY created_at, device_id`,
				)
				.all()
				.map(toContact);
		},
		get(deviceId) {
			if (typeof deviceId !== "string" || !DEVICE_ID_PATTERN.test(deviceId)) {
				return undefined;
			}
			return get(db, deviceId);
		},
		trusted(deviceId) {
			const c = book.get(deviceId);
			return c && isTrustedContact(c, trustVouches()) ? c : undefined;
		},
		find(name) {
			const raw = String(name).trim();
			const n = raw.toLowerCase();
			if (!n) return [];
			const trust = trustVouches();
			const trusted = book.list().filter((c) => isTrustedContact(c, trust));
			const byLocal = trusted.filter(
				(c) =>
					c.localName.toLowerCase() === n ||
					(c.ownDeviceConfirmed && c.ownDeviceLabel?.toLowerCase() === n),
			);
			if (byLocal.length > 0) return byLocal;
			const byHandle = trusted.filter(
				(c) =>
					c.handle !== null &&
					(c.handle.handle === n || formatHandle(c.handle) === n),
			);
			if (byHandle.length > 0) return byHandle;
			return trusted.filter((c) => c.deviceId === raw);
		},
		directory: Object.freeze({
			lookup(deviceId: DeviceId): ContactRecord | undefined {
				const c = book.trusted(deviceId);
				if (!c) return undefined;
				const ownDevice = c.ownDeviceConfirmed && c.ownDeviceLabel !== null;
				return {
					localName: c.localName || (ownDevice ? (c.ownDeviceLabel ?? "") : ""),
					ownDevice,
				};
			},
		}),
		trustsControlPlaneVouches: trustVouches,
		trustVouchesPinned: () => pin !== undefined,
		setTrustControlPlaneVouches(on) {
			if (typeof on !== "boolean") {
				throw new ContactError("invalid_input", "expected a boolean");
			}
			if (pin !== undefined) {
				throw new ContactError(
					"pinned",
					`trusting control-plane vouches is set by ${TRUST_VOUCHES_ENV} for this device (${pin ? "on" : "off"}); change it there`,
				);
			}
			db.transaction((tx) => {
				tx.prepare(
					"INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
				).run(TRUST_VOUCHES_META_KEY, on ? "1" : "0");
				if (!on) {
					// Vouched contacts lose their trust now, not at the next sync.
					tx.prepare(
						`UPDATE contacts SET key_source = 'server', status = 'unverified', status_reason = 'not_verified',
						 own_device_label = NULL, own_device_confirmed = 0, observed_signing_public_key = NULL,
						 observed_encryption_public_key = NULL, updated_at = ? WHERE key_source = 'vouched' AND status <> 'removed'`,
					).run(now());
				}
			});
		},
		setLocalName(deviceId, name) {
			const n = checkName(name, "name");
			return db.transaction((tx) => {
				mustGet(tx, deviceId);
				tx.prepare(
					"UPDATE contacts SET local_name = ?, updated_at = ? WHERE device_id = ?",
				).run(n, now(), deviceId);
				return mustGet(tx, deviceId);
			});
		},
		confirmOwnDevice(deviceId, label) {
			const l = checkName(label, "label");
			return db.transaction((tx) => {
				const c = mustGet(tx, deviceId);
				if (!isTrustedContact(c, trustIn(tx))) {
					throw new ContactError(
						"invalid_input",
						`only a verified contact can be an own device (${c.status === "unverified" ? UNVERIFIED_HINT : c.status})`,
					);
				}
				tx.prepare(
					"UPDATE contacts SET own_device_label = ?, own_device_confirmed = 1, updated_at = ? WHERE device_id = ?",
				).run(l, now(), deviceId);
				return mustGet(tx, deviceId);
			});
		},
		clearOwnDevice(deviceId) {
			return db.transaction((tx) => {
				mustGet(tx, deviceId);
				tx.prepare(
					"UPDATE contacts SET own_device_label = NULL, own_device_confirmed = 0, updated_at = ? WHERE device_id = ?",
				).run(now(), deviceId);
				return mustGet(tx, deviceId);
			});
		},
		remove(deviceId) {
			return db.transaction((tx) => {
				mustGet(tx, deviceId);
				tx.prepare(
					"UPDATE contacts SET status = 'removed', status_reason = 'user_removed', updated_at = ? WHERE device_id = ?",
				).run(now(), deviceId);
				return mustGet(tx, deviceId);
			});
		},
		pinVerified(input) {
			const id = checkDeviceId(input.deviceId);
			if (id === options.ownDeviceId) {
				throw new ContactError("invalid_input", "cannot add own device");
			}
			const signing = bytes(input.signingPublicKey);
			const encryption = bytes(input.encryptionPublicKey);
			if (deviceIdFromSigningKey(signing) !== id) {
				throw new ContactError(
					"invalid_input",
					"device id does not match the signing key",
				);
			}
			const name =
				input.localName === undefined
					? undefined
					: checkName(input.localName, "name");
			const versions = JSON.stringify(input.supportedVersions ?? [1]);
			let handle: string | null = null;
			let host: string | null = null;
			if (input.handle !== undefined) {
				const h = input.handle;
				if (
					!AccountHandle.safeParse(h.handle).success ||
					!ServerHost.safeParse(h.host).success ||
					(h.source ?? "server-attested") !== "server-attested"
				) {
					throw new ContactError("invalid_input", "invalid handle");
				}
				handle = h.handle;
				host = h.host;
			}
			const source = handle === null ? null : "server-attested";
			return db.transaction((tx) => {
				const t = now();
				const existing = get(tx, id);
				if (!existing) {
					tx.prepare(
						`INSERT INTO contacts (device_id, signing_public_key, encryption_public_key, key_source, local_name, server_display_name, same_account_hint, supported_versions, status, created_at, updated_at, handle, handle_host, handle_source)
						 VALUES (?, ?, ?, 'connect', ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?)`,
					).run(
						id,
						signing,
						encryption,
						name ?? "",
						(input.serverDisplayName ?? "").slice(0, 256),
						input.sameAccountHint ? 1 : 0,
						versions,
						t,
						t,
						handle,
						host,
						source,
					);
				} else {
					// A re-pin: the own-device label must be confirmed again for the
					// new keys, and the handle is the one attested in this connect.
					tx.prepare(
						`UPDATE contacts SET signing_public_key = ?, encryption_public_key = ?, key_source = 'connect', local_name = COALESCE(?, local_name),
						 status = 'active', status_reason = NULL, observed_signing_public_key = NULL, observed_encryption_public_key = NULL,
						 own_device_label = NULL, own_device_confirmed = 0, handle = ?, handle_host = ?, handle_source = ?, updated_at = ? WHERE device_id = ?`,
					).run(signing, encryption, name ?? null, handle, host, source, t, id);
				}
				return mustGet(tx, id);
			});
		},
		applyServerList(list) {
			const result: ContactSyncResult = {
				added: [],
				unverified: [],
				updated: [],
				keyChanged: [],
				removed: [],
				restored: [],
			};
			db.transaction((tx) => {
				const t = now();
				const trust = trustIn(tx);
				const seen = new Set<string>();
				for (const entry of list.contacts) {
					const d = entry.device;
					if (d.deviceId === options.ownDeviceId) continue;
					const signing = base64UrlDecode(d.signingPublicKey);
					const encryption = base64UrlDecode(d.encryptionPublicKey);
					// The device id must be derived from the signing key; skip forgeries.
					if (
						signing?.length !== 32 ||
						encryption?.length !== 32 ||
						deviceIdFromSigningKey(signing) !== d.deviceId
					) {
						continue;
					}
					seen.add(d.deviceId);
					// The single exception to "verify with a code": a vouched link on
					// a device that was configured locally to trust vouches.
					const vouched = trust && entry.link === "vouched";
					const existing = get(tx, d.deviceId);
					const versions = JSON.stringify(d.supportedVersions);
					const name = d.displayName.slice(0, 256);
					if (!existing) {
						if (d.revoked) continue;
						tx.prepare(
							`INSERT INTO contacts (device_id, signing_public_key, encryption_public_key, key_source, server_display_name, same_account_hint, supported_versions, status, status_reason, server_created_at, created_at, updated_at)
							 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
						).run(
							d.deviceId,
							signing,
							encryption,
							vouched ? "vouched" : "server",
							name,
							entry.sameAccount ? 1 : 0,
							versions,
							vouched ? "active" : "unverified",
							vouched ? null : "not_verified",
							entry.createdAt,
							t,
							t,
						);
						(vouched ? result.added : result.unverified).push(d.deviceId);
						continue;
					}
					tx.prepare(
						"UPDATE contacts SET server_display_name = ?, same_account_hint = ?, supported_versions = ?, server_created_at = ?, updated_at = ? WHERE device_id = ?",
					).run(
						name,
						entry.sameAccount ? 1 : 0,
						versions,
						entry.createdAt,
						t,
						d.deviceId,
					);
					if (
						existing.status === "removed" &&
						existing.statusReason === "user_removed"
					) {
						continue;
					}
					if (d.revoked) {
						if (existing.status !== "removed") {
							setStatus(tx, d.deviceId, "removed", "revoked", t);
							result.removed.push(d.deviceId);
						}
						continue;
					}
					if (
						existing.status === "removed" ||
						existing.keySource === "server" ||
						(existing.keySource === "vouched" && !vouched)
					) {
						// Not pinned (or no longer vouched), or listed again after the
						// server had dropped or revoked it: the old pin no longer counts
						// (a new connect code is needed), the listed keys are taken as
						// they are, the contact is usable only if vouched now.
						const wasTrusted = isTrustedContact(existing, trust);
						tx.prepare(
							`UPDATE contacts SET signing_public_key = ?, encryption_public_key = ?, key_source = ?, status = ?, status_reason = ?,
							 observed_signing_public_key = NULL, observed_encryption_public_key = NULL,
							 own_device_label = CASE WHEN ? THEN own_device_label ELSE NULL END,
							 own_device_confirmed = CASE WHEN ? THEN own_device_confirmed ELSE 0 END,
							 updated_at = ? WHERE device_id = ?`,
						).run(
							signing,
							encryption,
							vouched ? "vouched" : "server",
							vouched ? "active" : "unverified",
							vouched ? null : "not_verified",
							vouched ? 1 : 0,
							vouched ? 1 : 0,
							t,
							d.deviceId,
						);
						if (vouched) result.restored.push(d.deviceId);
						else if (wasTrusted || existing.status !== "unverified") {
							result.unverified.push(d.deviceId);
						} else result.updated.push(d.deviceId);
						continue;
					}
					// Pinned keys (connect, or a link that is still vouched).
					const sameKeys =
						constantTimeEqual(existing.signingPublicKey, signing) &&
						constantTimeEqual(existing.encryptionPublicKey, encryption);
					if (!sameKeys) {
						if (
							existing.status !== "needs_reconnecting" ||
							!existing.observedKeys ||
							!constantTimeEqual(existing.observedKeys.signing, signing) ||
							!constantTimeEqual(existing.observedKeys.encryption, encryption)
						) {
							tx.prepare(
								"UPDATE contacts SET status = 'needs_reconnecting', status_reason = 'key_changed', observed_signing_public_key = ?, observed_encryption_public_key = ?, updated_at = ? WHERE device_id = ?",
							).run(signing, encryption, t, d.deviceId);
							result.keyChanged.push(d.deviceId);
						}
						continue;
					}
					if (
						existing.status === "needs_reconnecting" &&
						existing.statusReason === "key_changed"
					) {
						// The server reports the pinned keys again: nothing changed for us.
						setStatus(tx, d.deviceId, "active", null, t);
						result.restored.push(d.deviceId);
					} else {
						result.updated.push(d.deviceId);
					}
				}
				for (const c of book.list()) {
					if (seen.has(c.deviceId)) continue;
					setStatus(tx, c.deviceId, "removed", "server_missing", t);
					result.removed.push(c.deviceId);
				}
			});
			return result;
		},
	};

	function setStatus(
		tx: Db,
		id: string,
		status: ContactStatus,
		reason: ContactStatusReason | null,
		t: number,
	) {
		tx.prepare(
			`UPDATE contacts SET status = ?, status_reason = ?, ${status === "active" ? "observed_signing_public_key = NULL, observed_encryption_public_key = NULL," : ""} updated_at = ? WHERE device_id = ?`,
		).run(status, reason, t, id);
	}

	return book;
}
