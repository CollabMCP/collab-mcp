import {
	type Contact,
	isRemovedByPeer,
	MAX_LOCAL_NAME_LENGTH,
} from "@collab-mcp/client-core";
import { z } from "zod";
import { defineTool } from "../context.ts";
import type { ElicitationBridge } from "../elicitation.ts";
import { clipQuoted, renderMessage } from "../elicitation.ts";
import { ToolError } from "../errors.ts";
import { handleOf, localNameOf, quote, trustOf, untrusted } from "../format.ts";
import {
	matchContacts,
	matchRemovedByPeer,
	resolveContact,
} from "../resolve.ts";

const input = z.strictObject({
	action: z.enum(["list", "resolve", "rename", "remove"]),
	contact: z
		.string()
		.min(1)
		.max(128)
		.optional()
		.describe("Name or device id (resolve, rename, remove)"),
	name: z
		.string()
		.min(1)
		.max(64)
		.optional()
		.describe("New local name (rename; the user confirms it in a dialog)"),
});

function line(c: Contact): string {
	const name = localNameOf(c);
	const own =
		c.ownDeviceConfirmed && c.ownDeviceLabel
			? `, own device ${quote(c.ownDeviceLabel)}`
			: "";
	const handle = handleOf(c);
	const account = handle ? `, account ${handle} (server-attested)` : "";
	const hint =
		c.status === "unverified"
			? " (connect with a code to use it)"
			: isRemovedByPeer(c)
				? " (no longer reachable: they removed you, or their device was deleted; reconnect with a new connect code)"
				: "";
	return `- ${name ? quote(name) : "(no name)"}: device ${c.deviceId}, ${trustOf(c)}${hint}${account}${own}`;
}

/** Core text of a contact for dialogs: no server- or peer-chosen strings. */
function dialogLines(c: Contact): string[] {
	const own =
		c.ownDeviceConfirmed && c.ownDeviceLabel
			? [`Your own device, labelled ${clipQuoted(c.ownDeviceLabel, 64)}`]
			: [];
	return [
		`Device: ${c.deviceId} (${trustOf(c)})`,
		`Current local name: ${c.localName ? clipQuoted(c.localName, 64) : "(none)"}`,
		...own,
	];
}

/** Server- and peer-chosen strings of a contact, for the framed block. */
function claimsOf(c: Contact): string[] {
	const handle = handleOf(c);
	return [
		...(handle
			? [`Account handle reported by the server (not verified): ${handle}`]
			: []),
		...(c.serverDisplayName
			? [`Name the device gave itself: ${c.serverDisplayName}`]
			: []),
	];
}

/** Server-supplied names are untrusted: shown in one framed block. */
function serverNames(contacts: Contact[]): string {
	const named = contacts.filter((c) => c.serverDisplayName);
	if (named.length === 0) return "";
	return `\n\nNames the devices gave themselves (not used for matching):\n${untrusted(
		named.map((c) => `${c.deviceId}: ${c.serverDisplayName}`).join("\n"),
		4000,
		"the server's contact list",
	)}`;
}

/** Another contact already known by this name (local name or own-device label). */
function nameTakenBy(
	all: readonly Contact[],
	deviceId: string,
	name: string,
): Contact | undefined {
	const n = name.toLowerCase();
	return all.find(
		(c) =>
			c.deviceId !== deviceId &&
			(c.localName.toLowerCase() === n ||
				(c.ownDeviceConfirmed && c.ownDeviceLabel?.toLowerCase() === n)),
	);
}

/** Throws `needs_interactive` when this session cannot show dialogs. */
export function requireDialogs(bridge: ElicitationBridge, what: string): void {
	if (!bridge.canPrompt()) {
		throw new ToolError(
			"needs_interactive",
			`${what} is confirmed by the user in a dialog; this session cannot show dialogs.`,
		);
	}
}

const RENAME_CHOICES = [
	["rename", "Rename this device"],
	["keep", "Keep the current name"],
] as const;

