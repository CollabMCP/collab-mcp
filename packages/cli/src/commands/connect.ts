import type { ConnectResult } from "@collabmcp/client-core";
import type { Command } from "../command.ts";
import { CliError } from "../errors.ts";
import { sanitizeForTerminal } from "../prompt/terminal.ts";
import { contactJson, formatTime, quoted } from "../render.ts";
import {
	contactName,
	goOnline,
	promptRefusal,
	withCliSession,
} from "../session.ts";

function report(
	ctx: Parameters<NonNullable<Command["run"]>>[0],
	result: ConnectResult,
): number {
	if (!result.ok) {
		throw new CliError(
			`connect_${result.reason}`,
			sanitizeForTerminal(result.message),
		);
	}
	if (result.group !== undefined) {
		const group = result.group;
		ctx.out.result(
			{
				role: result.role,
				group,
				serverHost: result.serverHost,
				warnings: result.warnings,
			},
			() => [
				result.role === "owner"
					? `The device that typed the code was added to the group ${quoted(group.name, 64)}.`
					: `Joining the group ${quoted(group.name, 64)}: you are a member once the admin's device has added this device.`,
				...result.warnings.map((w) => `Warning: ${sanitizeForTerminal(w)}`),
			],
		);
		return 0;
	}
	const contact = contactJson(
		result.contact,
		// Pinned by the code just now: trusted whatever the vouch setting.
		false,
	);
	// Server-attested only: the code verifies the device keys, not the account.
	const account =
		result.peerHandle === undefined
			? null
			: result.peerHandle.includes("@")
				? result.peerHandle
				: `${result.peerHandle}@${result.serverHost}`;
	const data = {
		role: result.role,
		contact,
		serverAttestedAccount: account,
		serverHost: result.serverHost,
		ownDevice: result.ownDevice,
		sameAccountHint: result.sameAccountHint,
		warnings: result.warnings,
	};
	ctx.out.result(data, () => {
		const name = contactName(result.contact);
		return [
			`Connected: ${name ? `${quoted(name, 64)} ` : ""}(${result.contact.deviceId}), keys verified with the code.`,
			account !== null
				? `Account (server-attested, not verified by the code): ${quoted(account, 128)}`
				: `Server: ${sanitizeForTerminal(result.serverHost)}`,
			...(result.ownDevice ? ["Marked as one of your own devices."] : []),
			...result.warnings.map((w) => `Warning: ${sanitizeForTerminal(w)}`),
		];
	});
	return 0;
}

export const connectCommand: Command = {
	name: "connect",
	summary: "Connect with another device by code",
	description: [
		"Without a code: opens a connect window and prints a code such as",
		"bob#25-8741. Read it out to the other person (by voice or another",
		"channel you trust) and wait; both sides confirm in the terminal.",
		'With a code: connects to the device that opened it ("collab connect bob#25-8741").',
		"Both sides need an interactive terminal to confirm the other device.",
	].join("\n"),
	args: [
		{
			name: "code",
			description: "Code read out by the other person (name#12-3456)",
		},
	],
	async run(ctx, input) {
		const [code] = input.args;
		return withCliSession(ctx, async (cs) => {
			if (!cs.prompter.canPrompt()) {
				throw promptRefusal(
					ctx,
					"connect_needs_interactive",
					"connecting (confirming the other device)",
				);
			}
			await goOnline(ctx, cs);
			if (code !== undefined) {
				ctx.out.warn("Connecting...");
				const result = await cs.session.connectWithCode(code, {
					signal: ctx.signal,
				});
				return report(ctx, result);
			}
			const window = await cs.session.openConnectWindow();
			const onAbort = () => void window.cancel();
			ctx.signal.addEventListener("abort", onAbort, { once: true });
			try {
				const lines = [
					`Your connect code: ${window.code}`,
					`Read it out to the other person; they run "collab connect ${window.code}".`,
					`The code works once and expires at ${formatTime(window.expiresAt)}. Waiting (Ctrl-C to cancel)...`,
				];
				// The code goes to the terminal, never into the JSON result.
				for (const line of lines) {
					if (ctx.json) ctx.out.warn(line);
					else ctx.out.info(line);
				}
				return report(ctx, await window.done);
			} finally {
				ctx.signal.removeEventListener("abort", onAbort);
			}
		});
	},
};
