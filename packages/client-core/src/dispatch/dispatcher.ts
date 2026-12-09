import type { Store } from "../store/store.ts";
import type { PendingOptions } from "./core.ts";
import { createDirectDispatcher } from "./direct.ts";
import type { FocusChange, SessionFocus } from "./focus.ts";
import type { PauseState } from "./pause.ts";
import { createRoutedDispatcher } from "./routed.ts";
import type { Decision } from "./rules.ts";
import { resolveDispatchMode, type SettingsDefaults } from "./settings.ts";
import type {
	DispatchEvent,
	DispatchItem,
	DispatchListener,
	DispatchMode,
	IncomingItem,
	InstanceProfile,
	InstanceRegistration,
	ItemRef,
	MoveTarget,
	ReceivePolicy,
	ReceiveResult,
	ThreadHistoryEntry,
	ThreadPin,
	ThreadRef,
} from "./types.ts";
import type { HintedFileExists } from "./workspace.ts";

export interface DispatcherOptions {
	store: Pick<Store, "db">;
	/**
	 * Mode the connector wants when the device has no stored override
	 * (`routed` for multi-session harnesses, `direct` for a single consumer).
	 */
	defaultMode: DispatchMode;
	/** Clock in ms (injected for tests). Default `Date.now`. */
	now?: () => number;
	/**
	 * Existence check for hinted file paths inside a workspace folder.
	 * Default `defaultHintedFileExists` (lstat walk, no escaping symlinks).
	 */
	hintedFileExists?: HintedFileExists;
	/** Caller defaults below the stored device settings. */
	settingsDefaults?: SettingsDefaults;
	/**
	 * Called once per device when this process leaves an item unassigned (no
	 * eligible instance), e.g. to show "open a session".
	 */
	onUnassigned?: (event: DispatchEvent) => void;
	/** Errors thrown by subscribers (they never break the dispatcher). */
	onListenerError?: (error: unknown) => void;
}

/**
 * Operations every dispatcher offers. Every write (and `heartbeat`) throws
 * `dispatch_mode_changed` once the device's stored mode differs from the
 * mode this dispatcher was created with: the session must be restarted.
 */
export interface BaseDispatcher {
	readonly mode: DispatchMode;
	/** Registers (or re-registers) an instance; picks up waiting items. */
	register(registration: InstanceRegistration): InstanceProfile;
	/** Removes an instance (routed: its unclaimed items move on). No-op if unknown. */
	unregister(instanceId: string): void;
	/** Returns false when the instance is not registered (re-register then). */
	heartbeat(instanceId: string): boolean;
	/**
	 * Records an arriving item and assigns it in one transaction (deduplicated
	 * by sender device and item id: another sender's item with the same id is
	 * a different item). `policy` is the policy engine's decision for the item; whether
	 * the item needs a dialog is derived from it (`deriveNeedsDialog`). A
	 * `deny` decision is rejected (`invalid_item`): denied items never reach
	 * the dispatcher.
	 */
	receive(item: IncomingItem, policy: ReceivePolicy): ReceiveResult;
	getItem(ref: ItemRef): DispatchItem | undefined;
	/** Items currently assigned to the instance and not claimed or done. */
	pendingFor(instanceId: string, options?: PendingOptions): DispatchItem[];
	/** Items without an instance. */
	unassignedItems(): DispatchItem[];
	/**
	 * The instance engaged with the item: no more inactivity reassignment.
	 * Connectors call it when the item is shown to the model, replied to or
	 * taken.
	 */
	acknowledge(ref: ItemRef, instanceId: string): DispatchItem;
	/** Set by the task engine: a claimed item never moves. */
	markClaimed(ref: ItemRef, instanceId: string): DispatchItem;
	/** The claim ended without a final state (lease lost): the item may move again. */
	releaseClaim(ref: ItemRef): DispatchItem;
	markDone(ref: ItemRef): DispatchItem;
	/** Registered instances (routed: only those currently responding). */
	listInstances(): InstanceProfile[];
	/**
	 * The instance registered with this harness session id, whether or not it
	 * is currently responding (for hook processes of the same session).
	 */
	findInstanceByHarnessSession(
		harnessSessionId: string,
	): InstanceProfile | undefined;
	/**
	 * The newest instance registered with this harness process id
	 * (responding instances first), for hooks whose harness session id
	 * changed since the instance registered.
	 */
	findInstanceByHarnessPid(harnessPid: number): InstanceProfile | undefined;
	/**
	 * Moves a harness session id to an instance (taken from any other), for
	 * hook processes whose harness changed its session id (after `/clear`,
	 * `--continue` or `--resume`) and that found their instance another way
	 * (harness pid, workspace). Returns the updated instance, or undefined
	 * when it is unknown.
	 */
	rebindHarnessSession(
		instanceId: string,
		harnessSessionId: string,
	): InstanceProfile | undefined;
	/**
	 * Pauses (true) or resumes (false) collab for one instance's session.
	 * Paused, it takes no new items: its items nobody engaged with yet move to
	 * other live, unpaused instances or wait unassigned (threads pinned to it
	 * wait). Resumed, waiting items are placed again. Idempotent; throws
	 * `unknown_instance`.
	 */
	setInstancePaused(instanceId: string, paused: boolean): InstanceProfile;
	/**
	 * Pauses (true) or resumes (false) collab on the whole device (kept across
	 * restarts): no instance takes new items; they are still received and
	 * wait unassigned. Returns when the pause started (null: not paused).
	 */
	setDevicePaused(paused: boolean): number | null;
	/** When the device was paused, or null. */
	devicePausedAt(): number | null;
	/** The pauses that apply to an instance (unknown instance: session null). */
	pauseOf(instanceId: string): PauseState;
	/**
	 * Sets or clears an instance's focus (spec/topics.md). The agent cannot
	 * change a locked focus (`focus_locked`) and is rate limited
	 * (`focus_rate_limited`); asking the user first when the session was
	 * exposed to contact content is the connector's job. Throws
	 * `unknown_instance`, `invalid_focus`.
	 */
	setInstanceFocus(instanceId: string, change: FocusChange): SessionFocus;
	/** An instance's focus and exposure (empty for an unknown instance). */
	focusOf(instanceId: string): SessionFocus;
	/** False when the focus is locked or the agent's rate limit is used up. */
	agentMayChangeFocus(instanceId: string): boolean;
	/**
	 * Records that the session was shown content from a contact (acknowledge
	 * does it for its item; connectors call it for inbox text they show).
	 */
	markExposed(instanceId: string): void;
	/**
	 * Subscribers get every event exactly once per process, in log order, also
	 * when a subscriber writes to the dispatcher while being called.
	 */
	subscribe(listener: DispatchListener): () => void;
	/** Delivers events other processes wrote since the last call. */
	poll(): DispatchEvent[];
	/**
	 * Periodic housekeeping (stale instances, timeouts, retries, pruning),
	 * then delivery. Call it about every `heartbeatIntervalMs`.
	 */
	tick(): DispatchEvent[];
}

