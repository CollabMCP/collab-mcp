import {
	AuthError,
	normalizeServerUrl,
	readDispatchSettings,
	resolveServerUrl,
	type SessionFocus,
} from "@collabmcp/client-core";
import { newId } from "@collabmcp/protocol";
import { z } from "zod";
import { addNotice, defineTool, type ToolContext } from "../context.ts";
import { renderMessage } from "../elicitation.ts";
import { ToolError } from "../errors.ts";
import { isoTime, quote, redactLocalPaths } from "../format.ts";
import { droppedText } from "../pending.ts";
import { currentPause, pauseStatusLine } from "./pause.ts";

/** The session's focus for `account status` (spec/topics.md). */
export function focusStatusLine(f: SessionFocus): string {
	if (f.text === null) {
		return `Focus: none${f.locked ? " (locked by the user)" : ' (set it with threads action "focus")'}`;
	}
	const how = f.locked
		? "locked by the user"
		: f.exposedAt !== null
			? "changes need the user's confirmation"
			: `set by the ${f.setBy ?? "agent"}`;
	return `Focus: ${quote(f.text)} (${how})`;
}

/** How long `account login` waits for the browser inside the tool call. */
export const LOGIN_WAIT_MS = 5 * 60_000;
/** How long `account login` then waits for the connection to the server. */
export const LOGIN_CONNECT_WAIT_MS = 10_000;

const input = z.strictObject({
	action: z.enum(["status", "login", "logout"]),
	server: z
		.string()
		.min(1)
		.max(2048)
		.optional()
		.describe(
			"Server URL the user gave (first login only; the user confirms it in a dialog)",
		),
});

/**
 * Where this device's wrapping key is, from the device record (set when the
 * device was created), and separately whether a keychain is usable now.
 */
async function keyLines(ctx: ToolContext): Promise<string[]> {
	const { rt } = ctx;
	const device = rt.session.device;
	const where =
		device.keyStorage === "keychain"
			? "OS keychain"
			: "owner-only file in the device data directory (not the OS keychain)";
	const lines = [`Device key: ${where}`];
	if (device.keyStorage === "file" && device.keyStorageWarning) {
		lines.push(
			`Device key warning: ${redactLocalPaths(device.keyStorageWarning)}`,
		);
	}
	let now = "unknown";
	try {
		const k = await rt.keystore.status();
		now =
			k.kind === "keychain"
				? "available"
				: `not available (${redactLocalPaths(k.reason ?? "no keychain")})`;
	} catch {
		// shown as unknown
	}
	lines.push(`Keychain now: ${now}`);
	return lines;
}

/**
 * The harness session id the instance holds now: hooks may have moved a
 * newer one to it (after the harness changed it) since it registered.
 */
function currentSessionId(rt: ToolContext["rt"]): string | undefined {
	try {
		const own = rt.dispatcher
			.listInstances()
			.find((i) => i.instanceId === rt.instanceId);
		return own?.harnessSessionId ?? rt.harnessSessionId;
	} catch {
		return rt.harnessSessionId;
	}
}

async function status(ctx: ToolContext): Promise<string> {
	const { rt, bridge } = ctx;
	const a = rt.session.account();
	const p = rt.profile;
	// No local paths of the device store: the model does not need them, and
	// knowing them only makes the store easier to target (the user sees them
	// with `collab status` in a terminal).
	const lines = [
		`Server: ${a.serverUrl ?? "not configured"}`,
		`Logged in: ${a.loggedIn ? "yes" : a.loginRequired ? "no (login expired)" : "no"}`,
		`Device: ${rt.session.device.deviceId} (registered: ${a.deviceRegistered ? "yes" : "no"})`,
		`Connection: ${rt.session.state}`,
		`Session: ${rt.retired !== undefined ? `not taking items: ${rt.retired} (instance ${rt.instanceId})` : rt.superseded ? `superseded by a newer process of this ${rt.harness.texts.name} session (instance ${rt.instanceId}); restart the session if this one should take items` : p ? `${quote(p.displayName)} (instance ${p.instanceId})` : `not registered (instance ${rt.instanceId})`}`,
		pauseStatusLine(currentPause(rt)),
		`Dialogs: ${bridge.dialogStatus()}`,
		`Dispatch mode: ${rt.dispatcher.mode}${readDispatchSettings(rt.store.db).mode ? " (device setting)" : ""}`,
		`Control-plane vouches: ${rt.session.contacts.trustsControlPlaneVouches() ? "trusted" : "not trusted"}${rt.session.contacts.trustVouchesPinned() ? " (fixed by the deployment)" : " (device setting; only the user changes it, in a terminal)"}`,
		`Workspace: ${p?.workspace.folders.join(", ") || "-"}`,
		focusStatusLine(rt.dispatcher.focusOf(rt.instanceId)),
		...(await keyLines(ctx)),
		...(rt.harness.accountStatusLines?.(rt.env, process.platform, {
			stateDir: rt.stateDir,
			sessionId: currentSessionId(rt),
			now: Date.now(),
			registeredAt: p?.registeredAt,
		}) ?? []),
	];
	const dropped = droppedText(rt.dropped());
	if (dropped) {
		lines.push(`Dropped unopened since this session started: ${dropped}`);
	}
	if (a.accessTokenExpiresAt) {
		lines.push(`Access token valid until: ${isoTime(a.accessTokenExpiresAt)}`);
	}
	const warnings = [...rt.store.warnings, ...rt.warnings().slice(-3)].map(
		redactLocalPaths,
	);
	if (warnings.length > 0) lines.push(`Warnings: ${warnings.join("; ")}`);
	return lines.join("\n");
}

