// `collab-claude statusline`: one short segment for the Claude Code status
// line, e.g. "collab: 2". Claude Code pipes session JSON on stdin (with
// `session_id` and `cwd`); when the session's instance is known (found like
// the hooks find it, see hooks/instance.ts, but without rebinding) the
// number is the items waiting for this session that the agent was not shown
// yet (the same set the hooks report), otherwise the device's unread items.
// Reads the store only and never fails (prints nothing on errors).

import {
	appendHookLog,
	type Command,
	describeError,
	parseHookPayload,
	readStdinCapped,
} from "@collab-mcp/cli";
import {
	type DeviceView,
	findHookInstance,
	openDeviceView,
	pauseOf,
	type ResolveOptions,
	waitingFor,
} from "@collab-mcp/connector-core";
import { absolutePath, harnessSessionIdOf } from "./hooks/adapter.ts";
import { HARNESS_NAME } from "./runtime/env.ts";

/** Claude Code writes the JSON at once; never wait long for it. */
export const STATUSLINE_STDIN_TIMEOUT_MS = 50;
const STATUSLINE_STDIN_LIMIT = 64 * 1024;

export interface StatuslineCount {
	count: number;
	scope: "session" | "device";
	/** collab is paused for this session or on the whole device. */
	paused?: "session" | "device";
}

/** The segment text: "collab: 2", "collab: paused", "collab: paused (all)". */
export function statuslineText(r: StatuslineCount): string {
	if (r.paused === "device") return "collab: paused (all)";
	if (r.paused === "session") return "collab: paused";
	return `collab: ${r.count}`;
}

export function statuslineCount(
	view: DeviceView,
	sessionId: string | undefined,
	cwd?: string,
	options: ResolveOptions = {},
): StatuslineCount {
	const found = findHookInstance(
		view,
		{ harnessSessionId: sessionId, workspace: cwd },
		options,
	);
	if (found) {
		const p = pauseOf(view, found.instanceId);
		return {
			count: waitingFor(view, found.instanceId).length,
			scope: "session",
			...(p?.device != null
				? { paused: "device" as const }
				: p?.session != null
					? { paused: "session" as const }
					: {}),
		};
	}
	let devicePaused = false;
	try {
		devicePaused = view.dispatcher.devicePausedAt() !== null;
	} catch {
		// Unreadable right now: shown at the next refresh.
		devicePaused = false;
	}
	return {
		count: view.inbox.unreadCount(),
		scope: "device",
		...(devicePaused ? { paused: "device" as const } : {}),
	};
}

export const statuslineCommand: Command = {
	name: "statusline",
	summary: 'Print a short status line segment ("collab: 2") for Claude Code',
	description: [
		"Reads the session JSON Claude Code pipes on stdin and prints the number of",
		"items waiting for this session (or unread on the device). `collab-claude",
		"statusline-setup` adds it to settings.json, through the stable launcher the",
		'plugin keeps in its data dir: "\\"<plugin data dir>/collab-claude\\" statusline".',
	].join("\n"),
	silentFailures: true,
	onSilentFailure(ctx, error) {
		const { code, detail } = describeError(error);
		appendHookLog(
			{ event: "statusline", code, detail },
			{ env: ctx.env, platform: ctx.platform },
		);
	},
	async run(ctx) {
		let sessionId: string | undefined;
		let cwd: string | undefined;
		try {
			const text = await readStdinCapped(ctx.io.stdin, {
				timeoutMs: STATUSLINE_STDIN_TIMEOUT_MS,
				limit: STATUSLINE_STDIN_LIMIT,
			});
			const payload = parseHookPayload(text);
			sessionId = harnessSessionIdOf(payload.session_id);
			cwd = absolutePath(payload.cwd);
		} catch {
			sessionId = undefined;
		}
		const view = await openDeviceView({
			harnessId: HARNESS_NAME,
			env: ctx.env,
			platform: ctx.platform,
		});
		if (!view) {
			ctx.out.result({ count: null, scope: "none" }, () => "collab: off");
			return 0;
		}
		try {
			const result = statuslineCount(view, sessionId, cwd);
			ctx.out.result(result, () => statuslineText(result));
		} finally {
			view.close();
		}
		return 0;
	},
};
