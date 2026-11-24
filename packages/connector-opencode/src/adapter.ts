// The `opencode` hook adapter: the collab OpenCode plugin runs
// `collab-opencode hook <event> --adapter opencode` with
// `{"session_id", "cwd", "stop_hook_active"?}` on stdin and reads one JSON
// line `{"event", "context"?, "continueReason"?}` (the neutral format).

import {
	type HookAdapter,
	type HookEventName,
	neutralAdapter,
} from "@collab-mcp/cli";
import { cleanEnvValue } from "@collab-mcp/connector-core";

export const OPENCODE_ADAPTER_NAME = "opencode";
/** Text added to a model request; kept small. */
export const OPENCODE_MAX_CONTEXT_CHARS = 8_000;

export const opencodeAdapter: HookAdapter = {
	name: OPENCODE_ADAPTER_NAME,
	limits: { maxContextChars: OPENCODE_MAX_CONTEXT_CHARS },
	normalize(event: HookEventName, payload) {
		const sid = cleanEnvValue(
			typeof payload.session_id === "string" ? payload.session_id : undefined,
			256,
		);
		const cwd = cleanEnvValue(
			typeof payload.cwd === "string" ? payload.cwd : undefined,
		);
		return {
			...(sid ? { harnessSessionId: sid } : {}),
			...(cwd ? { workspace: cwd } : {}),
			alreadyContinued: event === "stop" && payload.stop_hook_active === true,
		};
	},
	format: (event, result, input) => neutralAdapter.format(event, result, input),
};
