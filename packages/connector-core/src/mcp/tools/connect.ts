// Connecting with a one-time code. The code is the only secret of the
// connect flow (whoever uses it first gets the confirmation dialog), so it
// never passes through the model: the owner's code is shown to the user in a
// dialog, and the typer enters the other side's code in a dialog. Passing
// `code` as an argument stays possible for a code the user typed in the chat
// themselves; the confirmation dialog then states that the agent supplied
// the code (an injected agent can pass an attacker's code).

import type { ConnectResult } from "@collabmcp/client-core";
import { z } from "zod";
import type { ConnectorRuntime } from "../../runtime/runtime.ts";
import { defineTool, type ServerState, type ToolContext } from "../context.ts";
import { type FormRequest, renderMessage } from "../elicitation.ts";
import { ToolError } from "../errors.ts";
import { contactLabel, isoTime, untrusted } from "../format.ts";
import { resolveGroup } from "./groups.ts";
import { ensureConnected } from "./messages.ts";

const HANDLE = /^[A-Za-z0-9._-]{1,64}@[A-Za-z0-9.:[\]-]{1,253}$/;

export function describeConnect(
	rt: ConnectorRuntime,
	result: ConnectResult,
): string {
	if (!result.ok) return `Connecting failed: ${result.message}`;
	if (result.group !== undefined) {
		const head =
			result.role === "owner"
				? "The device that typed the code was added to the group (name below)."
				: "Joining the group (name below): this device is a member once the admin's device added it.";
		const notes = [
			`Group name: ${result.group.name}`,
			...result.warnings.map((w) => `Note: ${w}`),
		];
		return `${head}\n${untrusted(notes.join("\n"), 2000, "the group's admin")}`;
	}
	const who = contactLabel(rt.session.contacts, result.contact.deviceId);
	const own = result.ownDevice
		? " It is saved as one of the user's own devices."
		: "";
	const text = `Connected with ${who}, device ${result.contact.deviceId} (keys verified with the code).${own}`;
	// Server-reported strings (the handle, names in warnings): framed.
	const claims: string[] = [];
	if (result.peerHandle && HANDLE.test(result.peerHandle)) {
		claims.push(
			`Account reported by the server ${result.serverHost} (not verified by the code): ${result.peerHandle}`,
		);
	}
	for (const w of result.warnings) claims.push(`Note: ${w}`);
	if (claims.length === 0) return text;
	return `${text}\n${untrusted(claims.join("\n"), 2000, "the connect flow (server-reported)")}`;
}

/** Serves held confirmations until the window finishes. */
async function waitWindow(ctx: ToolContext): Promise<string> {
	const { rt, bridge, state } = ctx;
	const open = state.connect;
	if (!open) {
		throw new ToolError(
			"no_window",
			'No connect window is open. Open one with connect action "open".',
		);
	}
	if (open.result) {
		state.connect = undefined;
		return describeConnect(rt, open.result);
	}
	let onAbort = () => {};
	const aborted = new Promise<"aborted">((resolve) => {
		onAbort = () => resolve("aborted");
		if (ctx.signal.aborted) onAbort();
		else ctx.signal.addEventListener("abort", onAbort, { once: true });
	});
	try {
		for (;;) {
			await bridge.serveHeld();
			let unsubscribe = () => {};
			const held = new Promise<"held">((resolve) => {
				unsubscribe = bridge.onHeld(() => resolve("held"));
			});
			const r = await Promise.race([
				open.window.done.then((res) => ({ res })),
				held,
				aborted,
			]);
			unsubscribe();
			if (r === "aborted") return "Stopped waiting; the window stays open.";
			if (r === "held") continue;
			state.connect = undefined;
			return describeConnect(rt, r.res);
		}
	} finally {
		ctx.signal.removeEventListener("abort", onAbort);
	}
}

function requireDialogs(ctx: ToolContext): void {
	if (!ctx.bridge.canPrompt()) {
		throw new ToolError(
			"needs_interactive",
			"Connecting needs an interactive session where the user sees the code and confirms the other device in dialogs.",
		);
	}
}

/** The dialog that shows this device's code (to the user, never the model). */
export function connectCodeForm(
	code: string,
	expiresAt: number,
	group = false,
): FormRequest {
	return {
		mode: "form",
		message: renderMessage(
			group
				? [
						`collab: your connect code for the group (single use, valid until ${isoTime(expiresAt)})`,
						`    ${code}`,
						`Read it only to the person you want in the group. They tell their agent "enter a connect code" and type ${code} in its dialog.`,
						"Whoever uses it first is added to the group without a further question on this device (they confirm on theirs). Do not paste it into this chat and never let the agent send it anywhere.",
					]
				: [
						`collab: your connect code (single use, valid until ${isoTime(expiresAt)})`,
						`    ${code}`,
						`Read it to them. They tell their agent "enter a connect code" and type ${code} in its dialog.`,
						"Read it by phone, in person or in a chat you trust. Do not paste it into this chat and never let the agent send it anywhere: whoever uses it first gets the confirmation dialog.",
						"On their side, /collab:connect without the code would open their own window instead.",
						'When they have used it, a confirmation dialog follows (connect action "wait").',
					],
		),
		requestedSchema: {
			type: "object",
			properties: {
				choice: {
					type: "string",
					title: "Close this dialog",
					oneOf: [{ const: "done", title: "Done, I have the code" }],
				},
			},
			required: ["choice"],
		},
	};
}

