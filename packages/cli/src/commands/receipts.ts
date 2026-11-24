import {
	createContactBook,
	readContactSendReceipts,
	readSendReceipts,
	writeContactSendReceipts,
	writeSendReceipts,
} from "@collab-mcp/client-core";
import type { Command } from "../command.ts";
import { openCliStore, toCliError } from "../device.ts";
import { UsageError } from "../errors.ts";
import { peerLabel } from "../render.ts";
import { resolveContact } from "../session.ts";

const SETTINGS = ["on", "off", "default"] as const;

export const receiptsCommand: Command = {
	name: "receipts",
	summary: "Show or change whether this device sends read receipts",
	description: [
		"Receipts tell the sender of a message that it was delivered to this device",
		"and when it was read. On by default.",
		"  collab receipts              show the setting",
		"  collab receipts off          stop sending receipts to every contact",
		"  collab receipts on --contact bob       always send them to bob",
		"  collab receipts default --contact bob  bob follows the device setting",
		"A change applies to messages from then on. Works offline.",
	].join("\n"),
	flags: [
		{
			name: "contact",
			type: "string",
			valueName: "contact",
			description: "Change or show the setting for one contact",
		},
	],
	args: [{ name: "setting", description: "on, off or default (--contact)" }],
	async run(ctx, input) {
		const [setting] = input.args;
		if (
			setting !== undefined &&
			!(SETTINGS as readonly string[]).includes(setting)
		) {
			throw new UsageError("the setting must be on, off or default");
		}
		const ref = input.flags.contact;
		if (setting === "default" && typeof ref !== "string") {
			throw new UsageError('"default" needs --contact');
		}
		const store = await openCliStore(ctx);
		try {
			const device = readSendReceipts(store.db);
			if (typeof ref !== "string") {
				if (setting === "on" || setting === "off") {
					writeSendReceipts(store.db, setting === "on");
				}
				const now = readSendReceipts(store.db);
				ctx.out.result({ sendReceipts: now }, () =>
					setting === undefined
						? `Receipts: ${now ? "on" : "off"} (contacts without their own setting).`
						: `Receipts are now ${now ? "on" : "off"} (contacts without their own setting).`,
				);
				return 0;
			}
			const book = createContactBook(store);
			const contact = resolveContact(book, ref, { anyStatus: true });
			if (setting !== undefined) {
				writeContactSendReceipts(
					store.db,
					contact.deviceId,
					setting === "default" ? null : setting === "on",
				);
			}
			const own = readContactSendReceipts(store.db, contact.deviceId);
			const effective = own ?? device;
			ctx.out.result(
				{
					deviceId: contact.deviceId,
					contactSetting: own,
					sendReceipts: effective,
				},
				() =>
					`Receipts to ${peerLabel(book, contact.deviceId)}: ${effective ? "on" : "off"}${own === null ? " (device setting)" : " (own setting)"}.`,
			);
			return 0;
		} catch (error) {
			throw toCliError(error);
		} finally {
			store.close();
		}
	},
};
