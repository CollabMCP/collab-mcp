// The OpenCode harness profiles for the shared connector code.
//
// OpenCode facts (2.3): one stdio MCP server process
// per project directory and OpenCode server, shared by all sessions there
// (each call names its session in `_meta["ai.opencode/sessionID"]`); the
// server and the collab plugin run in the OpenCode server process, the MCP
// server is its child.
//
// Dialogs are on by default (the user's decision). OpenCode runs the agent's
// shell commands without a sandbox and its server password is readable by
// same-user processes, so the agent can technically answer a dialog: there
// approvals protect against accidents and naive prompt injection, not against
// a deliberately misbehaving agent (DIALOGS_WARNING, printed by the
// installer). COLLAB_OPENCODE_DIALOGS=0 (`install --no-dialogs`) is policy
// only: no dialogs, items that need the user's decision wait for a Claude
// Code or Codex session.

import {
	type Env,
	type HarnessProfile,
	type ResolveOptions,
	readCollabEnv,
} from "@collab-mcp/connector-core";

export const HARNESS_ID = "opencode";
export const DIALOGS_ENV = "COLLAB_OPENCODE_DIALOGS";

/** The honest limit of approvals in OpenCode (installer, docs). */
export const DIALOGS_WARNING =
	"In OpenCode the agent runs an unsandboxed shell with your rights. It can technically answer collab's approval dialogs itself (OpenCode's server password is readable from /proc by your processes) and read pending requests in the collab data folder. Approvals in OpenCode are a convenience: they protect against accidents and naive prompt injection, not against a deliberately misbehaving agent. For a hard boundary use Claude Code or Codex with a sandbox, or install with --no-dialogs.";

/**
 * How hook processes find their instance: one OpenCode server runs a collab
 * MCP server per project folder, all children of the same process, so pid
 * ancestry needs the folder to match too.
 */
export const RESOLVE: Pick<
	ResolveOptions,
	"ancestry" | "workspace" | "ancestryNeedsWorkspace"
> = { ancestryNeedsWorkspace: true };

/**
 * Dialogs when the variable is missing or "1" (the installer always writes
 * "1" or "0"); any other value means policy only, the stricter mode.
 */
export function dialogsEnabled(env: Env): boolean {
	const v = env[DIALOGS_ENV];
	return v === undefined || v === "1";
}

const base = {
	id: HARNESS_ID,
	// The OpenCode server process: the plugin's hook processes descend from
	// it and find this instance by pid ancestry (with the folder).
	harnessPid: () => process.ppid,
};

const texts = {
	name: "OpenCode",
	fastAcceptAdvice:
		"If a program or another OpenCode client answers collab dialogs automatically, the user should stop it.",
	fastAcceptCheck:
		"check for a program or another OpenCode client that answers collab dialogs",
};

/** Default: dialogs, shown by OpenCode's clients (MCP form elicitation). */
export const opencodeProfile: HarnessProfile = {
	...base,
	texts: {
		...texts,
		headlessReason: "headless OpenCode run, or COLLAB_INTERACTIVE=0",
	},
	readEnv: (env: Env) => readCollabEnv(env, {}),
};

/** `--no-dialogs`: policy only. */
export const opencodePolicyOnlyProfile: HarnessProfile = {
	...base,
	texts: {
		...texts,
		headlessReason:
			"collab was installed in OpenCode without dialogs (--no-dialogs); requests that need your decision wait for a Claude Code or Codex session, and tasks your policy allows without asking and without a result check run here",
		decisionsElsewhere: "a Claude Code or Codex session",
	},
	readEnv(env: Env) {
		// Tasks the policy accepts without asking (and without a result check)
		// run in this session like in an unattended worker.
		return {
			...readCollabEnv(env, { headless: true }),
			acceptsUnattendedTasks: true,
		};
	},
};

/** The profile for this process's environment. */
export function profileFor(env: Env): HarnessProfile {
	return dialogsEnabled(env) ? opencodeProfile : opencodePolicyOnlyProfile;
}