function hostOf(url: string): string {
	try {
		return new URL(url).host;
	} catch {
		return url;
	}
}

/** Asks the user to confirm a server before it is saved for this device. */
async function confirmServer(
	ctx: ToolContext,
	url: string,
	source: string,
): Promise<boolean> {
	return ctx.bridge.confirm({
		message: [
			`collab: sign in at ${hostOf(url)}?`,
			`Server: ${url} (${source})`,
			"Account, contacts and messages use this server. It cannot be changed after the first login.",
		].join("\n"),
		yes: "Use this server and sign in",
		no: "Cancel",
	});
}

/** The user types the server URL (the agent does not choose it). */
async function askServer(ctx: ToolContext): Promise<string | undefined> {
	const content = await ctx.bridge.form({
		kind: "server_entry",
		security: false,
		request: {
			mode: "form",
			message: renderMessage([
				"collab: which collab server should this device use?",
				"Type the server URL from your team or provider (https://...). It cannot be changed later.",
			]),
			requestedSchema: {
				type: "object",
				properties: {
					url: {
						type: "string",
						title: "Server URL",
						minLength: 1,
						maxLength: 2048,
					},
				},
				required: ["url"],
			},
		},
	});
	const url = content?.url;
	return typeof url === "string" && url.trim() ? url.trim() : undefined;
}

/**
 * The server to log in to: the configured one, or a new one the user
 * confirmed (or typed). Undefined when the user did not confirm.
 */
async function chooseServer(
	ctx: ToolContext,
	server: string | undefined,
): Promise<string | undefined> {
	const { rt, bridge } = ctx;
	const account = rt.session.account();
	const configured = account.serverUrl ?? undefined;
	const proposed =
		server !== undefined ? normalizeServerUrl(server) : undefined;
	if (configured && (proposed === undefined || proposed === configured)) {
		return configured;
	}
	if (configured && account.deviceRegistered) {
		throw new ToolError(
			"server_change_refused",
			`This device is registered with ${configured}; it cannot move to another server.`,
		);
	}
	if (proposed !== undefined) {
		if (!bridge.canPrompt()) {
			throw new ToolError(
				"needs_interactive",
				"A new server is confirmed by the user in a dialog; this session cannot show dialogs. Set COLLAB_SERVER_URL or log in from an interactive session.",
			);
		}
		return (await confirmServer(ctx, proposed, "proposed by the agent"))
			? proposed
			: undefined;
	}
	// COLLAB_SERVER_URL, else the server compiled into this build.
	const preset = resolveServerUrl({ env: rt.env.defaultServerUrl });
	if (preset !== undefined) {
		// Configuration is trusted; with dialogs the user still confirms it.
		if (!bridge.canPrompt()) return preset.url;
		const source =
			preset.source === "env"
				? "from COLLAB_SERVER_URL"
				: "the default server of this build";
		return (await confirmServer(ctx, preset.url, source))
			? preset.url
			: undefined;
	}
	if (!bridge.canPrompt()) {
		throw new ToolError(
			"needs_interactive",
			"No server is configured. Set COLLAB_SERVER_URL or log in from an interactive session (the user types the server URL in a dialog).",
		);
	}
	const typed = await askServer(ctx);
	return typed === undefined ? undefined : normalizeServerUrl(typed);
}

/**
 * Waits (bounded) until the session is connected after a login, so the
 * result does not report a transient "connecting". One sentence.
 */
