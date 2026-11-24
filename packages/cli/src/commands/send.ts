import { NetError, type SendResult } from "@collab-mcp/client-core";
import { ItemData, isUuidV7, newId, sameItemData } from "@collab-mcp/protocol";
import type { Command } from "../command.ts";
import { CliError, EXIT, UsageError } from "../errors.ts";
import { peerJson, peerLabel } from "../render.ts";
import { goOnline, resolveContact, withCliSession } from "../session.ts";

/** Validates an optional UUIDv7 flag (thread or item id). */
export function optionalId(value: unknown, flag: string): string | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "string" || !isUuidV7(value)) {
		throw new UsageError(`--${flag} must be an id (UUIDv7)`);
	}
	return value;
}

/**
 * Structured data from a type and an optional JSON body (spec/signals.md).
 * UsageError when it is not valid data.
 */
export function dataOf(type: unknown, body: unknown): ItemData {
	if (typeof type !== "string")
		throw new UsageError("the data type is missing");
	if (body !== undefined && typeof body !== "string") {
		throw new UsageError("the data body must be JSON text");
	}
	const parsed = ItemData.safeParse({
		type,
		...(body !== undefined ? { body } : {}),
	});
	if (!parsed.success) {
		const issue = parsed.error.issues[0];
		throw new UsageError(
			`invalid data${issue ? ` (${issue.path.join(".") || "data"}: ${issue.message})` : ""}`,
		);
	}
	return parsed.data;
}

export const sendCommand: Command = {
	name: "send",
	summary: "Send a message to a contact",
	description: [
		'Example: collab send bob "can you review the PR?"',
		"The words of the message may also be given unquoted. Durable by default:",
		"the server keeps the message until the contact comes online. With --live",
		"it is only delivered to a connected instance. --data-type (and optionally",
		"--data-body, JSON) attach structured data for the contact's programs.",
	].join("\n"),
	flags: [
		{
			name: "data-type",
			type: "string",
			valueName: "type",
			description: 'Structured data type, e.g. "myapp.calendar_slot"',
		},
		{
			name: "data-body",
			type: "string",
			valueName: "json",
			description: "Structured data body: JSON text (needs --data-type)",
		},
		{
			name: "live",
			type: "boolean",
			description:
				"Live only: fail instead of queueing when the contact is offline",
		},
		{
			name: "thread",
			type: "string",
			valueName: "id",
			description: "Continue an existing thread",
		},
		{
			name: "reply-to",
			type: "string",
			valueName: "itemId",
			description: "The item this message answers",
		},
		{
			name: "item-id",
			type: "string",
			valueName: "id",
			description:
				"Retry a send whose outcome was unknown: the same message with its item id",
		},
	],
	args: [
		{ name: "contact", description: "Device id or name", required: true },
		{
			name: "text",
			description: "Message text",
			required: true,
			variadic: true,
		},
	],
	async run(ctx, input) {
		const [ref = "", ...words] = input.args;
		const text = words.join(" ");
		if (text.trim() === "") throw new UsageError("the message is empty");
		let replyTo = optionalId(input.flags["reply-to"], "reply-to");
		const retryOf = optionalId(input.flags["item-id"], "item-id");
		// Chosen here so a send with an unknown outcome can be retried as is.
		const itemId = retryOf ?? newId();
		let threadId = optionalId(input.flags.thread, "thread");
		const deliveryClass = input.flags.live === true ? "live_only" : "durable";
		if (
			input.flags["data-body"] !== undefined &&
			input.flags["data-type"] === undefined
		) {
			throw new UsageError("--data-body needs --data-type");
		}
		const itemData =
			input.flags["data-type"] !== undefined
				? dataOf(input.flags["data-type"], input.flags["data-body"])
				: undefined;
		return withCliSession(ctx, async (cs) => {
			const contact = resolveContact(cs.session.contacts, ref);
			if (retryOf !== undefined) {
				// A retry repeats the stored message exactly; its thread and
				// reply-to are taken from it when not given.
				const earlier = cs.session.inbox.getSent(retryOf);
				if (earlier) {
					const p = earlier.payload;
					const same =
						p.kind === "message" &&
						earlier.recipientDeviceId === contact.deviceId &&
						earlier.deliveryClass === deliveryClass &&
						p.text === text &&
						sameItemData(p.data, itemData) &&
						(threadId === undefined || threadId === p.threadId) &&
						(replyTo === undefined || replyTo === p.replyTo);
					if (!same || p.kind !== "message") {
						throw new CliError(
							"retry_mismatch",
							`item ${retryOf} was sent with other content (recipient, text, data, thread, reply-to or --live differ). A retry must repeat the same message; leave out --item-id to send a new one`,
							EXIT.error,
							{ itemId: retryOf },
						);
					}
					threadId = p.threadId;
					replyTo = p.replyTo;
				}
			}
			const thread = threadId ?? newId();
			await goOnline(ctx, cs);
			let sent: SendResult;
			try {
				sent = await cs.session.sendMessage({
					to: contact.deviceId,
					text,
					...(itemData ? { data: itemData } : {}),
					deliveryClass,
					threadId: thread,
					itemId,
					...(replyTo !== undefined ? { replyTo } : {}),
				});
			} catch (error) {
				if (
					error instanceof NetError &&
					(error.code === "send_timeout" || error.code === "connection_lost")
				) {
					throw new CliError(
						"send_unknown",
						`the server did not confirm the message; it may or may not have arrived. Retry safely with the same message and ids: --item-id ${itemId} --thread ${thread}`,
						EXIT.error,
						{ itemId, threadId: thread, to: contact.deviceId },
					);
				}
				throw error;
			}
			const book = cs.session.contacts;
			const data = {
				itemId: sent.itemId,
				status: sent.status,
				threadId: sent.threadId ?? thread,
				to: peerJson(book, contact.deviceId),
			};
			ctx.out.result(data, () => [
				`Sent to ${peerLabel(book, contact.deviceId)}: ${sent.status}.`,
				`item ${data.itemId}  thread ${data.threadId ?? "-"}`,
			]);
			return 0;
		});
	},
};

