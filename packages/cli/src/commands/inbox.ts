import {
	type InboxFilter,
	type InboxItem,
	MAX_LIST_LIMIT,
} from "@collab-mcp/client-core";
import { DeviceId, isUuidV7 } from "@collab-mcp/protocol";
import type { CliContext, Command, ParsedInput } from "../command.ts";
import { CliError, UsageError } from "../errors.ts";
import { toJsonLine } from "../output.ts";
import {
	fitLine,
	formatTime,
	itemJson,
	itemLines,
	peerLabel,
	sentJson,
	sentLines,
	sentState,
} from "../render.ts";
import {
	type CliSession,
	goOnline,
	interrupted,
	isLoggedIn,
	resolveContact,
	settle,
	untilAborted,
	withCliSession,
} from "../session.ts";
import { optionalId } from "./send.ts";

/** Goes online when logged in and waits for queued items; offline otherwise. */
export async function syncInbox(
	ctx: CliContext,
	cs: CliSession,
	offline: boolean,
): Promise<boolean> {
	if (offline) return false;
	if (!isLoggedIn(cs)) {
		ctx.out.warn("collab: not logged in; showing the local inbox only");
		return false;
	}
	await goOnline(ctx, cs);
	await settle(cs, ctx.signal);
	if (ctx.signal.aborted) throw interrupted();
	return true;
}

function matches(item: InboxItem, filter: InboxFilter): boolean {
	if (filter.unread && item.readAt !== null) return false;
	if (filter.threadId !== undefined && item.threadId !== filter.threadId)
		return false;
	if (
		filter.senderDeviceId !== undefined &&
		item.senderDeviceId !== filter.senderDeviceId
	)
		return false;
	return true;
}

/** Prints items as they arrive until interrupted (JSON lines with --json). */
async function watch(
	ctx: CliContext,
	cs: CliSession,
	filter: InboxFilter,
): Promise<void> {
	const book = cs.session.contacts;
	const off = cs.session.subscribe((e) => {
		if (e.type === "item" && matches(e.item, filter)) {
			if (ctx.json) {
				ctx.out.raw(toJsonLine({ type: "item", item: itemJson(book, e.item) }));
			} else {
				ctx.out.raw(`${itemLines(ctx, book, e.item).join("\n")}\n`);
			}
		} else if (e.type === "state" && e.state !== "connected") {
			ctx.out.warn(`collab: connection ${e.state}`);
		} else if (e.type === "state") {
			ctx.out.warn("collab: connected");
		}
	});
	try {
		ctx.out.warn("Watching for new items (Ctrl-C to stop)...");
		await untilAborted(ctx.signal);
	} finally {
		off();
	}
}

async function runList(ctx: CliContext, input: ParsedInput): Promise<number> {
	const threadId = optionalId(input.flags.thread, "thread");
	const limit = (input.flags.limit as number | undefined) ?? 50;
	const watching = input.flags.watch === true;
	if (watching && input.flags.offline === true) {
		throw new UsageError("--watch needs the server; drop --offline");
	}
	return withCliSession(ctx, async (cs) => {
		const book = cs.session.contacts;
		const from =
			typeof input.flags.from === "string"
				? resolveContact(book, input.flags.from).deviceId
				: undefined;
		const online = await syncInbox(
			ctx,
			cs,
			input.flags.offline === true && !watching,
		);
		if (watching && !online) {
			throw new CliError(
				"not_logged_in",
				'--watch needs a login: run "collab login"',
			);
		}
		const filter: InboxFilter = {
			...(input.flags.unread === true ? { unread: true } : {}),
			...(threadId !== undefined ? { threadId } : {}),
			...(from !== undefined ? { senderDeviceId: from } : {}),
			limit,
		};
		// Newest first from the store; shown oldest first.
		const items = cs.session.inbox.list(filter).reverse();
		const unread = cs.session.inbox.unreadCount();
		if (ctx.json && watching) {
			for (const item of items) {
				ctx.out.raw(toJsonLine({ type: "item", item: itemJson(book, item) }));
			}
		} else {
			ctx.out.result(
				{ items: items.map((i) => itemJson(book, i)), unread },
				() =>
					items.length
						? [
								...items.flatMap((i) => itemLines(ctx, book, i)),
								`${unread} unread. Read one in full with "collab inbox read <itemId>".`,
							]
						: "No items.",
			);
		}
		if (watching) await watch(ctx, cs, filter);
		return 0;
	});
}

