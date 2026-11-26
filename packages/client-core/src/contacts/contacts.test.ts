import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	deviceIdFromSigningKey,
	devicePublicKeys,
	generateDeviceKeys,
} from "@collab-mcp/crypto";
import {
	base64UrlEncode,
	type ContactLink,
	type ContactList,
} from "@collab-mcp/protocol";
import type {
	UserPrompter,
	UserPromptRequest,
	UserPromptResponse,
} from "../policy/prompt.ts";
import { evaluatePolicy } from "../policy/rules.ts";
import { MIGRATIONS } from "../store/migrations.ts";
import { openStore, type Store } from "../store/store.ts";
import {
	type ContactBook,
	ContactError,
	createContactBook,
	isRemovedByPeer,
	removedByPeerText,
	TRUST_VOUCHES_ENV,
	trustVouchesPin,
	UNVERIFIED_HINT,
} from "./contacts.ts";
import {
	requestTrustVouchesChange,
	TRUST_VOUCHES_ACTION,
} from "./trust-vouches.ts";

let root: string;
let store: Store;
let book: ContactBook;
beforeEach(async () => {
	root = mkdtempSync(join(tmpdir(), "collab-contacts-"));
	store = await openStore({ dataDir: join(root, "d") });
	book = createContactBook(store, { ownDeviceId: own.id });
});
afterEach(() => {
	store.close();
	rmSync(root, { recursive: true, force: true });
});

function peer() {
	const pub = devicePublicKeys(generateDeviceKeys());
	return {
		id: deviceIdFromSigningKey(pub.signing),
		signing: pub.signing,
		encryption: pub.encryption,
	};
}
const own = peer();

function entry(
	p: ReturnType<typeof peer>,
	extra: {
		sameAccount?: boolean;
		revoked?: boolean;
		displayName?: string;
		link?: ContactLink;
	} = {},
): ContactList["contacts"][number] {
	return {
		device: {
			deviceId: p.id,
			signingPublicKey: base64UrlEncode(p.signing),
			encryptionPublicKey: base64UrlEncode(p.encryption),
			displayName: extra.displayName ?? "laptop",
			supportedVersions: [1],
			revoked: extra.revoked ?? false,
		},
		sameAccount: extra.sameAccount ?? false,
		createdAt: 1,
		...(extra.link ? { link: extra.link } : {}),
	};
}

/** A contact pinned by the connect flow, also listed by the server. */
function connected(p: ReturnType<typeof peer>) {
	book.pinVerified({
		deviceId: p.id,
		signingPublicKey: p.signing,
		encryptionPublicKey: p.encryption,
	});
}

