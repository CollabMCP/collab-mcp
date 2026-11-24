import {
	contentRetentionMs,
	createTaskEngine,
	type SessionEvent,
} from "@collab-mcp/client-core";
import type { CliContext, Command } from "../command.ts";
import { toJsonLine } from "../output.ts";
import { sanitizeForTerminal } from "../prompt/terminal.ts";
import { itemJson, itemLines, taskJson } from "../render.ts";
import {
	type CliSession,
	goOnline,
	untilAborted,
	withCliSession,
} from "../session.ts";

function sessionEventLine(
	ctx: CliContext,
	cs: CliSession,
	e: SessionEvent,
): string[] | undefined {
	switch (e.type) {
		case "item":
			return itemLines(ctx, cs.session.contacts, e.item);
		case "state":
			return [`[state] ${e.state}${e.stopReason ? ` (${e.stopReason})` : ""}`];
		case "dropped":
			return [
				`[dropped] an item from ${e.outcome.senderDeviceId ? sanitizeForTerminal(e.outcome.senderDeviceId) : "an unknown device"} was not accepted (${e.outcome.reason})`,
			];
		case "contacts": {
			const r = e.result;
			const changes = [
				["added", r.added.length],
				["updated", r.updated.length],
				["key changed", r.keyChanged.length],
				["removed", r.removed.length],
				["restored", r.restored.length],
			].filter(([, n]) => n !== 0);
			return changes.length
				? [`[contacts] ${changes.map(([k, n]) => `${n} ${k}`).join(", ")}`]
				: undefined;
		}
		case "warning":
			return [`[warning] ${sanitizeForTerminal(e.message)}`];
		default:
			return undefined;
	}
}

function sessionEventJson(cs: CliSession, e: SessionEvent): unknown {
	switch (e.type) {
		case "item":
			return { type: "item", item: itemJson(cs.session.contacts, e.item) };
		case "frame":
		case "server_error":
			return undefined;
		default:
			return e;
	}
}

export const listenCommand: Command = {
	name: "listen",
	summary: "Stay connected and print incoming items and task events",
	description: [
		"Keeps this device online: receives queued and new items, keeps the task",
		"log up to date and prints what happens until Ctrl-C. Useful for manual",
		"tests. With --json every event is one JSON line.",
	].join("\n"),
	async run(ctx) {
		return withCliSession(ctx, async (cs) => {
			const engine = createTaskEngine({
				session: cs.session,
				store: cs.store,
				prompter: cs.prompter,
				contentRetentionMs: contentRetentionMs(ctx.env),
			});
			const print = (line: unknown, text: string[] | undefined) => {
				if (ctx.json) {
					if (line !== undefined) ctx.out.raw(toJsonLine(line));
				} else if (text) {
					ctx.out.raw(`${text.join("\n")}\n`);
				}
			};
			const offSession = cs.session.subscribe((e) =>
				print(sessionEventJson(cs, e), sessionEventLine(ctx, cs, e)),
			);
			const offEngine = engine.subscribe((e) => {
				if (e.type === "warning") {
					print(e, [`[task warning] ${sanitizeForTerminal(e.message)}`]);
					return;
				}
				if (e.type === "closed") return;
				const { task, ...rest } = e;
				print(
					{
						type: "task_event",
						event: { ...rest, task: taskJson(cs.session.contacts, task) },
					},
					[`[task ${task.taskId}] ${e.type}: ${task.status}`],
				);
			});
			try {
				await goOnline(ctx, cs);
				engine.sync();
				if (!ctx.json) {
					ctx.out.info(
						`Listening as ${cs.session.device.deviceId} (Ctrl-C to stop)...`,
					);
				}
				await untilAborted(ctx.signal);
				return 0;
			} finally {
				offSession();
				offEngine();
				engine.close();
			}
		});
	},
};
