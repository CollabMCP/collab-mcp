import {
	type Contact,
	formatHandle,
	isRemovedByPeer,
	requestTrustVouchesChange,
	TRUST_VOUCHES_ENV,
	UNVERIFIED_HINT,
} from "@collab-mcp/client-core";
import type { CliContext, Command, ParsedInput } from "../command.ts";
import { CliError, UsageError } from "../errors.ts";
import { sanitizeForTerminal } from "../prompt/terminal.ts";
import { contactJson, fitLine, quoted } from "../render.ts";
import {
	type CliSession,
	type ContactTrust,
	contactName,
	contactTrust,
	isLoggedIn,
	promptRefusal,
	resolveContact,
	withCliSession,
} from "../session.ts";

const TRUST_TEXT: Record<ContactTrust, string> = {
	verified: "verified",
	vouched: "vouched (trusted via the control plane, not by code)",
	unverified: UNVERIFIED_HINT,
	needs_reconnecting: "needs reconnecting (keys changed; connect again)",
	removed_by_peer:
		"no longer reachable (they removed you, or their device was deleted; reconnect with a new connect code)",
};

function contactLine(c: Contact, trustVouches: boolean): string {
	const name = contactName(c);
	const own = c.ownDeviceConfirmed
		? `  own device${c.ownDeviceLabel ? ` ${quoted(c.ownDeviceLabel, 32)}` : ""}`
		: "";
	const handle = formatHandle(c.handle);
	const attested = handle
		? `  account ${quoted(handle, 64)} (server-attested)`
		: "";
	const removed =
		c.status === "removed" && !isRemovedByPeer(c) ? "  (removed)" : "";
	return `${(name ? quoted(name, 32) : "(no name)").padEnd(20)} ${c.deviceId}  ${TRUST_TEXT[contactTrust(c, trustVouches)]}${attested}${own}${removed}`;
}

/** Syncs with the server when logged in; a failed sync is only a warning. */
async function refresh(ctx: CliContext, cs: CliSession): Promise<void> {
	if (!isLoggedIn(cs)) return;
	try {
		await cs.session.syncContacts();
	} catch (error) {
		ctx.out.warn(
			`collab: could not sync contacts (${error instanceof Error ? error.message : String(error)}); showing the local list`,
		);
	}
}

const listFlags = [
	{
		name: "offline",
		type: "boolean",
		description: "Do not sync with the server first",
	},
	{
		name: "all",
		type: "boolean",
		description: "Include contacts you removed",
	},
] as const;

async function runList(ctx: CliContext, input: ParsedInput): Promise<number> {
	return withCliSession(ctx, async (cs) => {
		if (input.flags.offline !== true) await refresh(ctx, cs);
		const book = cs.session.contacts;
		const vouches = book.trustsControlPlaneVouches();
		// Contacts that removed this device stay listed, so the user sees why
		// sending fails; the user's own removals only with --all.
		const list = book
			.list({ includeRemoved: true })
			.filter(
				(c) =>
					input.flags.all === true ||
					c.status !== "removed" ||
					isRemovedByPeer(c),
			);
		ctx.out.result(
			{
				contacts: list.map((c) => contactJson(c, vouches)),
				trustControlPlaneVouches: vouches,
				trustControlPlaneVouchesPinned: book.trustVouchesPinned(),
			},
			() =>
				list.length
					? list.map((c) => fitLine(ctx, contactLine(c, vouches)))
					: 'No contacts yet. Connect with "collab connect".',
		);
		return 0;
	});
}

const listCommand: Command = {
	name: "list",
	summary: "List contacts with their trust status",
	flags: listFlags,
	run: runList,
};

const renameCommand: Command = {
	name: "rename",
	summary: "Set the local name of a contact",
	description:
		"The name is stored on this device only. Commands accept it in place of the device id.",
	args: [
		{ name: "contact", description: "Device id or name", required: true },
		{ name: "newName", description: "New local name", required: true },
	],
	async run(ctx, input) {
		const [ref = "", newName = ""] = input.args;
		return withCliSession(ctx, async (cs) => {
			const book = cs.session.contacts;
			const c = resolveContact(book, ref, { anyStatus: true });
			// A name another contact already has would make lookups ambiguous.
			const wanted = newName.trim().toLowerCase();
			const taken = book
				.list()
				.find(
					(o) =>
						o.deviceId !== c.deviceId &&
						(o.localName.toLowerCase() === wanted ||
							(o.ownDeviceConfirmed &&
								o.ownDeviceLabel?.toLowerCase() === wanted)),
				);
			if (taken) {
				throw new CliError(
					"name_taken",
					`contact ${taken.deviceId} already has the name ${quoted(newName, 64)}; choose another name`,
				);
			}
			const updated = book.setLocalName(c.deviceId, newName);
			ctx.out.result(
				{ contact: contactJson(updated, book.trustsControlPlaneVouches()) },
				() =>
					`Renamed ${updated.deviceId} to ${quoted(updated.localName, 64)}.`,
			);
			return 0;
		});
	},
};