export const signalCommand: Command = {
	name: "signal",
	summary: "Send structured data without a message to a contact",
	description: [
		'Example: collab signal bob myapp.task_status \'{"id":23,"state":"done"}\'',
		"A signal is data for the contact's agent or program, not a message for a",
		"person. The body is optional JSON text. Durable by default (the server keeps",
		"it for a day); with --live it is only delivered to a connected instance.",
	].join("\n"),
	flags: [
		{
			name: "live",
			type: "boolean",
			description:
				"Live only: fail instead of queueing when the contact is offline",
		},
		{
			name: "thread",
			type: "string",
			valueName: "id",
			description: "The thread it belongs to",
		},
		{
			name: "reply-to",
			type: "string",
			valueName: "itemId",
			description: "The item it refers to",
		},
		{
			name: "task",
			type: "string",
			valueName: "taskId",
			description: "The task with this contact it refers to",
		},
		{
			name: "item-id",
			type: "string",
			valueName: "id",
			description:
				"Retry a send whose outcome was unknown: the same signal with its item id",
		},
	],
	args: [
		{ name: "contact", description: "Device id or name", required: true },
		{
			name: "type",
			description: "Data type, e.g. myapp.seen",
			required: true,
		},
		{ name: "body", description: "JSON text" },
	],
	async run(ctx, input) {
		const [ref = "", type, body] = input.args;
		const data = dataOf(type, body);
		const replyTo = optionalId(input.flags["reply-to"], "reply-to");
		let threadId = optionalId(input.flags.thread, "thread");
		const taskId = optionalId(input.flags.task, "task");
		const retryOf = optionalId(input.flags["item-id"], "item-id");
		const itemId = retryOf ?? newId();
		const deliveryClass = input.flags.live === true ? "live_only" : "durable";
		return withCliSession(ctx, async (cs) => {
			const contact = resolveContact(cs.session.contacts, ref);
			if (replyTo !== undefined) {
				// The item it refers to, from that contact: its thread by default.
				const item = cs.session.inbox
					.findByItemId(replyTo)
					.find((i) => i.senderDeviceId === contact.deviceId);
				if (!item) {
					throw new CliError(
						"item_not_found",
						`no item ${replyTo} from that contact`,
					);
				}
				threadId ??= item.threadId ?? undefined;
			}
			if (retryOf !== undefined) {
				const earlier = cs.session.inbox.getSent(retryOf);
				const p = earlier?.payload;
				if (
					earlier &&
					(p?.kind !== "signal" ||
						earlier.recipientDeviceId !== contact.deviceId ||
						earlier.deliveryClass !== deliveryClass ||
						!sameItemData(p.data, data) ||
						p.threadId !== threadId ||
						p.replyTo !== replyTo ||
						p.taskId !== taskId)
				) {
					throw new CliError(
						"retry_mismatch",
						`item ${retryOf} was sent with other content. A retry must repeat the same signal; leave out --item-id to send a new one`,
						EXIT.error,
						{ itemId: retryOf },
					);
				}
			}
			await goOnline(ctx, cs);
			let sent: SendResult;
			try {
				sent = await cs.session.sendSignal({
					to: contact.deviceId,
					data,
					deliveryClass,
					itemId,
					...(threadId !== undefined ? { threadId } : {}),
					...(replyTo !== undefined ? { replyTo } : {}),
					...(taskId !== undefined ? { taskId } : {}),
				});
			} catch (error) {
				if (
					error instanceof NetError &&
					(error.code === "send_timeout" || error.code === "connection_lost")
				) {
					throw new CliError(
						"send_unknown",
						`the server did not confirm the signal; it may or may not have arrived. Retry safely with the same arguments and --item-id ${itemId}`,
						EXIT.error,
						{ itemId, to: contact.deviceId },
					);
				}
				throw error;
			}
			const book = cs.session.contacts;
			const out = {
				itemId: sent.itemId,
				status: sent.status,
				type: data.type,
				to: peerJson(book, contact.deviceId),
			};
			ctx.out.result(out, () => [
				`Signal ${data.type} sent to ${peerLabel(book, contact.deviceId)}: ${sent.status}.`,
				`item ${out.itemId}`,
			]);
			return 0;
		});
	},
};
