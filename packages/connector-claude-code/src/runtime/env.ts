// What the connector reads from the Claude Code environment. Everything here
// is a hint about the harness, never a security decision.
//
// Facts (Claude Code 2.1.x, checked with a probe MCP server):
// - stdio MCP servers and hooks get CLAUDE_CODE_SESSION_ID and
//   CLAUDE_PROJECT_DIR; plugin processes also get CLAUDE_PLUGIN_DATA.
// - CLAUDE_CODE_ENTRYPOINT is "cli" in an interactive session and "sdk-cli"
//   in a `claude -p` run (SDK runs use other "sdk-*" values). Claude Code
//   declares the elicitation capability (form and url) in both cases, but in
//   `-p` / SDK runs every elicitation is cancelled at once. The entrypoint is
//   not a documented contract, so the elicitation bridge also treats an
//   instant cancel of the first dialog as "headless" (see the core's
//   elicitation bridge).
// - COLLAB_INTERACTIVE=0 forces headless, =1 turns the instant-cancel
//   detection off (user-configured workers); neither overrides an `sdk*`
//   entrypoint, which is always headless.

import {
	COLLAB_ENV,
	cleanEnvValue,
	type Env,
	type HarnessEnv,
	readCollabEnv,
} from "@collab-mcp/connector-core";

export type { Env } from "@collab-mcp/connector-core";

export const HARNESS_NAME = "claude-code";

export const ENV = {
	sessionId: "CLAUDE_CODE_SESSION_ID",
	projectDir: "CLAUDE_PROJECT_DIR",
	pluginData: "CLAUDE_PLUGIN_DATA",
	entrypoint: "CLAUDE_CODE_ENTRYPOINT",
	...COLLAB_ENV,
} as const;

export type ClaudeCodeEnv = HarnessEnv;

/** Parses the Claude Code environment of this process. Never throws. */
export function readClaudeCodeEnv(env: Env): ClaudeCodeEnv {
	const entrypoint = cleanEnvValue(env[ENV.entrypoint], 64);
	return readCollabEnv(env, {
		sessionId: env[ENV.sessionId],
		projectDir: env[ENV.projectDir],
		pluginData: env[ENV.pluginData],
		// A `-p` / SDK entrypoint can never show dialogs: COLLAB_INTERACTIVE=1
		// does not override it (approval items would go to a session that
		// cannot show them).
		headless: entrypoint?.startsWith("sdk") === true,
	});
}