const removeCommand: Command = {
	name: "remove",
	summary: "Remove a contact (on this device and on the server)",
	description:
		"Items from a removed contact are dropped unread. The server deletes the link in both directions and purges items queued between the two devices, so the contact can no longer send to this device. Connect again with a code to restore it.",
	args: [{ name: "contact", description: "Device id or name", required: true }],
	async run(ctx, input) {
		const [ref = ""] = input.args;
		return withCliSession(ctx, async (cs) => {
			const book = cs.session.contacts;
			const c = resolveContact(book, ref, { anyStatus: true });
			const r = await cs.session.removeContact(c.deviceId);
			const removed = r.contact;
			ctx.out.result(
				{
					contact: contactJson(removed, book.trustsControlPlaneVouches()),
					serverRemoved: r.serverRemoved,
				},
				() =>
					r.error === undefined
						? `Removed ${removed.deviceId}.`
						: `Removed ${removed.deviceId} on this device; the server could not be updated (${sanitizeForTerminal(r.error)}). Run the command again to retry.`,
			);
			return 0;
		});
	},
};

const trustVouchesCommand: Command = {
	name: "trust-vouches",
	summary: "Trust contacts vouched for by the control plane (on/off)",
	description: [
		"Off by default: only contacts connected with a code are used. On: contacts",
		"the control plane vouches for are trusted too, without a code. Turning",
		"it on needs your confirmation in the terminal; turning it off does not.",
		"Without an argument it shows the current setting. While the environment",
		"variable COLLAB_TRUST_CONTROL_PLANE_VOUCHES is set (1: on, anything else:",
		"off) it decides and cannot be changed here.",
	].join("\n"),
	args: [{ name: "state", description: "on or off" }],
	async run(ctx, input) {
		const [state] = input.args;
		if (state !== undefined && state !== "on" && state !== "off") {
			throw new UsageError('use "on" or "off"');
		}
		return withCliSession(ctx, async (cs) => {
			const book = cs.session.contacts;
			const current = book.trustsControlPlaneVouches();
			const pinned = book.trustVouchesPinned();
			const show = (on: boolean, changed: boolean) =>
				ctx.out.result(
					{ trustControlPlaneVouches: on, pinned, changed },
					() =>
						`${
							on
								? "Contacts vouched for by the control plane are trusted."
								: "Only contacts connected with a code are trusted."
						}${pinned ? ` (set by ${TRUST_VOUCHES_ENV})` : ""}`,
				);
			const wanted = state === undefined ? current : state === "on";
			if (wanted === current) {
				show(current, false);
				return 0;
			}
			if (pinned) {
				throw new CliError(
					"pinned",
					`not changed: ${TRUST_VOUCHES_ENV} sets this for this device; change or unset it where the client is started`,
				);
			}
			// Turning it on needs a confirmed prompt (client-core); off does not.
			if (wanted && !cs.prompter.canPrompt()) {
				throw promptRefusal(
					ctx,
					"needs_interactive",
					"trusting control-plane vouches",
				);
			}
			const outcome = await requestTrustVouchesChange(
				book,
				cs.prompter,
				wanted,
			);
			if (outcome.status === "cannot_prompt") {
				throw promptRefusal(
					ctx,
					"needs_interactive",
					"trusting control-plane vouches",
				);
			}
			if (outcome.status === "stale") {
				throw new CliError(
					"stale",
					"not changed: the setting changed while you were asked; run the command again",
				);
			}
			if (outcome.status !== "applied" && outcome.status !== "unchanged") {
				throw new CliError("not_confirmed", "not changed: you did not confirm");
			}
			if (outcome.on && isLoggedIn(cs)) await refresh(ctx, cs);
			show(outcome.on, outcome.status === "applied");
			return 0;
		});
	},
};

export const contactsCommand: Command = {
	name: "contacts",
	summary: "List, rename or remove contacts",
	description: [
		'Without a subcommand: the same as "contacts list".',
		"Trust: verified (connected by code), vouched (control plane, when",
		`opted in), ${UNVERIFIED_HINT} (only listed by the server), needs`,
		"reconnecting (the server reported other keys), no longer reachable (the",
		"server no longer lists it: they removed you, or their device was",
		"deleted; connect again with a new code, or remove it). Account handles",
		"are server-attested: the code verifies the device keys, not the account.",
	].join("\n"),
	flags: listFlags,
	subcommands: [listCommand, renameCommand, removeCommand, trustVouchesCommand],
	async run(ctx, input) {
		const [unknown] = input.args;
		if (unknown !== undefined) {
			throw new UsageError(`unknown subcommand "${unknown}"`);
		}
		return runList(ctx, input);
	},
};