async function waitConnected(ctx: ToolContext): Promise<string> {
	const { rt } = ctx;
	if (rt.session.state !== "connected") {
		try {
			await rt.connectIfLoggedIn();
			await Promise.race([
				rt.session.waitConnected(LOGIN_CONNECT_WAIT_MS),
				new Promise<void>((resolve) => {
					if (ctx.signal.aborted) resolve();
					else
						ctx.signal.addEventListener("abort", () => resolve(), {
							once: true,
						});
				}),
			]);
		} catch {
			// reported below
		}
	}
	return rt.session.state === "connected"
		? "Connected to the server."
		: 'Connecting to the server in the background; this is normal and needs nothing from the user (account action "status" shows the connection).';
}

async function login(
	ctx: ToolContext,
	server: string | undefined,
): Promise<string> {
	const { rt, bridge, state } = ctx;
	const before = rt.session.account();
	if (before.loggedIn && server === undefined) {
		await rt.connectIfLoggedIn();
		return `Already logged in on ${before.serverUrl}. ${await waitConnected(ctx)}`;
	}
	const serverUrl = await chooseServer(ctx, server);
	if (serverUrl === undefined) {
		return "The user did not confirm a server; nothing was saved and no login was started.";
	}
	state.login?.cancel();
	const handle = await rt.session.login({
		serverUrl,
		timeoutMs: LOGIN_WAIT_MS,
	});
	state.login = { cancel: handle.cancel, startedAt: Date.now() };
	const finished = handle.result.then(
		async (r) => {
			await rt.connectIfLoggedIn();
			return r;
		},
		(error: unknown) => {
			throw error;
		},
	);
	finished.catch(() => {});

	const elicitationId = newId();
	const opened = await bridge.openUrl({
		message: `Sign in to collab at ${hostOf(serverUrl)} in your browser. The page belongs to your collab server ${hostOf(serverUrl)}.`,
		url: handle.authorizationUrl,
		elicitationId,
	});
	if (opened === "unsupported") {
		// Headless or no URL dialogs: hand the URL over and finish in the background.
		finished.then(
			(r) => {
				addNotice(
					ctx.state,
					`Login finished: account ${r.accountId} on ${r.serverUrl}.`,
				);
			},
			(e: unknown) => {
				if (!(e instanceof AuthError && e.code === "login_cancelled")) {
					addNotice(
						ctx.state,
						`Login failed: ${e instanceof AuthError ? e.message : "error"}.`,
					);
				}
			},
		);
		return [
			"This session cannot open the login page itself. Ask the user to open this URL in a browser on this machine:",
			handle.authorizationUrl,
			`The login completes in the background (waits up to ${LOGIN_WAIT_MS / 60_000} minutes); check with account action "status".`,
		].join("\n");
	}
	if (opened !== "accept") {
		handle.cancel();
		state.login = undefined;
		return "The user did not open the login page. Login cancelled.";
	}
	try {
		const r = await finished;
		await bridge.completeUrl(elicitationId);
		const connected = await waitConnected(ctx);
		return `Logged in: account ${r.accountId} on ${r.serverUrl}${r.firstLogin ? " (first login, device registered)" : ""}. ${connected}`;
	} catch (error) {
		if (error instanceof AuthError && error.code === "login_timeout") {
			throw new ToolError(
				"login_timeout",
				"The login was not completed in the browser in time. Try again.",
			);
		}
		throw error;
	} finally {
		state.login = undefined;
	}
}

export const accountTool = defineTool({
	name: "account",
	description:
		"collab account: status (server, login, connection, this session), login (opens the browser sign-in), logout. Required: action.",
	input,
	async run(args, ctx) {
		switch (args.action) {
			case "status":
				return status(ctx);
			case "login":
				return login(ctx, args.server);
			case "logout": {
				if (!ctx.bridge.canPrompt()) {
					throw new ToolError(
						"needs_interactive",
						"Logging out is confirmed by the user in a dialog; this session cannot show dialogs.",
					);
				}
				const yes = await ctx.bridge.confirm({
					message: [
						"collab: log out this device?",
						`All ${ctx.rt.harness.texts.name} sessions on this device lose the connection. Contacts and history stay.`,
					].join("\n"),
					yes: "Log out",
					no: "Stay logged in",
				});
				if (!yes) return "The user stayed logged in; nothing changed.";
				await ctx.rt.session.logout();
				return "Logged out on this device (all its sessions). Contacts and history stay on the device.";
			}
		}
	},
});
