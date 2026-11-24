// The harness a connector runs in, as the shared connector code sees it.
// Each connector package supplies one HarnessProfile; nothing in this
// package names a specific harness.
//
// Everything read from the environment is a hint about the harness, never
// a security decision.

export type Env = Readonly<Record<string, string | undefined>>;

/** collab's own variables, the same in every harness. */
export const COLLAB_ENV = {
	/** "0" forces headless, "1" forces interactive (not when the harness says headless). */
	interactive: "COLLAB_INTERACTIVE",
	/** "1": this headless instance takes auto-allowed tasks (unattended worker). */
	unattended: "COLLAB_UNATTENDED_TASKS",
	/** "0": no desktop notifications from this process. */
	desktopNotify: "COLLAB_DESKTOP_NOTIFY",
	/** Login server for `account login` (overrides the build's default server). */
	serverUrl: "COLLAB_SERVER_URL",
} as const;

/** What the connector knows about its process's harness session. */
export interface HarnessEnv {
	/** Harness session id (opaque), when the environment carries one. */
	sessionId: string | undefined;
	/** Absolute project folder of the session, when known. */
	projectDir: string | undefined;
	/** Plugin data directory (only for plugin-launched processes). */
	pluginData: string | undefined;
	/**
	 * true / false when the environment says whether a user can answer
	 * dialogs, undefined when it does not say (then elicitation decides).
	 */
	interactive: boolean | undefined;
	acceptsUnattendedTasks: boolean;
	desktopNotifications: boolean;
	defaultServerUrl: string | undefined;
}

/** One printable line of at most `max` characters, else undefined. */
export function cleanEnvValue(
	value: string | undefined,
	max = 4096,
): string | undefined {
	if (typeof value !== "string") return undefined;
	const v = value.trim();
	if (v.length === 0 || v.length > max) return undefined;
	// Opaque values must be one printable line.
	if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(v)) return undefined;
	return v;
}

export interface HarnessFacts {
	sessionId?: string | undefined;
	projectDir?: string | undefined;
	pluginData?: string | undefined;
	/**
	 * The harness says no user can answer dialogs (a `-p` / SDK / exec run).
	 * COLLAB_INTERACTIVE=1 never overrides it: approval items would go to a
	 * session that cannot show them.
	 */
	headless?: boolean;
}

/** Combines the harness facts with collab's own variables. Never throws. */
export function readCollabEnv(env: Env, facts: HarnessFacts = {}): HarnessEnv {
	const override = env[COLLAB_ENV.interactive];
	let interactive: boolean | undefined;
	if (facts.headless) interactive = false;
	else if (override === "0") interactive = false;
	else if (override === "1") interactive = true;
	return {
		sessionId: cleanEnvValue(facts.sessionId, 256),
		projectDir: cleanEnvValue(facts.projectDir),
		pluginData: cleanEnvValue(facts.pluginData),
		interactive,
		acceptsUnattendedTasks: env[COLLAB_ENV.unattended] === "1",
		desktopNotifications: env[COLLAB_ENV.desktopNotify] !== "0",
		defaultServerUrl: cleanEnvValue(env[COLLAB_ENV.serverUrl], 2048),
	};
}

/** Texts that name the harness or its features. */
export interface HarnessTexts {
	/** The harness's name in user-facing text, e.g. "Example Harness". */
	name: string;
	/** Why dialogs are off when the harness said headless (account status). */
	headlessReason: string;
	/**
	 * Appended to the fast-accept notice: what could answer dialogs
	 * automatically in this harness and what the user should do about it.
	 */
	fastAcceptAdvice: string;
	/** What `account status` tells the user to check after fast accepts. */
	fastAcceptCheck?: string;
	/**
	 * For harnesses whose sessions never show dialogs by design: where items
	 * that need the user's decision go instead (e.g. "a session of another
	 * harness"). Tool texts then say that instead of offering a dialog.
	 */
	decisionsElsewhere?: string;
}

/** Tool-call `_meta` as the client sent it (untrusted shape). */
export type CallMeta = Readonly<Record<string, unknown>> | undefined;

/** The harness session a tool call belongs to. */
export interface CallSession {
	/** Opaque session id (validated by the profile). */
	sessionId: string;
	/**
	 * True for the session's main conversation; false for a helper (e.g. a
	 * subagent thread) whose process must not take items or show dialogs.
	 */
	primary: boolean;
}

/** The session `account status` describes (for harness status lines). */
export interface StatusSession {
	/** The harness's hook state folder. */
	stateDir: string;
	/** The harness session id the instance holds now, if any. */
	sessionId: string | undefined;
	now: number;
	/** When this process's instance registered (ms), if it did. */
	registeredAt?: number | undefined;
}

export interface HarnessProfile {
	/**
	 * Harness id stored with the instance and used as the folder of the hook
	 * state (`<data dir>/<id>/hook-state`). Lowercase letters, digits, `-`.
	 */
	id: string;
	texts: HarnessTexts;
	/** Parses the process environment. Never throws. */
	readEnv(env: Env): HarnessEnv;
	/**
	 * The harness process to register with the instance (hooks of that
	 * process find the instance by pid ancestry). Undefined when the MCP
	 * server's parent is shared by several sessions.
	 */
	harnessPid?(): number | undefined;
	/** Extra lines for `account status` (e.g. a status line launcher). */
	accountStatusLines?(
		env: HarnessEnv,
		platform: string,
		session?: StatusSession,
	): string[];
	/**
	 * For harnesses that pass the session in each tool call's `_meta` (not
	 * in the environment): the call's session, or undefined when absent.
	 */
	callSession?(meta: CallMeta): CallSession | undefined;
	/**
	 * False for calls whose `_meta` carries no session facts (e.g. a harness
	 * calling a tool for its hooks): callSession and dialogSafety are then
	 * skipped and the state from earlier calls stays. Default: every call.
	 */
	callCarriesState?(meta: CallMeta): boolean;
	/**
	 * Checks before every tool call whether dialogs may be shown in this
	 * session: undefined when they may, else the reason they may not (e.g.
	 * the device data dir is readable by the agent, so a request under
	 * approval could be read before the user decides). Fails closed.
	 */
	dialogSafety?(meta: CallMeta, dataDir: string): string | undefined;
	/** A decline of the first dialog that comes back at once means headless. */
	instantDeclineIsHeadless?: boolean;
}

const PROFILE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;

/** Throws for a malformed profile id (it becomes a directory name). */
export function checkProfileId(id: string): string {
	if (!PROFILE_ID_PATTERN.test(id)) {
		throw new Error(`invalid harness profile id: ${JSON.stringify(id)}`);
	}
	return id;
}