describe("migrations 4 and 6", () => {
	test("migrates a version 3 store and keeps the account row", async () => {
		const dir = join(root, "old");
		const v3 = await openStore({
			dataDir: dir,
			migrations: MIGRATIONS.slice(0, 3),
		});
		v3.db
			.prepare(
				"INSERT INTO account (singleton, server_url, account_id, token, updated_at) VALUES (1, 'https://x.example', 'a1', 't', 1)",
			)
			.run();
		v3.close();
		const latest = await openStore({ dataDir: dir });
		expect(latest.schemaVersion).toBe(MIGRATIONS.length);
		const row = latest.db.prepare("SELECT * FROM account").get();
		expect(row).toMatchObject({
			server_url: "https://x.example",
			account_id: "a1",
			login_required: 0,
			refresh_token: null,
		});
		for (const t of ["contacts", "inbox_items", "sent_items"]) {
			expect(
				latest.db
					.prepare("SELECT name FROM sqlite_master WHERE name = ?")
					.get(t),
			).toBeDefined();
		}
		latest.close();
	});

	test("version 6: server-listed contacts become unverified, denied payloads are dropped", async () => {
		const dir = join(root, "v5");
		const v4 = await openStore({
			dataDir: dir,
			migrations: MIGRATIONS.slice(0, 5),
		});
		const s = peer();
		const c = peer();
		const insert = v4.db.prepare(
			`INSERT INTO contacts (device_id, signing_public_key, encryption_public_key, key_source, own_device_label, own_device_confirmed, status, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, 'active', 1, 1)`,
		);
		insert.run(s.id, s.signing, s.encryption, "server", "laptop", 1);
		insert.run(c.id, c.signing, c.encryption, "connect", "desktop", 1);
		v4.db
			.prepare(
				`INSERT INTO inbox_items (sender_device_id, item_id, kind, thread_id, delivery_class, payload, created_ms, received_at, policy_effect, needs_dialog)
				 VALUES (?, 'i1', 'message', 't1', 'durable', '{"kind":"message","threadId":"t1","text":"secret"}', 1, 1, 'deny', 0)`,
			)
			.run(c.id);
		v4.db
			.prepare(
				`INSERT INTO sent_items (item_id, recipient_device_id, kind, delivery_class, payload, created_ms, status, updated_at)
				 VALUES ('s1', ?, 'message', 'durable', '{}', 1, 'queued', 1)`,
			)
			.run(c.id);
		v4.close();
		const v6 = await openStore({ dataDir: dir });
		const b = createContactBook(v6, { ownDeviceId: own.id });
		expect(b.get(s.id)).toMatchObject({
			keySource: "server",
			status: "unverified",
			statusReason: "not_verified",
			ownDeviceConfirmed: false,
			ownDeviceLabel: null,
		});
		expect(b.trusted(s.id)).toBeUndefined();
		expect(b.get(c.id)).toMatchObject({
			keySource: "connect",
			status: "active",
			ownDeviceConfirmed: true,
		});
		expect(
			v6.db.prepare("SELECT payload, thread_id FROM inbox_items").get(),
		).toEqual({ payload: "null", thread_id: null });
		expect(v6.db.prepare("SELECT status FROM sent_items").get()).toEqual({
			status: "queued",
		});
		// An active contact can never have keys from the server list only.
		expect(() =>
			v6.db
				.prepare(
					"UPDATE contacts SET status = 'active', status_reason = NULL WHERE key_source = 'server'",
				)
				.run(),
		).toThrow();
		v6.close();
	});
});

describe("removed by the other side", () => {
	test("a link the server no longer lists is removed by the peer, not by the user", () => {
		const p = peer();
		const q = peer();
		book.pinVerified({
			deviceId: p.id,
			signingPublicKey: p.signing,
			encryptionPublicKey: p.encryption,
			localName: "PC2",
		});
		book.pinVerified({
			deviceId: q.id,
			signingPublicKey: q.signing,
			encryptionPublicKey: q.encryption,
		});
		book.applyServerList({ contacts: [entry(p), entry(q)] });
		expect(book.trusted(p.id)).toBeDefined();
		expect(book.applyServerList({ contacts: [] }).removed.sort()).toEqual(
			[p.id, q.id].sort(),
		);
		const c = book.get(p.id);
		expect(c && isRemovedByPeer(c)).toBe(true);
		expect(book.trusted(p.id)).toBeUndefined();
		expect(c && removedByPeerText(c)).toBe(
			'"PC2" is no longer reachable (they removed you, or their device was deleted); reconnect with a new connect code',
		);
		const unnamed = book.get(q.id);
		expect(unnamed && removedByPeerText(unnamed)).toBe(
			`device ${q.id} is no longer reachable (they removed you, or their device was deleted); reconnect with a new connect code`,
		);
		// The user's own removal is not the peer's.
		expect(isRemovedByPeer(book.remove(q.id))).toBe(false);
	});

	test("an unverified device the server stops listing stays hidden", () => {
		const p = peer();
		book.applyServerList({ contacts: [entry(p)] });
		expect(book.get(p.id)?.status).toBe("unverified");
		book.applyServerList({ contacts: [] });
		const c = book.get(p.id);
		expect(c).toMatchObject({
			status: "removed",
			statusReason: "server_missing",
		});
		expect(c && isRemovedByPeer(c)).toBe(false);
	});
});