export interface DirectDispatcher extends BaseDispatcher {
	readonly mode: "direct";
}

export interface MoveOptions {
	/** Handoff note for the target instance. */
	note?: string;
	/** Instance that asked for the move. */
	byInstanceId?: string;
}

export interface MoveResult {
	pins: ThreadPin[];
	/** Items that changed instance (or became unassigned) because of the move. */
	movedItemIds: string[];
}

export interface RoutedDispatcher extends BaseDispatcher {
	readonly mode: "routed";
	/** The user did something in this instance (also counts as a heartbeat). */
	reportActivity(instanceId: string): boolean;
	/** "Take it here": assigns the item to the instance on request. */
	takeItem(instanceId: string, ref: ItemRef): DispatchItem;
	/** Pins threads to a target and moves their unclaimed items now. */
	moveThreads(
		threads: readonly ThreadRef[],
		target: MoveTarget,
		options?: MoveOptions,
	): MoveResult;
	/** Removes pins; returns how many existed. Items stay where they are. */
	unpinThreads(threads: readonly ThreadRef[]): number;
	listPins(): ThreadPin[];
	getPin(thread: ThreadRef): ThreadPin | undefined;
	/** Renames an instance (friendly name, unique case-insensitively). */
	renameInstance(instanceId: string, name: string): InstanceProfile;
	/** Newest first. */
	threadHistory(thread: ThreadRef): ThreadHistoryEntry[];
	/** Records that an instance handled a thread outside an assignment (e.g. sent a reply). */
	recordThreadActivity(
		thread: ThreadRef,
		instanceId: string,
		itemId?: string,
	): void;
	/**
	 * Runs the rules for a known item without changing anything (claimed and
	 * done items report their stored assignment; instances that ignored the
	 * item are excluded, as the inactivity move does).
	 */
	explain(ref: ItemRef): Decision;
}

export type Dispatcher = DirectDispatcher | RoutedDispatcher;

/**
 * Creates the dispatcher for this device. The mode is the stored device
 * setting when present, else `defaultMode`; it is fixed for the life of the
 * returned object (a mode change applies to processes started afterwards,
 * and older processes refuse to act with `dispatch_mode_changed`).
 */
export function createDispatcher(options: DispatcherOptions): Dispatcher {
	const mode = resolveDispatchMode(options.store.db, options.defaultMode);
	return mode === "direct"
		? createDirectDispatcher(options)
		: createRoutedDispatcher(options);
}
