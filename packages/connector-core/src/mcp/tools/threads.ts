import { isAbsolute } from "node:path";
import {
	contentNeedsApproval,
	type MoveTarget,
	type ThreadRef,
} from "@collab-mcp/client-core";
import { isUuidV7 } from "@collab-mcp/protocol";
import { z } from "zod";
import type { ConnectorRuntime } from "../../runtime/runtime.ts";
import { addNotice, defineTool, type ServerState } from "../context.ts";
import { ToolError } from "../errors.ts";
import {
	contactLabel,
	isoTime,
	MAX_RESULT_CHARS,
	quote,
	SNIPPET_CHARS,
	untrusted,
} from "../format.ts";
import { asRouted, resolveContact } from "../resolve.ts";
import {
	contentHidden,
	ERASED_TEXT,
	heldText,
	payloadText,
	pendingTaskText,
} from "./messages.ts";

const ThreadInput = z.strictObject({
	with: z.string().min(1).max(128).describe("Contact name or device id"),
	threadId: z.string().regex(/^[0-9a-f-]{36}$/),
});

function refs(
	rt: ConnectorRuntime,
	threads: ReadonlyArray<z.infer<typeof ThreadInput>> | undefined,
): ThreadRef[] {
	if (!threads || threads.length === 0) {
		throw new ToolError(
			"missing_threads",
			'Pass "threads" (from threads list).',
		);
	}
	return threads.map((t) => {
		const c =
			rt.session.contacts.get(t.with) ??
			resolveContact(rt.session.contacts, t.with);
		return { senderDeviceId: c.deviceId, threadId: t.threadId };
	});
}

/**
 * Shows the handoff note of a `threads move` to the session that receives
 * the moved thread: once per thread and note, as a notice in its next tool
 * result. The note was written by the agent of the session that moved it,
 * so it is framed as untrusted data like any other agent-produced text.
 */
export function watchHandoffNotes(
	rt: ConnectorRuntime,
	state: ServerState,
): () => void {
	const shown = new Set<string>();
	return rt.dispatcher.subscribe((event) => {
		if (
			!event.note ||
			event.instanceId !== rt.instanceId ||
			(event.reason !== "moved" && event.reason !== "pinned") ||
			event.type === "pin_expired"
		) {
			return;
		}
		const key = `${event.senderDeviceId}:${event.threadId}:${event.note}`;
		if (shown.has(key)) return;
		shown.add(key);
		const who = event.senderDeviceId
			? contactLabel(rt.session.contacts, event.senderDeviceId)
			: "a contact";
		addNotice(
			state,
			`Thread ${event.threadId ?? "-"} with ${who} was moved to this session. Handoff note from the session that moved it:
${untrusted(event.note, 2000, "the agent of another session on this device (handoff note)")}`,
		);
	});
}

function target(to: string): MoveTarget {
	if (isAbsolute(to)) return { folder: to };
	if (isUuidV7(to)) return { instanceId: to };
	return { friendlyName: to };
}

function list(rt: ConnectorRuntime): string {
	const d = asRouted(rt.dispatcher);
	const inbox = rt.session.inbox;
	const out: string[] = ["Sessions on this device:"];
	for (const inst of d.listInstances()) {
		const me = inst.instanceId === rt.instanceId ? " (this session)" : "";
		out.push(
			`- ${quote(inst.displayName)}${me}: instance ${inst.instanceId}, folders ${inst.workspace.folders.join(", ") || "-"}`,
		);
	}
	out.push("Threads (newest first):");
	let used = out.join("\n").length;
	for (const t of inbox.threads({ limit: 40 })) {
		const ref = { senderDeviceId: t.peerDeviceId, threadId: t.threadId };
		const pin = d.getPin(ref);
		const first = inbox.thread(
			{ peerDeviceId: t.peerDeviceId, threadId: t.threadId },
			{ limit: 1 },
		)[0];
		const pinText = pin ? `, pinned to ${quote(pin.targetLabel)}` : "";
		const entry = [
			`- thread ${t.threadId} with ${contactLabel(rt.session.contacts, t.peerDeviceId)}: ${t.items} items, ${t.unread} unread, last ${isoTime(t.lastActivityAt)}${pinText}`,
			first?.contentRemovedAt != null
				? ERASED_TEXT
				: first && first.direction === "in" && contentNeedsApproval(first)
					? heldText(rt)
					: first && first.direction === "in" && contentHidden(rt, first)
						? pendingTaskText(rt, first)
						: first
							? untrusted(
									payloadText(first.payload) || "(empty)",
									SNIPPET_CHARS,
									first.direction === "in"
										? `a contact (first item of the thread)`
										: "this device (first item, sent)",
								)
							: "",
		]
			.filter(Boolean)
			.join("\n");
		if (used + entry.length > MAX_RESULT_CHARS - 4000) {
			out.push("(more threads not shown)");
			break;
		}
		out.push(entry);
		used += entry.length + 1;
	}
	out.push(
		'Move with threads action "move" (threads: [{with, threadId}], to: folder path, session name or instance id).',
	);
	return out.join("\n");
}

export const threadsTool = defineTool({
	name: "threads",
	description:
		"Conversations and the sessions on this device: list, move threads to another session or folder (with a handoff note), unpin. Only when the user asks to move conversations. Required: action; move needs threads and to.",
	input: z.strictObject({
		action: z.enum(["list", "move", "unpin"]),
		threads: z.array(ThreadInput).max(50).optional(),
		to: z.string().min(1).max(4096).optional(),
		note: z.string().min(1).max(2000).optional(),
	}),
	async run(args, { rt }) {
		const d = asRouted(rt.dispatcher);
		switch (args.action) {
			case "list":
				return list(rt);
			case "move": {
				if (!args.to) throw new ToolError("missing_target", 'Pass "to".');
				const r = d.moveThreads(refs(rt, args.threads), target(args.to), {
					byInstanceId: rt.instanceId,
					...(args.note ? { note: args.note } : {}),
				});
				return `Moved ${r.pins.length} thread(s) to ${quote(args.to)}; ${r.movedItemIds.length} waiting item(s) moved now. New items of these threads go there too.`;
			}
			case "unpin": {
				const n = d.unpinThreads(refs(rt, args.threads));
				return `Removed ${n} pin(s); these threads follow the normal rules again.`;
			}
		}
	},
});