describe("trust rule", () => {
	test("a device first seen in the server list is unverified and unused", () => {
		const p = peer();
		const r = book.applyServerList({
			contacts: [
				entry(p, { sameAccount: true, displayName: "alice" }),
				entry(own),
			],
		});
		expect(r.added).toEqual([]);
		expect(r.unverified).toEqual([p.id]);
		expect(book.get(p.id)).toMatchObject({
			status: "unverified",
			statusReason: "not_verified",
			keySource: "server",
			sameAccountHint: true,
			serverDisplayName: "alice",
		});
		expect(book.trusted(p.id)).toBeUndefined();
		expect(book.directory.lookup(p.id)).toBeUndefined();
		expect(book.find("alice")).toEqual([]);
		expect(() => book.confirmOwnDevice(p.id, "laptop")).toThrow(
			UNVERIFIED_HINT,
		);
		// Listed as unverified for the user.
		expect(book.list().map((c) => c.status)).toEqual(["unverified"]);
	});

	test("a vouched link counts only with the local opt-in", () => {
		const p = peer();
		const q = peer();
		book.applyServerList({
			contacts: [entry(p, { link: "vouched" }), entry(q, { link: "connect" })],
		});
		expect(book.get(p.id)?.status).toBe("unverified");
		expect(book.trustsControlPlaneVouches()).toBe(false);

		book.setTrustControlPlaneVouches(true);
		const r = book.applyServerList({
			contacts: [entry(p, { link: "vouched" }), entry(q, { link: "connect" })],
		});
		expect(r.restored).toEqual([p.id]);
		expect(book.get(p.id)).toMatchObject({
			status: "active",
			keySource: "vouched",
		});
		expect(book.trusted(p.id)).toBeDefined();
		// A link not marked vouched stays unverified even with the opt-in.
		expect(book.get(q.id)?.status).toBe("unverified");
		const fresh = peer();
		expect(
			book.applyServerList({
				contacts: [
					entry(p, { link: "vouched" }),
					entry(fresh, { link: "vouched" }),
				],
			}).added,
		).toEqual([fresh.id]);

		// Turning the opt-in off stops trusting vouched contacts at once.
		book.setLocalName(p.id, "alice");
		book.confirmOwnDevice(p.id, "laptop");
		book.setTrustControlPlaneVouches(false);
		expect(book.get(p.id)).toMatchObject({
			status: "unverified",
			keySource: "server",
			ownDeviceConfirmed: false,
		});
		expect(book.find("alice")).toEqual([]);
	});

	test("turning the vouch opt-in on needs a confirmed prompt; off does not", async () => {
		const p = peer();
		book.applyServerList({ contacts: [entry(p, { link: "vouched" })] });
		const asked: UserPromptRequest[] = [];
		const prompter = (
			answer: UserPromptResponse<"policy_change">,
			canPrompt = true,
		): UserPrompter => ({
			canPrompt: () => canPrompt,
			async ask(request) {
				asked.push(request);
				return answer as never;
			},
		});
		const confirm = prompter({ kind: "policy_change", choice: "confirm" });

		expect(
			await requestTrustVouchesChange(book, confirm, true).then(
				(r) => r.status,
			),
		).toBe("applied");
		expect(asked).toHaveLength(1);
		expect(asked[0]).toMatchObject({
			kind: "policy_change",
			action: TRUST_VOUCHES_ACTION,
			subject: { scope: "default" },
		});
		expect((asked[0] as { description: string }).description).toContain(
			"1 contact is only listed by the server",
		);
		expect(book.trustsControlPlaneVouches()).toBe(true);
		expect((await requestTrustVouchesChange(book, confirm, true)).status).toBe(
			"unchanged",
		);

		book.applyServerList({ contacts: [entry(p, { link: "vouched" })] });
		// Off: no prompt, applied at once, the description counts the contacts.
		const never = prompter({ kind: "policy_change", dismissed: true }, false);
		const off = await requestTrustVouchesChange(book, never, false);
		expect(off).toMatchObject({ status: "applied", on: false, affected: 1 });
		expect(off.description).toContain("1 contact becomes unverified");
		expect(asked).toHaveLength(1);

		// Not confirmed: nothing changes.
		for (const [p2, status] of [
			[never, "cannot_prompt"],
			[prompter({ kind: "policy_change", dismissed: true }), "dismissed"],
			[prompter({ kind: "policy_change", choice: "reject" }), "rejected"],
			[
				prompter({ kind: "task_approval", choice: "allow_once" } as never),
				"dismissed",
			],
		] as const) {
			const r = await requestTrustVouchesChange(book, p2, true);
			expect(r).toMatchObject({ status, on: false });
		}
		expect(book.trustsControlPlaneVouches()).toBe(false);
	});

	test("COLLAB_TRUST_CONTROL_PLANE_VOUCHES pins the setting while set, writes nothing", async () => {
		expect(trustVouchesPin({})).toBeUndefined();
		expect(trustVouchesPin({ [TRUST_VOUCHES_ENV]: " " })).toBeUndefined();
		expect(trustVouchesPin({ [TRUST_VOUCHES_ENV]: "1" })).toBe(true);
		expect(trustVouchesPin({ [TRUST_VOUCHES_ENV]: "0" })).toBe(false);
		// An unclear value never loosens trust.
		expect(trustVouchesPin({ [TRUST_VOUCHES_ENV]: "true" })).toBe(false);

		const pinned = createContactBook(store, {
			ownDeviceId: own.id,
			env: { [TRUST_VOUCHES_ENV]: "1" },
		});
		expect(pinned.trustVouchesPinned()).toBe(true);
		expect(pinned.trustsControlPlaneVouches()).toBe(true);
		// The stored setting is untouched (still off).
		expect(book.trustsControlPlaneVouches()).toBe(false);
		expect(book.trustVouchesPinned()).toBe(false);

		// A new vouched link becomes a trusted contact at the next sync, with no
		// local name or handle: it is found by its device id only.
		const p = peer();
		expect(
			pinned.applyServerList({ contacts: [entry(p, { link: "vouched" })] })
				.added,
		).toEqual([p.id]);
		expect(pinned.get(p.id)).toMatchObject({
			status: "active",
			keySource: "vouched",
			localName: "",
			handle: null,
		});
		expect(pinned.trusted(p.id)).toBeDefined();
		expect(pinned.find(p.id)).toHaveLength(1);
		expect(pinned.find("laptop")).toEqual([]);

		// Neither the raw setter nor a confirmed dialog can change it.
		expect(() => pinned.setTrustControlPlaneVouches(false)).toThrow(
			expect.objectContaining({ code: "pinned" }),
		);
		const asked: UserPromptRequest[] = [];
		const confirm: UserPrompter = {
			canPrompt: () => true,
			async ask(request) {
				asked.push(request);
				return { kind: "policy_change", choice: "confirm" } as never;
			},
		};
		expect(
			await requestTrustVouchesChange(pinned, confirm, false),
		).toMatchObject({ status: "pinned", on: true });
		expect(asked).toEqual([]);
		expect(pinned.trusted(p.id)).toBeDefined();

		// Without the variable the stored setting (off) applies again: the
		// vouched contact is not trusted, and the next sync downgrades it.
		expect(book.trusted(p.id)).toBeUndefined();
		book.applyServerList({ contacts: [entry(p, { link: "vouched" })] });
		expect(book.get(p.id)).toMatchObject({
			status: "unverified",
			keySource: "server",
		});

		// Pinned off: a stored "on" does not count, and cannot be set either.
		book.setTrustControlPlaneVouches(true);
		const off = createContactBook(store, {
			ownDeviceId: own.id,
			env: { [TRUST_VOUCHES_ENV]: "0" },
		});
		expect(off.trustsControlPlaneVouches()).toBe(false);
		off.applyServerList({ contacts: [entry(p, { link: "vouched" })] });
		expect(off.trusted(p.id)).toBeUndefined();
		expect(await requestTrustVouchesChange(off, confirm, true)).toMatchObject({
			status: "pinned",
			on: false,
		});
		expect(asked).toEqual([]);
	});

	test("a vouched contact the control plane withdrew comes back vouched when linked again", () => {
		book.setTrustControlPlaneVouches(true);
		const p = peer();
		book.applyServerList({ contacts: [entry(p, { link: "vouched" })] });
		book.setLocalName(p.id, "alice");
		// Withdrawn (the server no longer lists it): removed, not by this user.
		expect(book.applyServerList({ contacts: [] }).removed).toEqual([p.id]);
		expect(book.get(p.id)).toMatchObject({
			status: "removed",
			statusReason: "server_missing",
		});
		expect(isRemovedByPeer(book.get(p.id) as never)).toBe(true);
		// Linked again: trusted again at the next sync, the local name kept.
		const r = book.applyServerList({
			contacts: [entry(p, { link: "vouched" })],
		});
		expect(r.restored).toEqual([p.id]);
		expect(book.trusted(p.id)).toMatchObject({ localName: "alice" });
		// A contact this user removed stays removed whatever the server lists.
		book.remove(p.id);
		book.applyServerList({ contacts: [entry(p, { link: "vouched" })] });
		expect(book.get(p.id)?.status).toBe("removed");
	});

	test("a link that is no longer vouched makes the contact unverified", () => {
		book.setTrustControlPlaneVouches(true);
		const p = peer();
		book.applyServerList({ contacts: [entry(p, { link: "vouched" })] });
		expect(book.trusted(p.id)).toBeDefined();
		const r = book.applyServerList({ contacts: [entry(p)] });
		expect(r.unverified).toEqual([p.id]);
		expect(book.trusted(p.id)).toBeUndefined();
	});

	test("listed keys of an unverified device are not pins; pinVerified trusts it", () => {
		const p = peer();
		book.applyServerList({ contacts: [entry(p)] });
		const other = peer();
		const changed = entry(p);
		changed.device.encryptionPublicKey = base64UrlEncode(other.encryption);
		const r = book.applyServerList({ contacts: [changed] });
		expect(r.keyChanged).toEqual([]);
		expect(book.get(p.id)?.encryptionPublicKey).toEqual(other.encryption);
		const c = book.pinVerified({
			deviceId: p.id,
			signingPublicKey: p.signing,
			encryptionPublicKey: p.encryption,
		});
		expect(c).toMatchObject({ status: "active", keySource: "connect" });
		expect(c.encryptionPublicKey).toEqual(p.encryption);
		// Now pinned: the server list no longer changes the keys.
		expect(book.applyServerList({ contacts: [changed] }).keyChanged).toEqual([
			p.id,
		]);
		expect(book.get(p.id)?.encryptionPublicKey).toEqual(p.encryption);
	});
});