const readCommand: Command = {
	name: "read",
	summary: "Show one item in full and mark it read",
	args: [{ name: "itemId", description: "Item id", required: true }],
	async run(ctx, input) {
		const [itemId = ""] = input.args;
		if (!isUuidV7(itemId))
			throw new UsageError(`"${itemId}" is not an item id`);
		return withCliSession(ctx, async (cs) => {
			const book = cs.session.contacts;
			const found = cs.session.inbox.findByItemId(itemId);
			const [item, other] = found;
			if (other) {
				throw new CliError(
					"ambiguous_item",
					"more than one sender used this item id",
				);
			}
			if (!item) {
				const sent = cs.session.inbox.getSent(itemId);
				if (!sent) {
					throw new CliError(
						"item_not_found",
						`no item ${itemId} (run "collab inbox" to fetch new items)`,
					);
				}
				ctx.out.result({ item: sentJson(book, sent) }, () =>
					sentLines(ctx, book, sent),
				);
				return 0;
			}
			cs.session.inbox.markRead([
				{ senderDeviceId: item.senderDeviceId, itemId: item.itemId },
			]);
			const shown = { ...item, readAt: item.readAt ?? Date.now() };
			ctx.out.result({ item: itemJson(book, shown) }, () =>
				itemLines(ctx, book, shown, { maxLines: 100_000 }),
			);
			return 0;
		});
	},
};

const sentCommand: Command = {
	name: "sent",
	summary: "List sent items with their delivery and read state",
	description: [
		"Newest first. The state is the server's (queued, pushed to a",
		"connection, failed) until the recipient's device reports delivered or",
		"read; a recipient may have receipts turned off. Works offline.",
	].join("\n"),
	flags: [
		{
			name: "to",
			type: "string",
			valueName: "contact",
			description: "Only items sent to this contact",
		},
		{
			name: "limit",
			type: "int",
			min: 1,
			max: MAX_LIST_LIMIT,
			valueName: "n",
			description: "At most this many items (default 20)",
		},
	],
	async run(ctx, input) {
		return withCliSession(ctx, async (cs) => {
			const book = cs.session.contacts;
			const to =
				typeof input.flags.to === "string"
					? resolveContact(book, input.flags.to, { anyStatus: true }).deviceId
					: undefined;
			const items = cs.session.inbox.listSent({
				limit: typeof input.flags.limit === "number" ? input.flags.limit : 20,
				...(to !== undefined ? { recipientDeviceId: to } : {}),
			});
			ctx.out.result({ items: items.map((i) => sentJson(book, i)) }, () =>
				items.length === 0
					? ["No sent items."]
					: items.map((i) =>
							fitLine(
								ctx,
								`${formatTime(i.createdMs)}  to ${peerLabel(book, i.recipientDeviceId)}  ${i.kind}  item ${i.itemId}  ${sentState(i)}`,
							),
						),
			);
			return 0;
		});
	},
};

