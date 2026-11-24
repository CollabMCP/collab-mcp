// Resolving what the agent names (contacts, inbox items, tasks) to records.
// Names are matched against local names (set by the user), confirmed
// own-device labels, the account handle from the connect flow and device
// ids; the server's display name never resolves a recipient (a server could
// otherwise make "alice" point at another device). "my laptop" matches only
// a confirmed own-device label. Handles are server-attested: the full
// `handle@host`, or the short handle when exactly one trusted contact has
// it. Only trusted contacts are used for sending.

import {
	type Contact,
	type ContactBook,
	type Dispatcher,
	type Inbox,
	type InboxItem,
	isRemovedByPeer,
	type RoutedDispatcher,
	removedByPeerText,
} from "@collab-mcp/client-core";
import { DEVICE_ID_PATTERN } from "@collab-mcp/protocol";
import { ToolError } from "./errors.ts";
import { localNameOf, quote, trustOf } from "./format.ts";

function describe(c: Contact): string {
	const name = localNameOf(c);
	return `${name ? quote(name) : "(no name)"} device ${c.deviceId} (${trustOf(c)})`;
}

/** Contacts matching a device id, local name or own-device label. */
export function matchContacts(contacts: ContactBook, ref: string): Contact[] {
	const r = ref.trim();
	if (DEVICE_ID_PATTERN.test(r)) {
		const c = contacts.get(r);
		return c && c.status !== "removed" ? [c] : [];
	}
	const n = r.toLowerCase();
	const all = contacts.list();
	const ownLabel = (c: Contact, label: string) =>
		c.ownDeviceConfirmed && c.ownDeviceLabel?.toLowerCase() === label;
	const byName = all.filter(
		(c) => c.localName.toLowerCase() === n || ownLabel(c, n),
	);
	if (byName.length > 0) return byName;
	const my = /^my\s+(.+)$/.exec(n);
	if (my) {
		// "my laptop": only the user's own devices, by their confirmed label.
		const label = (my[1] ?? "").trim();
		return all.filter((c) => ownLabel(c, label));
	}
	if (n.includes("@")) {
		return all.filter(
			(c) =>
				c.handle !== null &&
				`${c.handle.handle}@${c.handle.host}`.toLowerCase() === n,
		);
	}
	const byHandle = all.filter(
		(c) => c.handle !== null && c.handle.handle.toLowerCase() === n,
	);
	const trusted = byHandle.filter((c) => contacts.trusted(c.deviceId));
	// A short handle names one contact only when exactly one trusted contact
	// has it (handles of different servers can collide).
	return trusted.length > 0 ? trusted : byHandle;
}

/**
 * Contacts the server no longer lists (`isRemovedByPeer`) matching a device
 * id, local name or own-device label. Only consulted when no other contact
 * matches: a new device may have the old one's name.
 */
export function matchRemovedByPeer(
	contacts: ContactBook,
	ref: string,
): Contact[] {
	const r = ref.trim();
	const key = r.toLowerCase();
	return contacts
		.list({ includeRemoved: true })
		.filter(
			(c) =>
				isRemovedByPeer(c) &&
				(c.deviceId === r ||
					c.localName.toLowerCase() === key ||
					(c.ownDeviceConfirmed && c.ownDeviceLabel?.toLowerCase() === key)),
		);
}

/** Exactly one active contact, or a ToolError listing what to do. */
export function resolveContact(contacts: ContactBook, ref: string): Contact {
	const found = matchContacts(contacts, ref);
	if (found.length === 1) {
		const c = found[0] as Contact;
		const trusted = contacts.trusted(c.deviceId);
		if (!trusted) {
			throw new ToolError(
				"contact_not_trusted",
				c.status === "unverified"
					? `${describe(c)} is not verified: connect with a code first (tool connect).`
					: `${describe(c)} needs reconnecting: connect again with a new code.`,
			);
		}
		return trusted;
	}
	if (found.length > 1) {
		throw new ToolError(
			"ambiguous_contact",
			`Several contacts match ${quote(ref)}: ${found.map(describe).join("; ")}. Ask the user which one and pass its device id.`,
		);
	}
	// A contact the server no longer lists: say so instead of "no contact".
	const gone = matchRemovedByPeer(contacts, ref);
	if (gone.length === 1 && gone[0]) {
		throw new ToolError("contact_removed", `${removedByPeerText(gone[0])}.`);
	}
	const names = contacts
		.list()
		.map((c) => localNameOf(c))
		.filter((n): n is string => Boolean(n));
	throw new ToolError(
		"unknown_contact",
		`No contact named ${quote(ref)}. ${names.length > 0 ? `Contacts: ${names.map((n) => quote(n)).join(", ")}.` : "There are no contacts yet: connect first (tool connect)."}`,
	);
}

/**
 * An inbox item by id, scoped to its sender: item ids are chosen by senders
 * and unique only per sender. Without `senderDeviceId` the id must belong to
 * exactly one sender (`ambiguous_item` otherwise).
 */
export function findInboxItem(
	inbox: Inbox,
	itemId: string,
	senderDeviceId?: string,
): InboxItem {
	if (senderDeviceId) {
		const item = inbox.get(senderDeviceId, itemId);
		if (item) return item;
	} else {
		const matches = inbox.findByItemId(itemId);
		const senders = [...new Set(matches.map((i) => i.senderDeviceId))];
		if (senders.length > 1) {
			throw new ToolError(
				"ambiguous_item",
				`Several contacts sent an item with id ${itemId} (devices ${senders.join(", ")}): pass the contact ("from", or "to" for a reply).`,
			);
		}
		if (matches[0]) return matches[0];
	}
	throw new ToolError(
		"unknown_item",
		`No inbox item ${itemId}${senderDeviceId ? ` from device ${senderDeviceId}` : ""}. List items with the inbox tool.`,
	);
}

export function asRouted(dispatcher: Dispatcher): RoutedDispatcher {
	if (dispatcher.mode !== "routed") {
		throw new ToolError(
			"direct_mode",
			"This device runs in direct dispatch mode: threads are not routed between sessions.",
		);
	}
	return dispatcher;
}
