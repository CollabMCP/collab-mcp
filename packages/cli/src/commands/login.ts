import {
	accountStatus,
	readAccount,
	resolveServerUrl,
	SERVER_URL_ENV,
} from "@collab-mcp/client-core";
import type { Command } from "../command.ts";
import { toCliError } from "../device.ts";
import { UsageError } from "../errors.ts";
import { sanitizeForTerminal } from "../prompt/terminal.ts";
import { abortable, withCliSession } from "../session.ts";

export const loginCommand: Command = {
	name: "login",
	summary: "Sign in or sign up (opens the browser)",
	description: [
		"Reads the server's discovery document, opens its login page in the",
		"browser and waits for the login to finish. Then registers this device",
		"with the account (first login) and syncs the contacts.",
		"The first login uses --server, else COLLAB_SERVER_URL, else the default",
		"server of this build; later logins reuse the configured one.",
	].join("\n"),
	flags: [
		{
			name: "server",
			type: "string",
			valueName: "url",
			description: "Server URL (https; http only for localhost)",
		},
		{
			name: "no-browser",
			type: "boolean",
			description: "Only print the login URL, do not open a browser",
		},
		{
			name: "timeout",
			type: "int",
			min: 10,
			max: 3600,
			valueName: "seconds",
			description: "How long to wait for the browser (default 300)",
		},
	],
	async run(ctx, input) {
		const flag = input.flags.server as string | undefined;
		const timeout = input.flags.timeout as number | undefined;
		return withCliSession(ctx, async (cs) => {
			const configured = readAccount(cs.store.db) !== undefined;
			const server = configured
				? flag
				: resolveServerUrl({ explicit: flag, env: ctx.env[SERVER_URL_ENV] })
						?.url;
			if (server === undefined && !configured) {
				throw new UsageError(
					`no server configured yet: use "collab login --server <url>" or set ${SERVER_URL_ENV}`,
				);
			}
			const handle = await cs.session.login({
				...(server !== undefined ? { serverUrl: server } : {}),
				...(timeout !== undefined ? { timeoutMs: timeout * 1000 } : {}),
			});
			const onAbort = () => handle.cancel();
			ctx.signal.addEventListener("abort", onAbort, { once: true });
			try {
				ctx.out.warn("Open this URL in your browser to log in:");
				ctx.out.warn(`  ${sanitizeForTerminal(handle.authorizationUrl)}`);
				if (input.flags["no-browser"] !== true) {
					void ctx.openUrl(handle.authorizationUrl).then((opened) => {
						if (!opened) {
							ctx.out.warn(
								"(Could not open a browser; open the URL above yourself.)",
							);
						}
					});
				}
				ctx.out.warn("Waiting for the login to finish...");
				let result: Awaited<typeof handle.result>;
				try {
					result = await abortable(handle.result, ctx.signal);
				} catch (error) {
					handle.cancel();
					throw toCliError(error);
				}
				const contacts = cs.session.contacts.list().length;
				const status = accountStatus(cs.store);
				const data = {
					accountId: result.accountId,
					serverUrl: result.serverUrl,
					firstLogin: result.firstLogin,
					deviceId: cs.session.device.deviceId,
					deviceRegistered: status.deviceRegistered,
					contacts,
				};
				ctx.out.result(data, () => [
					`Logged in to ${data.serverUrl} (account ${data.accountId}).`,
					`Device ${data.deviceId} ${data.deviceRegistered ? "is registered" : "is NOT registered"}; ${contacts} contact(s).`,
				]);
				return 0;
			} finally {
				ctx.signal.removeEventListener("abort", onAbort);
			}
		});
	},
};

export const logoutCommand: Command = {
	name: "logout",
	summary: "Forget the login of this device",
	description:
		"Deletes the stored tokens. The device stays registered with the account; log in again to use it.",
	async run(ctx) {
		return withCliSession(ctx, async (cs) => {
			const before = accountStatus(cs.store);
			await cs.session.logout();
			const data = {
				serverUrl: before.serverUrl,
				wasLoggedIn: before.loggedIn,
			};
			ctx.out.result(data, () =>
				before.loggedIn
					? `Logged out from ${before.serverUrl}.`
					: "Not logged in.",
			);
			return 0;
		});
	},
};
