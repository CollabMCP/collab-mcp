/** Which OS mechanism a notifier uses. */
export type NotifierBackend = "macos" | "linux" | "windows" | "wsl" | "none";

/** What arrived. Notifications only ever show this kind of metadata, never content. */
export type NotifyKind = "message" | "task" | "result" | "question" | "items";

/**
 * A notification request. There is deliberately no free-text field: the module
 * composes fixed text such as "New task from <senderName>", so decrypted content
 * can never reach a command line, a script log or the notification itself.
 */
export interface NotifyInput {
	/** Stable id of the item (e.g. message or task id); used for per-device dedup. */
	id: string;
	/**
	 * Local friendly name or remote display name of the sender. Untrusted: it is
	 * sanitized and truncated. Empty means "no sender shown".
	 */
	senderName: string;
	kind: NotifyKind;
	/** Number of items, only for kind "items". */
	count?: number;
}

export type NotifyStatus =
	/** The OS tool ran and exited successfully. */
	| "sent"
	/** Another process on this device already sent this id. */
	| "duplicate"
	/** Over the rate limit; folded into a single "N new items" notification. */
	| "coalesced"
	/** No usable notification mechanism on this machine. */
	| "unavailable"
	/** The OS tool failed to start or exited with an error. */
	| "failed"
	/** The OS tool did not finish in time and was killed. */
	| "timeout"
	/** The request itself was rejected (e.g. empty id, unknown kind). */
	| "invalid";

/** Outcome of a notify call. Notifiers never throw; they return this. */
export interface NotifyResult {
	status: NotifyStatus;
	backend: NotifierBackend;
	detail?: string;
}

export interface Notifier {
	readonly backend: NotifierBackend;
	notify(input: NotifyInput): Promise<NotifyResult>;
	available(): Promise<boolean>;
}

/** A process invocation: never run through a shell. */
export interface CommandSpec {
	file: string;
	args: string[];
	/** Extra environment variables merged over the inherited environment. */
	env?: Record<string, string>;
	cwd?: string;
	/** Written to the child's stdin, which is then closed. */
	stdin?: string;
}

export interface RunResult {
	ok: boolean;
	timedOut: boolean;
	detail?: string;
}

/** Runs a command with a timeout. Must never throw. */
export type CommandRunner = (
	spec: CommandSpec,
	timeoutMs: number,
) => Promise<RunResult>;
