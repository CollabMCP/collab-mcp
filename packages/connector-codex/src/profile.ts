// The Codex CLI harness profile for the shared connector code.
//
// Codex facts (0.170): one stdio MCP server process
// per loaded thread, started with a cleared environment (no session id, no
// project dir) in the session's working directory, as a child of the Codex
// app-server (often a shared daemon, so its pid says nothing about the
// session). The session arrives with every tool call in `_meta`.

import {
	type Env,
	type HarnessProfile,
	readCollabEnv,
} from "@collab-mcp/connector-core";
import { callSessionOf, dataDirProtection, isModelCall } from "./meta.ts";

export const HARNESS_ID = "codex";

export const codexProfile: HarnessProfile = {
	id: HARNESS_ID,
	texts: {
		name: "Codex",
		headlessReason:
			"codex exec, approval_policy never or mcp_elicitations off, or COLLAB_INTERACTIVE=0",
		fastAcceptAdvice:
			"If a program or another Codex client answers collab dialogs automatically, the user should stop it.",
		fastAcceptCheck:
			"check for a program or another Codex client that answers collab dialogs",
	},
	readEnv: (env: Env) => readCollabEnv(env, {}),
	callSession: callSessionOf,
	// Hook calls carry no session or sandbox facts: they change nothing.
	callCarriesState: isModelCall,
	dialogSafety: dataDirProtection,
	// `approval_policy = "never"` (or granular mcp_elicitations = false)
	// declines every dialog at once, also in the interactive TUI.
	instantDeclineIsHeadless: true,
};