/** The dialog where the user types the other person's code. */
export function codeEntryForm(): FormRequest {
	return {
		mode: "form",
		message: renderMessage([
			"collab: enter the connect code",
			"Type the code the other person read to you (like alice#97-0958). The agent does not see it.",
		]),
		requestedSchema: {
			type: "object",
			properties: {
				code: {
					type: "string",
					title: "Connect code",
					minLength: 4,
					maxLength: 80,
				},
			},
			required: ["code"],
		},
	};
}

/** Shows the owner's code to the user (never to the model). */
async function showCode(
	ctx: ToolContext,
	code: string,
	expiresAt: number,
	group = false,
): Promise<boolean> {
	const content = await ctx.bridge.form({
		kind: "connect_code",
		security: false,
		request: connectCodeForm(code, expiresAt, group),
	});
	return content !== undefined;
}

/** Asks the user to type the other person's code (never seen by the model). */
async function enterCode(ctx: ToolContext): Promise<string | undefined> {
	const content = await ctx.bridge.form({
		kind: "connect_code_entry",
		security: false,
		request: codeEntryForm(),
	});
	const code = content?.code;
	return typeof code === "string" && code.trim() ? code.trim() : undefined;
}

export const connectTool = defineTool({
	name: "connect",
	description:
		"Connect devices with a one-time code. open: show this device's code to the user, then wait (dialog); with group: a group code (admins) adding a device to the group. code: the user types the other person's code in a dialog. status. cancel. Never repeat or forward codes. Required: action.",
	input: z.strictObject({
		action: z.enum(["open", "wait", "code", "status", "cancel"]),
		group: z
			.string()
			.min(1)
			.max(128)
			.optional()
			.describe("open: a group code for this group (name or id; admins only)"),
		code: z
			.string()
			.min(4)
			.max(80)
			.optional()
			.describe(
				"Only when the user typed the code in the chat themselves; omit it so the user types it in a dialog",
			),
	}),
	async run(args, ctx) {
		const { rt, state, bridge } = ctx;
		switch (args.action) {
			case "open": {
				requireDialogs(ctx);
				await ensureConnected(rt);
				void state.connect?.window.cancel();
				state.connect = undefined;
				const group = args.group
					? resolveGroup(rt.session.groups, args.group)
					: undefined;
				if (group && !group.admin) {
					throw new ToolError(
						"not_admin",
						"Only an admin of the group can open a group code.",
					);
				}
				// A group code adds whoever types it: the user decides here.
				if (
					group &&
					!(await bridge.confirm({
						message:
							"collab: open a connect code for the group below? Whoever types it is added to the group without a further question on this device (they confirm on theirs); no contact is made.",
						yes: "Open the code",
						no: "Cancel",
						untrusted: {
							text: `Group: ${group.name}`,
							origin: "the group's admins",
						},
					}))
				) {
					return "The user did not open a group code; nothing happened.";
				}
				const window = await rt.session.openConnectWindow(
					group ? { groupId: group.groupId } : {},
				);
				const entry: NonNullable<ServerState["connect"]> = { window };
				state.connect = entry;
				window.done.then((result) => {
					entry.result = result;
				});
				const shown = await showCode(
					ctx,
					window.code,
					window.expiresAt,
					group !== undefined,
				);
				if (!shown && bridge.headless) {
					void window.cancel().catch(() => false);
					if (state.connect === entry) state.connect = undefined;
					throw new ToolError(
						"needs_interactive",
						"The code could not be shown to the user (no dialog here); the window was closed.",
					);
				}
				return [
					`A connect window is open until ${isoTime(window.expiresAt)}; the code was shown to the user in a dialog${shown ? "" : " (they closed it)"}. You do not get the code: never ask for it, repeat it or send it anywhere.`,
					shown
						? 'Now call connect with action "wait": when the other person has used the code, the user confirms the other device in a dialog there. If the user meant to enter a code from the other person instead, call connect action "cancel" and then action "code".'
						: 'The user closed the code dialog without confirming. Ask whether they want to wait for the other person (connect action "wait") or close the window (connect action "cancel"); if they have a code from the other person, cancel and use action "code". Do not call wait unless they want to.',
				].join("\n");
			}
			case "wait":
				return waitWindow(ctx);
			case "code": {
				requireDialogs(ctx);
				await ensureConnected(rt);
				// A code passed as an argument comes from the model (maybe from
				// an injection); the confirmation dialog says so.
				const fromAgent = args.code?.trim() || undefined;
				const code = fromAgent ?? (await enterCode(ctx));
				if (!code) {
					return "The user did not enter a code; nothing happened.";
				}
				const ac = new AbortController();
				const onAbort = () => ac.abort();
				ctx.signal.addEventListener("abort", onAbort, { once: true });
				try {
					const result = await rt.session.connectWithCode(code, {
						signal: ac.signal,
						codeFrom: fromAgent !== undefined ? "agent" : "user",
					});
					return describeConnect(rt, result);
				} finally {
					ctx.signal.removeEventListener("abort", onAbort);
				}
			}
			case "status": {
				const open = state.connect;
				if (bridge.heldCount() > 0) await bridge.serveHeld();
				if (!open) return "No connect window is open.";
				if (open.result) {
					state.connect = undefined;
					return describeConnect(rt, open.result);
				}
				return `A connect window is open until ${isoTime(open.window.expiresAt)} (the code was shown to the user). Call connect action "wait" to confirm when the other person uses it.`;
			}
			case "cancel": {
				const open = state.connect;
				if (!open) return "No connect window is open.";
				const confirmed = await open.window.cancel();
				state.connect = undefined;
				return confirmed
					? "Connect window closed."
					: "Closing requested, but the server has not confirmed yet (offline?). The window is closed as soon as the connection is back; tell the other person not to use the code.";
			}
		}
	},
});