const deleteCommand: Command = {
	name: "delete",
	summary: "Delete a message, or the messages of a thread",
	description: [
		"Deletes one received message (by item id), or with --thread and --from",
		"the messages of that thread in both directions. Task items are never",
		"deleted, nor messages still being sent. Deleted messages are removed from",
		"this device for good and are not received again if the server sends",
		"them once more. Works offline.",
	].join("\n"),
	args: [{ name: "itemId", description: "Item id of a received message" }],
	flags: [
		{
			name: "thread",
			type: "string",
			valueName: "id",
			description: "Delete the messages of this thread (needs --from)",
		},
		{
			name: "from",
			type: "string",
			valueName: "contact",
			description: "The contact (device id or name) of the item or thread",
		},
	],
	async run(ctx, input) {
		const [itemId, extra] = input.args;
		if (extra !== undefined) throw new UsageError("one item id at most");
		const threadId = optionalId(input.flags.thread, "thread");
		if (itemId === undefined && threadId === undefined) {
			throw new UsageError("pass an item id, or --thread and --from");
		}
		if (itemId !== undefined && threadId !== undefined) {
			throw new UsageError("pass an item id or --thread, not both");
		}
		if (itemId !== undefined && !isUuidV7(itemId)) {
			throw new UsageError(`"${itemId}" is not an item id`);
		}
		return withCliSession(ctx, async (cs) => {
			const inbox = cs.session.inbox;
			// A plain device id works too: items of removed contacts and of
			// devices that are no contact any more can still be deleted.
			const fromFlag = input.flags.from;
			const from =
				typeof fromFlag !== "string"
					? undefined
					: (cs.session.contacts.get(fromFlag)?.deviceId ??
						(DeviceId.safeParse(fromFlag).success
							? fromFlag
							: resolveContact(cs.session.contacts, fromFlag).deviceId));
			if (threadId !== undefined) {
				if (from === undefined) {
					throw new UsageError(
						"--thread needs --from (threads are per contact)",
					);
				}
				const r = inbox.deleteThread({ peerDeviceId: from, threadId });
				ctx.out.result(
					{ deleted: { received: r.received, sent: r.sent } },
					() =>
						r.received + r.sent > 0
							? `Deleted ${r.received} received and ${r.sent} sent message(s) of thread ${threadId}.`
							: `No messages to delete in thread ${threadId}.`,
				);
				return 0;
			}
			const id = itemId as string;
			const found = inbox
				.findByItemId(id)
				.filter((i) => from === undefined || i.senderDeviceId === from);
			const [item, other] = found;
			if (other) {
				throw new CliError(
					"ambiguous_item",
					"more than one sender used this item id: pass --from",
				);
			}
			if (!item) {
				throw new CliError("item_not_found", `no received item ${id}`);
			}
			if (item.kind !== "message") {
				throw new CliError(
					"not_deletable",
					"only messages can be deleted; task items stay with their task",
				);
			}
			const r = inbox.deleteItems([
				{ senderDeviceId: item.senderDeviceId, itemId: item.itemId },
			]);
			ctx.out.result({ deleted: { received: r.received, sent: 0 } }, () =>
				r.received > 0
					? `Deleted message ${id}.`
					: `Message ${id} was already deleted.`,
			);
			return 0;
		});
	},
};

export const inboxCommand: Command = {
	name: "inbox",
	summary: "Show received messages and task items",
	description: [
		"Connects to fetch items the server queued (unless --offline), then lists",
		"the newest items, oldest first. Unread items are marked with *.",
		"Everything inside the untrusted blocks was written by the contact.",
		"--watch stays connected and prints new items as they arrive (JSON lines",
		"with --json).",
	].join("\n"),
	flags: [
		{ name: "unread", type: "boolean", description: "Only unread items" },
		{
			name: "thread",
			type: "string",
			valueName: "id",
			description: "Only items of this thread",
		},
		{
			name: "from",
			type: "string",
			valueName: "contact",
			description: "Only items from this contact (device id or name)",
		},
		{
			name: "limit",
			type: "int",
			min: 1,
			max: MAX_LIST_LIMIT,
			valueName: "n",
			description: "At most this many items (default 50)",
		},
		{
			name: "watch",
			type: "boolean",
			description: "Stay connected and print new items (Ctrl-C to stop)",
		},
		{
			name: "offline",
			type: "boolean",
			description: "Do not connect; show what is stored locally",
		},
	],
	subcommands: [readCommand, sentCommand, deleteCommand],
	async run(ctx, input) {
		const [unknown] = input.args;
		if (unknown !== undefined) {
			throw new UsageError(`unknown subcommand "${unknown}"`);
		}
		return runList(ctx, input);
	},
};