export const contactsTool = defineTool({
	name: "contacts",
	description:
		"collab contacts: list, resolve a name to one contact (ask the user when ambiguous), rename (the user confirms the new local name in a dialog), remove (confirmed in a dialog). Shows whether each contact is verified. Required: action; contact for resolve, rename and remove; name for rename.",
	input,
	readOnly: false,
	async run(args, { rt, bridge }) {
		const book = rt.session.contacts;
		switch (args.action) {
			case "list": {
				// Contacts that removed this device stay listed (sending to them fails).
				const all = book
					.list({ includeRemoved: true })
					.filter((c) => c.status !== "removed" || isRemovedByPeer(c));
				if (all.length === 0) {
					return "No contacts yet. Connect with someone using the connect tool.";
				}
				return `Contacts (${all.length}):\n${all.map(line).join("\n")}${serverNames(all)}`;
			}
			case "resolve": {
				if (!args.contact)
					throw new ToolError("missing_contact", 'Pass "contact".');
				const found = matchContacts(book, args.contact);
				if (found.length === 1) return `Match:\n${line(found[0] as Contact)}`;
				if (found.length === 0) {
					resolveContact(book, args.contact); // throws with the list of names
				}
				return `Ambiguous, ask the user which one:\n${found.map(line).join("\n")}`;
			}
			case "rename": {
				if (!args.contact || !args.name) {
					throw new ToolError("missing_argument", 'Pass "contact" and "name".');
				}
				// The local name is the user's word for a device in every dialog:
				// only the user sets it, in a dialog that names the device.
				const c = resolveContact(book, args.contact);
				requireDialogs(bridge, "Renaming a contact");
				const answer = await bridge.form({
					kind: "confirm",
					security: true,
					request: {
						mode: "form",
						message: renderMessage(
							[
								`collab: rename device ${c.deviceId}?`,
								...dialogLines(c),
								"New local name: the field below, as requested by the agent. Check that this is the device you mean and change the name if you want.",
							],
							[
								`New name requested by the agent: ${args.name}`,
								...claimsOf(c),
							].join("\n"),
							"the agent's request and the server",
						),
						requestedSchema: {
							type: "object",
							properties: {
								choice: {
									type: "string",
									title: "Decision",
									oneOf: RENAME_CHOICES.map(([value, title]) => ({
										const: value,
										title,
									})),
								},
								name: {
									type: "string",
									title: "New local name (stored on this device only)",
									maxLength: MAX_LOCAL_NAME_LENGTH,
									default: args.name,
								},
							},
							required: ["choice", "name"],
						},
					},
				});
				if (answer?.choice !== "rename") {
					return "The user kept the current name; nothing changed.";
				}
				const name = typeof answer.name === "string" ? answer.name.trim() : "";
				if (!name) {
					return "The user left the name empty; nothing changed.";
				}
				const taken = nameTakenBy(book.list(), c.deviceId, name);
				if (taken) {
					throw new ToolError(
						"name_taken",
						`Another contact (device ${taken.deviceId}) is already called ${quote(name)}; nothing changed. Ask the user for a different name.`,
					);
				}
				const updated = book.setLocalName(c.deviceId, name);
				return `Renamed after the user confirmed:\n${line(updated)}`;
			}
			case "remove": {
				if (!args.contact)
					throw new ToolError("missing_contact", 'Pass "contact".');
				let found = matchContacts(book, args.contact);
				// A contact the server no longer lists can be removed too (then hidden).
				if (found.length === 0) {
					const gone = matchRemovedByPeer(book, args.contact);
					if (gone.length === 1) found = gone;
				}
				if (found.length !== 1) resolveContact(book, args.contact);
				const target = found[0] as Contact;
				requireDialogs(bridge, "Removing a contact");
				const claims = claimsOf(target);
				const yes = await bridge.confirm({
					message: [
						"collab: remove this contact?",
						...dialogLines(target),
						"Removing it means connecting again with a new code before you can exchange anything.",
					].join("\n"),
					yes: "Remove the contact",
					no: "Keep it",
					...(claims.length > 0
						? {
								untrusted: {
									text: claims.join("\n"),
									origin: "the server",
								},
							}
						: {}),
				});
				if (!yes) return "The user kept the contact; nothing changed.";
				// Locally first (its items are dropped from now on), then on the
				// server, which blocks the link in both directions.
				const r = await rt.session.removeContact(target.deviceId);
				const removed = r.contact;
				const server = r.serverRemoved
					? "The server removed the link too: nothing more can be sent between the two devices."
					: "The server could not be told (offline, or it does not list the contact); this device drops everything from it anyway.";
				return `Removed ${quote(localNameOf(removed) ?? removed.deviceId)} (device ${removed.deviceId}). ${server} Connecting again needs a new code.`;
			}
		}
	},
});