describe("server sync of pinned contacts", () => {
	test("changed keys -> needs_reconnecting, pinned keys kept; same keys again -> active", () => {
		const p = peer();
		connected(p);
		book.applyServerList({ contacts: [entry(p)] });
		const other = peer();
		const changed = entry(p);
		changed.device.encryptionPublicKey = base64UrlEncode(other.encryption);
		const r = book.applyServerList({ contacts: [changed] });
		expect(r.keyChanged).toEqual([p.id]);
		const c = book.get(p.id);
		expect(c).toMatchObject({
			status: "needs_reconnecting",
			statusReason: "key_changed",
		});
		expect(c?.encryptionPublicKey).toEqual(p.encryption);
		expect(c?.observedKeys?.encryption).toEqual(other.encryption);
		expect(book.directory.lookup(p.id)).toBeUndefined();
		expect(book.applyServerList({ contacts: [changed] }).keyChanged).toEqual(
			[],
		);
		expect(book.applyServerList({ contacts: [entry(p)] }).restored).toEqual([
			p.id,
		]);
		expect(book.get(p.id)?.status).toBe("active");
		expect(book.get(p.id)?.observedKeys).toBeNull();
	});

	test("missing or revoked -> removed; back with same keys -> unverified until connected again; user removal sticks", () => {
		const p = peer();
		const q = peer();
		connected(p);
		connected(q);
		book.applyServerList({ contacts: [entry(p), entry(q)] });
		const r = book.applyServerList({ contacts: [entry(q, { revoked: true })] });
		expect(r.removed.sort()).toEqual([p.id, q.id].sort());
		expect(book.get(p.id)?.statusReason).toBe("server_missing");
		expect(book.get(q.id)?.statusReason).toBe("revoked");
		expect(book.list()).toHaveLength(0);
		expect(book.list({ includeRemoved: true })).toHaveLength(2);
		// Listed again with the pinned keys: not trusted again by itself.
		expect(book.applyServerList({ contacts: [entry(p)] }).unverified).toEqual([
			p.id,
		]);
		expect(book.get(p.id)).toMatchObject({
			status: "unverified",
			keySource: "server",
		});
		expect(book.trusted(p.id)).toBeUndefined();
		connected(p);
		expect(book.trusted(p.id)).toBeDefined();
		book.remove(p.id);
		book.applyServerList({ contacts: [entry(p)] });
		expect(book.get(p.id)).toMatchObject({
			status: "removed",
			statusReason: "user_removed",
		});
	});

	test("a new revoked device is not added", () => {
		const p = peer();
		expect(
			book.applyServerList({ contacts: [entry(p, { revoked: true })] })
				.unverified,
		).toEqual([]);
		expect(book.get(p.id)).toBeUndefined();
	});
});

