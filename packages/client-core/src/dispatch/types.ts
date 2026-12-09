import type { TaskHints } from "@collabmcp/protocol";
import type { PolicyDecision } from "../policy/types.ts";

/** How a device hands incoming items to its running instances. */
export const DISPATCH_MODES = ["direct", "routed"] as const;
export type DispatchMode = (typeof DISPATCH_MODES)[number];

export const ITEM_KINDS = ["message", "task"] as const;
export type ItemKind = (typeof ITEM_KINDS)[number];

/**
 * Lifecycle of a dispatch record:
 * - `unassigned`: no eligible instance (yet).
 * - `assigned`: delivered to an instance, not yet acted on (may move after the
 *   ignore timeout).
 * - `acknowledged`: the instance engaged with it (read it, replied, took it);
 *   no longer moved for inactivity, still moved when the instance ends.
 * - `claimed`: the task engine claimed it for the instance; never moved.
 * - `done`: finished; never moved, no longer pending.
 */
export const ITEM_STATES = [
	"unassigned",
	"assigned",
	"acknowledged",
	"claimed",
	"done",
] as const;
export type ItemState = (typeof ITEM_STATES)[number];

export interface Workspace {
	/** Absolute folder paths (normalized on registration). */
	folders: string[];
	/** Git remote URLs as configured (compared normalized). */
	gitRemotes: string[];
}

/** What a connector reports when it registers an instance. */
export interface InstanceRegistration {
	/** UUIDv7 chosen by the connector (stable for the life of the session). */
	instanceId: string;
	/**
	 * Requested friendly name. Defaults to the basename of the first workspace
	 * folder; a clash with another instance gets a `-2`, `-3`, ... suffix.
	 * Ignored when the instance is already registered (keeps a rename).
	 */
	displayName?: string;
	workspace?: Partial<Workspace>;
	/** Whether the instance can ask the user a structured question. */
	canPrompt?: boolean;
	/**
	 * Opt-in for user-configured unattended workers: an instance that cannot
	 * prompt only receives remote tasks when this is true. Default false.
	 * Messages are not affected.
	 */
	acceptsUnattendedTasks?: boolean;
	/** Harness type, e.g. "claude-code" (free-form label, never interpreted). */
	harness?: string;
	/**
	 * Opaque session key of the harness (single line, at most 256 bytes),
	 * never interpreted. Unique per device: registering it moves it away from
	 * any other instance. Lets other processes of the same session (hooks)
	 * find their instance with `findInstanceByHarnessSession`.
	 */
	harnessSessionId?: string;
	/**
	 * Process id of the harness process that started the connector (positive
	 * integer). Not unique; `findInstanceByHarnessPid` returns the newest
	 * responding instance with it. Lets hooks find the instance when the
	 * harness session id changed (e.g. Claude Code /clear).
	 */
	harnessPid?: number;
	lastUserActivityAt?: number | null;
}

/** A registered instance as stored in the registry. */
export interface InstanceProfile {
	instanceId: string;
	displayName: string;
	workspace: Workspace;
	canPrompt: boolean;
	acceptsUnattendedTasks: boolean;
	lastUserActivityAt: number | null;
	harness: string;
	harnessSessionId: string | null;
	harnessPid: number | null;
	registeredAt: number;
	lastHeartbeatAt: number;
	/**
	 * Set when the instance stopped responding (routed mode). It is not a
	 * candidate meanwhile but keeps its name, instance pins and acknowledged
	 * items; registering again with the same instance id restores it. It is
	 * removed after `GONE_GRACE_MS`.
	 */
	goneAt: number | null;
	/**
	 * Set while the user paused collab for this instance's session: it takes
	 * no new items (they go to other instances or wait). Kept across
	 * re-registration; ends with the instance (a newer instance of the same
	 * harness session takes it over).
	 */
	pausedAt: number | null;
}

/**
 * A conversation with one contact device. Thread ids are chosen by the
 * sender, so threads are always keyed by the sender device and the thread id
 * together: one contact can never join another contact's thread.
 */
export interface ThreadRef {
	/** The contact device the thread is with (sender of its incoming items). */
	senderDeviceId: string;
	threadId: string;
}

/**
 * Identifies an incoming item on this device. Item ids are chosen by
 * senders, so they are unique only per sender: a contact reusing another
 * sender's item id must not reach (or suppress) that sender's item.
 */
export interface ItemRef {
	senderDeviceId: string;
	itemId: string;
}

/**
 * The part of the policy decision the dispatcher needs. `deny` never reaches
 * the dispatcher (`receive` rejects it as `invalid_item`).
 */
export type ReceivePolicy = Pick<PolicyDecision, "effect" | "resultCheck">;

