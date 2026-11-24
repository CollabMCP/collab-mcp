// Activity reporting for hook processes (WP5.4): the UserPromptSubmit hook
// runs in its own short-lived process, finds the MCP server's instance by
// the harness session id and records user activity on it.

import type { Store } from "@collab-mcp/client-core";
import type { Env, HarnessProfile } from "../harness.ts";
import { openConnectorDispatcher, openConnectorStore } from "./device.ts";

export type ReportActivityResult =
	| { status: "reported"; instanceId: string }
	| { status: "no_session" | "no_instance" | "direct_mode" | "gone" };

/**
 * Records user activity for the instance registered with this harness
 * session id. Uses an open store when given (the caller closes it),
 * otherwise opens and closes one.
 */
export async function reportActivity(options: {
	env: Env;
	/** Reads the session id from `env` when `harnessSessionId` is not given. */
	profile: Pick<HarnessProfile, "readEnv">;
	harnessSessionId?: string | undefined;
	store?: Store;
	platform?: string;
	now?: () => number;
}): Promise<ReportActivityResult> {
	const harnessSessionId =
		options.harnessSessionId ?? options.profile.readEnv(options.env).sessionId;
	if (!harnessSessionId) return { status: "no_session" };
	const store =
		options.store ?? (await openConnectorStore(options.env, options.platform));
	try {
		const dispatcher = openConnectorDispatcher(
			store,
			options.now ? { now: options.now } : {},
		);
		if (dispatcher.mode !== "routed") return { status: "direct_mode" };
		const instance = dispatcher.findInstanceByHarnessSession(harnessSessionId);
		if (!instance) return { status: "no_instance" };
		return dispatcher.reportActivity(instance.instanceId)
			? { status: "reported", instanceId: instance.instanceId }
			: { status: "gone" };
	} finally {
		if (!options.store) store.close();
	}
}