describe("local edits", () => {
	test("names, own-device confirmation, find, policy group", () => {
		const p = peer();
		connected(p);
		book.applyServerList({
			contacts: [entry(p, { displayName: "mallory" })],
		});
		expect(() => book.setLocalName(p.id, "a\nb")).toThrow(ContactError);
		expect(() => book.setLocalName(p.id, "")).toThrow(ContactError);
		book.setLocalName(p.id, "  alice ");
		expect(book.get(p.id)?.localName).toBe("alice");
		expect(book.find("ALICE")).toHaveLength(1);
		// The name the device chose itself is never used for lookup.
		expect(book.find("mallory")).toEqual([]);
		book.confirmOwnDevice(p.id, "laptop");
		expect(book.directory.lookup(p.id)).toEqual({
			localName: "alice",
			ownDevice: true,
		});
		// The own_devices group applies only now.
		store.db
			.prepare(
				"INSERT INTO policy_rules VALUES ('group', 'own_devices', 'task', 'allow', 0, 1, 'user')",
			)
			.run();
		expect(
			evaluatePolicy(store, book.directory, { deviceId: p.id, action: "task" }),
		).toMatchObject({
			effect: "allow",
			source: "own_devices",
		});
		book.clearOwnDevice(p.id);
		expect(
			evaluatePolicy(store, book.directory, { deviceId: p.id, action: "task" })
				.effect,
		).toBe("ask");
		expect(() => book.setLocalName("AAAAAAAAAAAAAAAAAAAAAA", "x")).toThrow(
			"unknown contact",
		);
	});

	test("handles: stored with their source, used by find after local names; a re-pin clears the own-device label", () => {
		const p = peer();
		const q = peer();
		book.pinVerified({
			deviceId: p.id,
			signingPublicKey: p.signing,
			encryptionPublicKey: p.encryption,
			serverDisplayName: "bob",
			handle: { handle: "alice", host: "collab.example" },
		});
		book.pinVerified({
			deviceId: q.id,
			signingPublicKey: q.signing,
			encryptionPublicKey: q.encryption,
		});
		expect(book.get(p.id)?.handle).toEqual({
			handle: "alice",
			host: "collab.example",
			source: "server-attested",
		});
		expect(book.find("alice@collab.example").map((c) => c.deviceId)).toEqual([
			p.id,
		]);
		expect(book.find("ALICE").map((c) => c.deviceId)).toEqual([p.id]);
		// Never by the server display name; a local name wins over a handle.
		expect(book.find("bob")).toEqual([]);
		book.setLocalName(q.id, "alice");
		expect(book.find("alice").map((c) => c.deviceId)).toEqual([q.id]);
		// The device id as a last resort.
		expect(book.find(p.id).map((c) => c.deviceId)).toEqual([p.id]);
		expect(() =>
			book.pinVerified({
				deviceId: p.id,
				signingPublicKey: p.signing,
				encryptionPublicKey: p.encryption,
				handle: { handle: "Not A Handle", host: "collab.example" },
			}),
		).toThrow(ContactError);

		book.confirmOwnDevice(p.id, "laptop");
		const repinned = book.pinVerified({
			deviceId: p.id,
			signingPublicKey: p.signing,
			encryptionPublicKey: p.encryption,
		});
		expect(repinned).toMatchObject({
			ownDeviceConfirmed: false,
			ownDeviceLabel: null,
			handle: null,
		});
	});

	test("pinVerified adds a contact or re-pins one that needs reconnecting", () => {
		const p = peer();
		connected(p);
		book.applyServerList({ contacts: [entry(p)] });
		const changed = entry(p);
		const other = peer();
		changed.device.encryptionPublicKey = base64UrlEncode(other.encryption);
		book.applyServerList({ contacts: [changed] });
		expect(() => book.confirmOwnDevice(p.id, "laptop")).toThrow(ContactError);
		const c = book.pinVerified({
			deviceId: p.id,
			signingPublicKey: p.signing,
			encryptionPublicKey: other.encryption,
		});
		expect(c).toMatchObject({
			status: "active",
			keySource: "connect",
			statusReason: null,
		});
		expect(c.encryptionPublicKey).toEqual(other.encryption);
		expect(() =>
			book.pinVerified({
				deviceId: own.id,
				signingPublicKey: own.signing,
				encryptionPublicKey: own.encryption,
			}),
		).toThrow(ContactError);
	});
});