/**
 * An item handed to the dispatcher when it arrives on this device. Whether it
 * needs a dialog with the user is derived from the policy decision passed to
 * `receive` (see `deriveNeedsDialog`).
 */
export interface IncomingItem {
	itemId: string;
	threadId: string;
	kind: ItemKind;
	senderDeviceId: string;
	hints?: TaskHints;
}

/** The local dispatch record of an item (keyed by sender device and item id, like the inbox). */
export interface DispatchItem {
	itemId: string;
	threadId: string;
	kind: ItemKind;
	senderDeviceId: string;
	/** True when handling the item needs a dialog with the user (approval, result check). */
	needsDialog: boolean;
	hints: TaskHints;
	createdAt: number;
	state: ItemState;
	assignedInstanceId: string | null;
	assignedAt: number | null;
	/** Name of the rule that decided the current assignment (or why it is unassigned). */
	assignedByRule: string | null;
	/** Human-readable explanation of the current assignment. */
	explanation: string | null;
}

export interface ReceiveResult {
	item: DispatchItem;
	/** True when (sender, item id) was already known; nothing changed. */
	duplicate: boolean;
}

export const HISTORY_ACTIONS = [
	"assigned",
	"acknowledged",
	"claimed",
	"taken",
	"handled",
] as const;
export type HistoryAction = (typeof HISTORY_ACTIONS)[number];

export interface ThreadHistoryEntry {
	senderDeviceId: string;
	threadId: string;
	itemId: string | null;
	instanceId: string;
	action: HistoryAction;
	at: number;
}

export type MoveTarget =
	| { folder: string }
	| { instanceId: string }
	| { friendlyName: string };

export interface ThreadPin {
	senderDeviceId: string;
	threadId: string;
	/** `folder` survives restarts; `instance` ends when that instance ends. */
	targetKind: "folder" | "instance";
	/** Normalized folder path or instance id. */
	target: string;
	/** What the user named (folder path or friendly name at move time). */
	targetLabel: string;
	note: string | null;
	createdAt: number;
	createdBy: string | null;
}

export const EVENT_TYPES = [
	"assigned",
	"reassigned",
	"unassigned",
	"pin_expired",
	"focus_set",
] as const;
export type DispatchEventType = (typeof EVENT_TYPES)[number];

export const EVENT_REASONS = [
	"arrival",
	"registered",
	"instance_gone",
	"ignored",
	"taken",
	"moved",
	"pinned",
	"claimed",
	"claim_released",
	"retry",
	/** The instance (or the device) was paused: its waiting items moved. */
	"paused",
	/** The instance (or the device) was resumed: waiting items placed. */
	"resumed",
] as const;
export type DispatchEventReason = (typeof EVENT_REASONS)[number];

export interface DispatchEvent {
	/** Monotonic sequence number in the shared event log. */
	seq: number;
	type: DispatchEventType;
	at: number;
	itemId: string | null;
	/** Thread key (with `threadId`) when the event concerns a thread. */
	senderDeviceId: string | null;
	threadId: string | null;
	/** New assignee (assigned, reassigned) or the instance whose pin expired. */
	instanceId: string | null;
	previousInstanceId: string | null;
	rule: string | null;
	explanation: string;
	reason: DispatchEventReason | null;
	/** Handoff note of a move. */
	note: string | null;
	/** `local` when this process wrote it, `remote` when another process did. */
	origin: "local" | "remote";
}

export type DispatchListener = (event: DispatchEvent) => void;

export type DispatchErrorCode =
	| "invalid_item"
	| "invalid_profile"
	| "invalid_settings"
	| "invalid_name"
	| "invalid_target"
	| "unknown_instance"
	| "unknown_item"
	| "unknown_target"
	| "name_taken"
	| "consumer_already_registered"
	| "item_claimed"
	| "item_done"
	| "not_assigned_to_instance"
	| "instance_cannot_prompt"
	/** Focus text that is not one line of 1 to 200 bytes, or a bad setter. */
	| "invalid_focus"
	/** The user locked the focus, or the agent tried to lock or unlock it. */
	| "focus_locked"
	/** The agent changed the focus too often (MAX_AGENT_FOCUS_CHANGES per hour). */
	| "focus_rate_limited"
	/**
	 * The device's stored dispatch mode no longer matches this dispatcher's
	 * mode: the process refuses to act (restart the session).
	 */
	| "dispatch_mode_changed";

export class DispatchError extends Error {
	readonly code: DispatchErrorCode;

	constructor(code: DispatchErrorCode, detail?: string) {
		super(detail ? `${code}: ${detail}` : code);
		this.name = "DispatchError";
		this.code = code;
	}
}
