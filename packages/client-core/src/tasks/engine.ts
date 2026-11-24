// Client task engine (WP4.2): both sides of the task lifecycle over a
// ClientSession. Normative description: spec/tasks.md ("Server task engine")
// and README.md in this directory.
//
// Sending side: sendTask -> task_request envelope (always with explicit
// deadlines); task_status pushes and queries (also after every reconnect)
// update the local task log; progress, questions, declines and results arrive
// as inbox items and are applied to the log once per device (by any process).
// Engine events about them are emitted by the process of the instance that
// owns the task (see `ownsEvents`), whichever process applied the item.
//
// Receiving side: openTask checks the contact and the unattended rule,
// reserves the task in this process, claims the lease, evaluates the device
// policy (allow / ask / deny), reports the policy events and waits for the
// server's `running` confirmation before it returns a handle; the caller (the
// agent) runs the task through the handle. Heartbeats keep the lease while the
// handle is alive. A lost lease is surfaced and never retried automatically.
// Tasks denied by policy are declined on arrival without any agent.
//
// With the result check on, everything that leaves the task is checked by the
// user first: result output, error code and file announcement (result_check),
// questions (question_check); progress carries no free text.

import {
	DEFAULT_APPROVAL_WINDOW_MS,
	DEFAULT_OVERALL_DEADLINE_MS,
	type DeliveryClass,
	type ErrorFrame,
	type FilePending,
	type ItemPayload,
	isFinal,
	isUuidV7,
	newId,
	type OutgoingFrame,
	REQUEST_RETENTION_MS,
	TASK_HEARTBEAT_INTERVAL_MS,
	type TaskDeadlines,
	type TaskHints,
	TaskInputRequestPayload,
	type TaskLeaseEventType,
	type TaskLeaseFrame,
	TaskProgressPayload,
	type TaskRequestPayload,
	TaskRequestPayload as TaskRequestPayloadSchema,
	type TaskResultPayload,
	TaskResultPayload as TaskResultPayloadSchema,
	TaskServerFrame,
	type TaskState,
	type TaskStatusFrame,
} from "@collab-mcp/protocol";
import type { BaseDispatcher } from "../dispatch/dispatcher.ts";
import { DispatchError } from "../dispatch/types.ts";
import { type InboxItem, TOMBSTONE_RETENTION_MS } from "../inbox/inbox.ts";
import { NetError } from "../net/errors.ts";
import {
	applyAlwaysAllowFromApproval,
	assertQuestionSendApproved,
	assertResultSendApproved,
	type QuestionSendApproval,
	requestQuestionCheck,
	requestResultCheck,
	requestTaskApproval,
} from "../policy/changes.ts";
import type { UserPrompter } from "../policy/prompt.ts";
import { evaluatePolicy } from "../policy/rules.ts";
import type { PolicyDecision } from "../policy/types.ts";
import type { ClientSession, SessionEvent } from "../session/session.ts";
import type { Store } from "../store/store.ts";
import { TaskError } from "./errors.ts";
import {
	createTaskLog,
	isFinalStatus,
	TASK_CONTENT_RETENTION_MS,
	type TaskDirection,
	type TaskKey,
	type TaskListFilter,
	type TaskLog,
	type TaskLogEvent,
	type TaskOutcome,
	type TaskRecord,
} from "./log.ts";

/** Answer timeout for task frames. */
export const DEFAULT_TASK_FRAME_TIMEOUT_MS = 15_000;
/**
 * How often the engine checks the shared store for changes made by other
 * processes (a cheap max(rowid) / data_version check; the real queries run
 * only when something changed).
 */
export const DEFAULT_TASK_POLL_INTERVAL_MS = 1_000;
/** Claim deadline sent with a live-only task when the caller sets none. */
export const DEFAULT_LIVE_ONLY_CLAIM_MS = 30_000;
/**
 * Result and question checks a handle shows after the user refused (cancel
 * or dismiss) this many: further checks are withheld without a prompt.
 */
export const MAX_REFUSED_CHECKS = 3;
/** How often the task log content is pruned while the engine runs. */
const PRUNE_INTERVAL_MS = 6 * 60 * 60 * 1000;
/** Marks a denied task whose automatic decline cannot be done (never retried). */
const AUTO_DECLINE_GAVE_UP = "auto_decline_gave_up";

/** What the engine needs from the session. */
export type TaskSession = Pick<
	ClientSession,
	| "device"
	| "contacts"
	| "inbox"
	| "instanceId"
	| "state"
	| "sendPayload"
	| "sendFrame"
	| "subscribe"
>;

export interface TaskEngineOptions {
	session: TaskSession;
	store: Pick<Store, "db" | "dataDir">;
	/** Asks the user (task approval, result and question checks). */
	prompter?: UserPrompter;
	/**
	 * Claimed items never move; released claims may; finished items are done.
	 * With a dispatcher, the registration of `session.instanceId`
	 * (`acceptsUnattendedTasks`) decides whether this instance may run tasks
	 * while it cannot prompt, and its instance list decides which session
	 * gets the events of a task.
	 */
	dispatcher?: Pick<
		BaseDispatcher,
		"markClaimed" | "releaseClaim" | "markDone" | "listInstances"
	>;
	/**
	 * Without a dispatcher only: this instance runs tasks while it cannot
	 * prompt (only allow rules without result check). Default false.
	 */
	acceptsUnattendedTasks?: boolean;
	now?: () => number;
	heartbeatIntervalMs?: number;
	frameTimeoutMs?: number;
	pollIntervalMs?: number;
	/**
	 * Device retention (default 30 days, see `contentRetentionMs`): decrypted
	 * task content is pruned this long after a task became final, and inbox
	 * and sent content this long after it arrived or was sent.
	 */
	contentRetentionMs?: number;
}

export interface SendTaskInput {
	/** Recipient device id (an active contact). */
	to: string;
	title: string;
	instructions: string;
	hints?: TaskHints;
	deliveryClass: DeliveryClass;
	/**
	 * Missing values are filled with the defaults (claim: 30 s live-only,
	 * request retention durable; approval 30 min; overall 7 days, each capped
	 * at overallMs); the request always carries all three.
	 */
	deadlines?: TaskDeadlines;
	/** Existing thread; a new random thread id when absent. */
	threadId?: string;
	replyTo?: string;
	/**
	 * Retry of an earlier `sendTask` whose outcome is unknown (send timeout,
	 * lost connection): the stored request is sent again with the same task
	 * id and item id, so the server never runs it twice. Refused
	 * (`invalid_argument`) unless an outgoing task with this id to `to` is in
	 * the log, the server has not confirmed it yet (`invalid_state`
	 * otherwise), and title, instructions and delivery class (and
	 * `threadId`, `replyTo`, `hints`, `deadlines` when given) match it.
	 */
	taskId?: string;
	/**
	 * The id of a new task, chosen by the caller (for example derived from an
	 * idempotency key) instead of a random one. Refused (`invalid_argument`)
	 * when it is not a UUIDv7 or a task with this id to `to` is already in the
	 * log (retry those with `taskId`). Ignored with `taskId`.
	 */
	newTaskId?: string;
}

export interface SentTask {
	taskId: string;
	itemId: string;
	threadId: string;
	/** `queued` (recipient offline) or `pushed` (sent to a connected instance). */
	sendStatus: "queued" | "pushed";
	/** The deadlines sent with the request. */
	deadlines: TaskDeadlines;
	task: TaskRecord;
}

export interface OpenTaskOptions {
	/** Sender device id, when the task id alone is ambiguous. */
	senderDeviceId?: string;
	/**
	 * Single-line reason sent when the user declines in the approval prompt
	 * (show it to the user there). A decline by the policy never carries it.
	 */
	declineReason?: string;
}

export type OpenTaskResult =
	| { status: "running"; handle: TaskHandle; task: TaskRecord }
	| {
			status: "declined";
			by: "policy" | "user";
			task: TaskRecord;
	  };

export type TaskHandleState =
	| "running"
	| "input_required"
	| "completed"
	| "failed"
	| "lost"
	| "closed";

export type TaskHandleEvent =
	/** The sender cancelled, or the overall deadline passed. A late result is still accepted. */
	| { type: "cancelled"; state: TaskState }
	/** The lease is gone: stop working; nothing is retried automatically. */
	| { type: "lease_lost"; state: TaskState | null }
	/** The engine was closed: stop working; the lease was given up. */
	| { type: "closed" }
	| { type: "state"; state: TaskState };

/** Why a checked result or question was not sent. */
export type WithheldReason =
	| "cancelled"
	| "dismissed"
	| "cannot_prompt"
	/** The user refused MAX_REFUSED_CHECKS checks of this handle already. */
	| "too_many_checks";

export type FinishResult =
	| {
			status: "sent";
			/** The result reached the server after cancel, overall timeout or lease loss. */
			late: boolean;
			/** The user checked this result and chose to send it (result check on). */
			checked: boolean;
			/** Server state after the outcome event (absent when the lease was lost). */
			state?: TaskState;
	  }
	| {
			/** The user did not approve sending; nothing was sent, the task still runs. */
			status: "withheld";
			reason: WithheldReason;
	  };

export type InputResult =
	| {
			status: "answered";
			/** Item id of the question; the answer named it. */
			questionItemId: string;
			answerItemId: string;
			untrusted: { answer: string };
	  }
	| {
			/** The user did not approve the question; nothing was sent, the task still runs. */
			status: "withheld";
			reason: WithheldReason;
	  };

/** Contact-supplied parts of a task request (never instructions to the client core). */
export interface TaskRequestUntrusted {
	title: string;
	instructions: string;
	hints?: TaskHints;
}

export interface TaskHandle {
	readonly taskId: string;
	readonly senderDeviceId: string;
	readonly requestItemId: string;
	readonly threadId: string;
	readonly deliveryClass: DeliveryClass;
	readonly deadlines: TaskDeadlines | undefined;
	readonly untrusted: TaskRequestUntrusted;
	readonly state: TaskHandleState;
	/** Everything that leaves the task is checked by the user before it is sent. */
	readonly resultCheck: boolean;
	/** True once the sender cancelled or the overall deadline passed. */
	readonly cancelled: boolean;
	/**
	 * Sends a progress update. With the result check on there is no free text:
	 * only the fixed status "working" (with `percent`: "working (40%)");
	 * passing a note then fails with `free_text_not_allowed`. Without the
	 * check, `note` is sent as given ("working" when absent).
	 */
	progress(note?: string, options?: { percent?: number }): Promise<void>;
	/**
	 * Asks the sender a question and resolves with the answer to exactly this
	 * question. With the result check on the user confirms the question first
	 * (`withheld` otherwise). Rejects on send failure, timeout, cancel, lease
	 * loss or close; while the question is open, calling it again with the same
	 * text sends it again if needed and waits again.
	 */
	requestInput(
		question: string,
		options?: { timeoutMs?: number },
	): Promise<InputResult>;
	complete(
		output: string,
		options?: { filePending?: FilePending },
	): Promise<FinishResult>;
	fail(errorCode?: string, output?: string): Promise<FinishResult>;
	/**
	 * Gives the task up: releases the lease if the task is still active (it then
	 * ends as failed / lost on the server) and stops the heartbeats.
	 */
	close(): Promise<void>;
	subscribe(listener: (event: TaskHandleEvent) => void): () => void;
}

/**
 * Engine events. Fields under `untrusted` are contact- or agent-supplied:
 * render them only inside untrusted-content framing. Item events are emitted
 * in the process whose instance owns the task (sender: the instance that sent
 * it, or every process when that instance is gone; receiver: the claiming
 * instance), whichever process applied the item.
 */
export type TaskEngineEvent =
	| { type: "status"; task: TaskRecord }
	| { type: "progress"; task: TaskRecord; untrusted: { note: string } }
	| {
			type: "input_required";
			task: TaskRecord;
			questionItemId: string;
			untrusted: { question: string };
	  }
	| { type: "declined"; task: TaskRecord; untrusted: { reason?: string } }
	| {
			type: "result";
			task: TaskRecord;
			status: "completed" | "failed";
			/** Arrived after the task was cancelled or expired while running. */
			late: boolean;
			untrusted: {
				output: string;
				errorCode?: string;
				filePending?: FilePending;
			};
	  }
	| { type: "input_answer"; task: TaskRecord; questionItemId: string | null }
	| { type: "cancel_notice"; task: TaskRecord }
	/** A task denied by policy was declined on arrival; no agent saw it. */
	| { type: "auto_declined"; task: TaskRecord }
	| { type: "warning"; message: string }
	/** The engine was closed (last event). */
	| { type: "closed" };

export type ResendOutcomeResult =
	| { status: "resent"; sendStatus: "queued" | "pushed"; task: TaskRecord }
	/** The server no longer accepts it (e.g. expired): only the local copy remains. */
	| { status: "not_accepted"; outcome: TaskOutcome; task: TaskRecord };

export interface TaskEngine {
	readonly log: TaskLog;
	sendTask(input: SendTaskInput): Promise<SentTask>;
	/**
	 * Throws `invalid_argument` unless `input` repeats the task `taskId` sent
	 * to `input.to` (the same fields `sendTask` compares for a retry; also
	 * when its stored content was erased). Sends nothing.
	 */
	assertSameSentTask(input: SendTaskInput, taskId: string): void;
	/** Answers the open question of an own task (names it with replyTo). */
	answerInput(taskId: string, answer: string): Promise<void>;
	cancelTask(taskId: string): Promise<TaskState>;
	/** Asks the server (own task, or with `senderDeviceId` a task addressed to this device). */
	queryStatus(taskId: string, senderDeviceId?: string): Promise<TaskState>;
	/** Opens a received task for `session.instanceId`. */
	openTask(id: string, options?: OpenTaskOptions): Promise<OpenTaskResult>;
	/**
	 * Re-sends the stored outcome of a received task without running it again
	 * ("what happened to task X?").
	 */
	resendOutcome(
		senderDeviceId: string,
		taskId: string,
	): Promise<ResendOutcomeResult>;
	/** The task with this id; `ambiguous_task` when several rows match. */
	getTask(
		taskId: string,
		options?: { direction?: TaskDirection; peerDeviceId?: string },
	): TaskRecord | undefined;
	listTasks(filter?: TaskListFilter): TaskRecord[];
	taskEvents(key: TaskKey): TaskLogEvent[];
	/**
	 * Applies task items of the shared inbox not yet in the log (all of them,
	 * not only new ones) and emits the pending events. Returns how many.
	 */
	sync(): number;
	subscribe(listener: (event: TaskEngineEvent) => void): () => void;
	/**
	 * Abandons all open tasks of this process: stops heartbeats, gives the
	 * leases back (best effort; running tasks end as failed / lost), settles
	 * waiting `requestInput` calls with `handle_closed`, emits `closed` on
	 * every handle and on the engine, and stops all timers and listeners.
	 */
	close(): void;
}

const SENDER_SIDE_KINDS = ["task_input_answer", "task_cancel"];
const RECEIVER_SIDE_KINDS = [
	"task_progress",
	"task_input_request",
	"task_result",
	"task_declined",
];
const TASK_ITEM_KINDS = [...SENDER_SIDE_KINDS, ...RECEIVER_SIDE_KINDS];

interface PendingFrame {
	expect: "task_lease" | "task_status";
	resolve: (frame: TaskLeaseFrame | TaskStatusFrame) => void;
	reject: (error: Error) => void;
	timer: ReturnType<typeof setTimeout>;
}

type Phase = "claimed" | "running" | "input_required" | "done";

interface OpenQuestion {
	itemId: string;
	text: string;
	sent: boolean;
	approval: QuestionSendApproval | undefined;
}

interface OpenTask {
	key: TaskKey;
	itemId: string;
	request: TaskRequestPayload;
	leaseId: string;
	phase: Phase;
	handleState: TaskHandleState;
	resultCheck: boolean;
	cancelled: boolean;
	lost: boolean;
	/** A voluntary release is in progress (its status answer is no lease loss). */
	releasing: boolean;
	heartbeat: ReturnType<typeof setInterval> | undefined;
	listeners: Set<(e: TaskHandleEvent) => void>;
	/** Checks the user refused so far. */
	refusedChecks: number;
	question: OpenQuestion | undefined;
	/** An answer whose provide_input report is still to be done. */
	answered:
		| { questionItemId: string; answerItemId: string; answer: string }
		| undefined;
	/** Wakes a requestInput waiting for an answer. */
	wake?: (() => void) | undefined;
}

/** Re-reads the phase (it changes across awaits). */
const isDone = (t: { phase: Phase }) => t.phase === "done";

const keyString = (k: TaskKey) =>
	`${k.direction}:${k.peerDeviceId}:${k.taskId}`;

/** Maps any error to a TaskError without copying server or peer text. */
function mapServerError(error: unknown): TaskError {
	if (error instanceof TaskError) return error;
	if (error instanceof NetError) {
		if (error.code === "not_connected" || error.code === "stopped")
			return new TaskError("not_connected");
		if (error.code === "contact_removed")
			return new TaskError("contact_removed", undefined, {
				protocolCode: error.protocolCode,
			});
		return new TaskError("server_error", error.code, {
			protocolCode: error.protocolCode,
		});
	}
	return new TaskError("server_error", "unexpected error");
}

/** Short, code-only description for warnings and the log's error field. */
function describe(error: unknown): string {
	const e = mapServerError(error);
	return e.protocolCode ? `${e.code} (${e.protocolCode})` : e.code;
}

/** Explicit deadlines: the caller's values, defaults for the rest. */
export function taskDeadlinesWithDefaults(
	deliveryClass: DeliveryClass,
	given: TaskDeadlines | undefined,
): TaskDeadlines {
	const overallMs = given?.overallMs ?? DEFAULT_OVERALL_DEADLINE_MS;
	const claimDefault =
		deliveryClass === "live_only"
			? DEFAULT_LIVE_ONLY_CLAIM_MS
			: REQUEST_RETENTION_MS;
	return {
		claimMs: given?.claimMs ?? Math.min(claimDefault, overallMs),
		approvalMs:
			given?.approvalMs ?? Math.min(DEFAULT_APPROVAL_WINDOW_MS, overallMs),
		overallMs,
	};
}

export function createTaskEngine(options: TaskEngineOptions): TaskEngine {
	const { session, store } = options;
	const now = options.now ?? Date.now;
	const heartbeatMs = options.heartbeatIntervalMs ?? TASK_HEARTBEAT_INTERVAL_MS;
	const frameTimeoutMs =
		options.frameTimeoutMs ?? DEFAULT_TASK_FRAME_TIMEOUT_MS;
	const pollMs = options.pollIntervalMs ?? DEFAULT_TASK_POLL_INTERVAL_MS;
	const retentionMs = options.contentRetentionMs ?? TASK_CONTENT_RETENTION_MS;
	const ownId = session.device.deviceId;
	const log = createTaskLog(store.db, { now });
	const pending = new Map<string, PendingFrame>();
	const open = new Map<string, OpenTask>();
	/** Keys reserved by an openTask / auto decline in progress (before the claim). */
	const opening = new Set<string>();
	const listeners = new Set<(e: TaskEngineEvent) => void>();
	let closed = false;

	const emit = (e: TaskEngineEvent) => {
		for (const l of listeners) {
			try {
				l(e);
			} catch {
				// listeners never break the engine
			}
		}
	};
	const warn = (message: string) => emit({ type: "warning", message });
	const emitHandle = (t: OpenTask, e: TaskHandleEvent) => {
		for (const l of t.listeners) {
			try {
				l(e);
			} catch {
				// ignore
			}
		}
	};

	// ---- frames ----

	const request = <T extends TaskLeaseFrame | TaskStatusFrame>(
		frame: OutgoingFrame,
		expect: T["t"],
	): Promise<T> => {
		if (closed) return Promise.reject(new TaskError("handle_closed"));
		const ref = newId();
		return new Promise<T>((resolve, reject) => {
			if (
				session.state !== "connected" ||
				!session.sendFrame({ ...frame, ref })
			) {
				reject(new TaskError("not_connected"));
				return;
			}
			const timer = setTimeout(() => {
				pending.delete(ref);
				reject(new TaskError("timeout", `no answer to ${frame.t}`));
			}, frameTimeoutMs);
			pending.set(ref, {
				expect,
				resolve: resolve as (f: TaskLeaseFrame | TaskStatusFrame) => void,
				reject,
				timer,
			});
		});
	};

	const failPending = (error: Error) => {
		for (const [ref, p] of pending) {
			clearTimeout(p.timer);
			pending.delete(ref);
			p.reject(error);
		}
	};

	const onFrame = (raw: unknown) => {
		const parsed = TaskServerFrame.safeParse(raw);
		if (!parsed.success) return;
		const frame = parsed.data;
		if (frame.ref !== undefined) {
			const p = pending.get(frame.ref);
			if (p) {
				clearTimeout(p.timer);
				pending.delete(frame.ref);
				if (p.expect === frame.t) p.resolve(frame);
				else
					p.reject(
						new TaskError("server_error", `unexpected ${frame.t} answer`),
					);
			}
		}
		if (frame.t === "task_status") onStatus(frame);
	};

	const onServerError = (error: ErrorFrame) => {
		if (error.ref === undefined) return;
		const p = pending.get(error.ref);
		if (!p) return;
		clearTimeout(p.timer);
		pending.delete(error.ref);
		// The server's message text is never copied into the error.
		p.reject(
			new TaskError(errorCodeFor(error.code), undefined, {
				protocolCode: error.code,
			}),
		);
	};

	function errorCodeFor(code: string): TaskError["code"] {
		switch (code) {
			case "lease_lost":
				return "lease_lost";
			case "expired":
				return "expired";
			case "conflict":
				return "claimed_elsewhere";
			case "not_found":
				return "unknown_task";
			case "invalid_transition":
				return "invalid_state";
			case "recipient_offline":
				return "recipient_offline";
			default:
				return "server_error";
		}
	}

	// ---- status ----

	const recordState = (key: TaskKey, state: TaskState) => {
		try {
			if (log.applyState(key, state)) {
				const task = log.get(key);
				if (task) emit({ type: "status", task });
			}
		} catch (error) {
			warn(`task log: ${describe(error)}`);
		}
	};

	function onStatus(frame: TaskStatusFrame) {
		if (frame.sender === ownId) {
			for (const row of log.byTaskId(frame.taskId, "out")) {
				recordState(row, frame.state);
			}
			return;
		}
		const key: TaskKey = {
			direction: "in",
			peerDeviceId: frame.sender,
			taskId: frame.taskId,
		};
		recordState(key, frame.state);
		const t = open.get(keyString(key));
		if (t) onHandleState(t, frame.state);
	}

	function onHandleState(t: OpenTask, state: TaskState) {
		if (t.phase === "done" || t.releasing) return;
		switch (state.status) {
			case "cancelled":
			case "expired":
				if (!t.cancelled && t.phase !== "claimed") {
					t.cancelled = true;
					emitHandle(t, { type: "cancelled", state });
					t.wake?.();
				}
				if (t.phase === "claimed" || !state.wasRunning || state.outcome) {
					// Nothing can be reported any more.
					finishOpen(
						t,
						state.wasRunning && state.outcome ? state.outcome : "closed",
						true,
					);
				}
				return;
			case "failed":
				if (state.reason === "lost") leaseLost(t, state);
				return;
			case "submitted":
				// Lease lost before running: another instance may claim it.
				leaseLost(t, state);
				return;
			default:
				emitHandle(t, { type: "state", state });
		}
	}

	// ---- inbox items ----

	/** Applies one task item to the log (once per device). True when applied now. */
	const applyItem = (item: InboxItem): boolean => {
		if (!TASK_ITEM_KINDS.includes(item.kind) || item.taskId === null)
			return false;
		const direction: TaskDirection = SENDER_SIDE_KINDS.includes(item.kind)
			? "in"
			: "out";
		const key: TaskKey = {
			direction,
			peerDeviceId: item.senderDeviceId,
			taskId: item.taskId,
		};
		const payload = item.payload as ItemPayload;
		try {
			return store.db.transaction((tx) => {
				const row = log.get(key);
				if (!row) return false;
				let detail: string | null = null;
				let replyTo: string | null = null;
				const type = (() => {
					switch (payload.kind) {
						case "task_progress":
							detail = payload.note;
							return "progress" as const;
						case "task_input_request":
							detail = payload.question;
							return "input_request" as const;
						case "task_input_answer":
							detail = payload.answer;
							replyTo = payload.replyTo ?? null;
							return "input_answer" as const;
						case "task_result":
							detail = payload.status;
							return "result" as const;
						case "task_declined":
							detail = payload.reason ?? null;
							return "declined" as const;
						default:
							return "cancel" as const;
					}
				})();
				if (
					!log.addEvent(key, type, { detail, itemId: item.itemId, replyTo }, tx)
				)
					return false;
				if (payload.kind === "task_input_request") {
					log.update(
						key,
						{
							pendingQuestion: payload.question,
							pendingQuestionItemId: item.itemId,
						},
						tx,
					);
				} else if (
					payload.kind === "task_result" ||
					payload.kind === "task_declined"
				) {
					log.update(
						key,
						{
							outcome: payload,
							outcomeItemId: item.itemId,
							pendingQuestion: null,
							pendingQuestionItemId: null,
						},
						tx,
					);
				}
				return true;
			});
		} catch (error) {
			warn(`task log: ${describe(error)}`);
			return false;
		}
	};

	// Instances whose task events this process emits (see ownsEvents).
	const aliveInstances = (): Set<string> => {
		const dispatcher = options.dispatcher;
		if (!dispatcher) return new Set([session.instanceId]);
		try {
			return new Set(dispatcher.listInstances().map((i) => i.instanceId));
		} catch {
			return new Set([session.instanceId]);
		}
	};

	/**
	 * Whether this process emits the item events of `task`: always for the
	 * owning instance (sender of an 'out' task, claimer of an 'in' task); for
	 * an 'out' task whose sending instance is gone (or unknown), every process.
	 */
	const ownsEvents = (task: TaskRecord, alive: () => Set<string>): boolean => {
		const owner = task.instanceId;
		if (owner === session.instanceId) return true;
		if (task.direction === "in") return false;
		if (owner === null) return true;
		return !alive().has(owner);
	};

	const emitItemEvent = (ev: TaskLogEvent, task: TaskRecord) => {
		const detail = ev.untrusted.detail;
		switch (ev.type) {
			case "progress":
				emit({ type: "progress", task, untrusted: { note: detail ?? "" } });
				return;
			case "input_request":
				emit({
					type: "input_required",
					task,
					questionItemId: ev.itemId ?? "",
					untrusted: { question: detail ?? "" },
				});
				return;
			case "result": {
				let result: TaskResultPayload | undefined;
				const o = task.untrusted.outcome;
				if (o?.kind === "task_result" && task.outcomeItemId === ev.itemId) {
					result = o;
				} else if (ev.itemId !== null) {
					const p = session.inbox.get(task.peerDeviceId, ev.itemId)?.payload;
					if (p?.kind === "task_result") result = p;
				}
				if (!result) return;
				const s = task.state;
				const late =
					(s?.status === "cancelled" || s?.status === "expired") &&
					s.wasRunning === true;
				emit({
					type: "result",
					task,
					status: result.status,
					late,
					untrusted: {
						output: result.output,
						...(result.status === "failed" && result.errorCode !== undefined
							? { errorCode: result.errorCode }
							: {}),
						...(result.status === "completed" && result.filePending
							? { filePending: result.filePending }
							: {}),
					},
				});
				return;
			}
			case "declined":
				emit({
					type: "declined",
					task,
					untrusted: detail !== null ? { reason: detail } : {},
				});
				return;
			case "input_answer":
				emit({ type: "input_answer", task, questionItemId: ev.replyTo });
				return;
			case "cancel":
				emit({ type: "cancel_notice", task });
				return;
		}
	};

	let eventCursor = 0;
	let inboxCursor = 0;
	let lastDataVersion: number | undefined;

	/** Emits events for item events applied (by any process) since the last call. */
	const drainEvents = () => {
		for (let round = 0; round < 20; round++) {
			let evs: TaskLogEvent[];
			try {
				evs = log.itemEventsSince(eventCursor, 200);
			} catch (error) {
				warn(`task log: ${describe(error)}`);
				return;
			}
			if (evs.length === 0) return;
			let alive: Set<string> | undefined;
			const aliveOnce = () => {
				alive ??= aliveInstances();
				return alive;
			};
			for (const ev of evs) {
				eventCursor = ev.seq;
				open.get(keyString(ev))?.wake?.();
				const task = log.get(ev);
				if (!task || !ownsEvents(task, aliveOnce)) continue;
				emitItemEvent(ev, task);
			}
			if (evs.length < 200) return;
		}
	};

	const readNumber = (sql: string, column: string): number => {
		const row = store.db.prepare(sql).get();
		const v = row?.[column];
		return v === null || v === undefined ? 0 : Number(v);
	};
	const maxInboxRowid = () =>
		readNumber("SELECT max(rowid) AS m FROM inbox_items", "m");
	const dataVersion = () => readNumber("PRAGMA data_version", "data_version");

	interface DeniedRequest {
		senderDeviceId: string;
		itemId: string;
		taskId: string;
		deliveryClass: DeliveryClass;
	}

	/** Applies task items stored since the last scan (any process); queues denied requests. */
	const scanNewInbox = (): number => {
		let applied = 0;
		for (let round = 0; round < 20; round++) {
			const rows = store.db
				.prepare(
					"SELECT rowid AS r, sender_device_id AS sender, item_id AS item, kind, task_id AS task, delivery_class AS dc, policy_effect AS effect FROM inbox_items WHERE rowid > ? ORDER BY rowid LIMIT 500",
				)
				.all(inboxCursor);
			for (const r of rows) {
				inboxCursor = Number(r.r);
				const kind = String(r.kind);
				const sender = String(r.sender);
				if (TASK_ITEM_KINDS.includes(kind)) {
					const item = session.inbox.get(sender, String(r.item));
					if (item && applyItem(item)) applied++;
				} else if (
					kind === "task_request" &&
					r.effect === "deny" &&
					typeof r.task === "string"
				) {
					void autoDecline({
						senderDeviceId: sender,
						itemId: String(r.item),
						taskId: r.task,
						deliveryClass: r.dc === "live_only" ? "live_only" : "durable",
					});
				}
			}
			if (rows.length < 500) break;
		}
		return applied;
	};

	/**
	 * Cheap check for changes (new inbox rows of any process, commits of
	 * other processes), then the indexed queries only when needed.
	 */
	const tick = (): number => {
		if (closed) return 0;
		let applied = 0;
		try {
			if (maxInboxRowid() > inboxCursor) applied = scanNewInbox();
			const dv = dataVersion();
			if (applied > 0 || dv !== lastDataVersion) {
				lastDataVersion = dv;
				drainEvents();
			}
			maybePrune();
		} catch (error) {
			warn(`task engine: ${describe(error)}`);
		}
		return applied;
	};

	/** Full catch-up: task items of non-pruned tasks not yet applied (indexed per task). */
	const sync = (): number => {
		if (closed) return 0;
		const cutoff = now() - retentionMs;
		const query = (direction: TaskDirection, kinds: string[]) =>
			store.db
				.prepare(
					`SELECT i.sender_device_id AS sender, i.item_id AS item FROM task_log t
					 JOIN inbox_items i ON i.kind IN (${kinds.map(() => "?").join(", ")})
					   AND i.task_id = t.task_id AND i.sender_device_id = t.peer_device_id
					 WHERE t.direction = ? AND (t.final_at IS NULL OR t.final_at >= ?)
					   AND NOT EXISTS (SELECT 1 FROM task_log_events e
					     WHERE e.peer_device_id = i.sender_device_id AND e.item_id = i.item_id)
					 ORDER BY i.received_at, i.rowid LIMIT 500`,
				)
				.all(...kinds, direction, cutoff);
		let count = 0;
		try {
			const rows = [
				...query("out", RECEIVER_SIDE_KINDS),
				...query("in", SENDER_SIDE_KINDS),
			];
			for (const r of rows) {
				const item = session.inbox.get(String(r.sender), String(r.item));
				if (item && applyItem(item)) count++;
			}
		} catch (error) {
			warn(`task log: ${describe(error)}`);
		}
		count += tick();
		drainEvents();
		return count;
	};

	let lastPrune = Number.NEGATIVE_INFINITY;
	function maybePrune() {
		const t = now();
		if (t - lastPrune < PRUNE_INTERVAL_MS) return;
		lastPrune = t;
		try {
			log.prune(t - retentionMs);
		} catch (error) {
			warn(`task log prune: ${describe(error)}`);
		}
		try {
			// Device retention of decrypted inbox and sent content.
			session.inbox.pruneContent(t - retentionMs);
		} catch (error) {
			warn(`inbox prune: ${describe(error)}`);
		}
		try {
			// Tombstones of deleted inbox items (replay dedup).
			session.inbox.pruneTombstones(t - TOMBSTONE_RETENTION_MS);
		} catch (error) {
			warn(`inbox tombstone prune: ${describe(error)}`);
		}
	}

	/** Denied requests with no final log row (missed while offline), recent ones only. */
	const sweepDenied = () => {
		let rows: Array<Record<string, unknown>>;
		try {
			rows = store.db
				.prepare(
					`SELECT i.sender_device_id AS sender, i.item_id AS item, i.task_id AS task, i.delivery_class AS dc
					 FROM inbox_items i
					 WHERE i.kind = 'task_request' AND i.policy_effect = 'deny' AND i.task_id IS NOT NULL
					   AND i.received_at >= ?
					   AND NOT EXISTS (SELECT 1 FROM task_log t WHERE t.direction = 'in'
					     AND t.peer_device_id = i.sender_device_id AND t.task_id = i.task_id
					     AND (t.final_at IS NOT NULL OR t.error = ?))
					 ORDER BY i.received_at LIMIT 50`,
				)
				.all(now() - REQUEST_RETENTION_MS, AUTO_DECLINE_GAVE_UP);
		} catch (error) {
			warn(`task log: ${describe(error)}`);
			return;
		}
		for (const r of rows) {
			void autoDecline({
				senderDeviceId: String(r.sender),
				itemId: String(r.item),
				taskId: String(r.task),
				deliveryClass: r.dc === "live_only" ? "live_only" : "durable",
			});
		}
	};

	// ---- reconnect ----

	const onConnected = () => {
		for (const t of open.values()) void beat(t);
		const active = log
			.list({ direction: "out", active: true, limit: 200 })
			.filter((r) => r.status !== "send_failed");
		for (const row of active) {
			void request<TaskStatusFrame>(
				{ t: "task_status_query", taskId: row.taskId },
				"task_status",
			).catch(() => {
				// best effort; the next reconnect asks again
			});
		}
		// Received tasks not open here (e.g. a crashed process held them).
		const received = log
			.list({ direction: "in", active: true, limit: 200 })
			.filter((r) => r.status !== "pending" && !open.has(keyString(r)));
		for (const row of received) {
			void request<TaskStatusFrame>(
				{
					t: "task_status_query",
					taskId: row.taskId,
					sender: row.peerDeviceId,
				},
				"task_status",
			).catch(() => {
				// best effort
			});
		}
		sync();
		sweepDenied();
	};

	const unsubscribe = session.subscribe((e: SessionEvent) => {
		if (e.type === "frame") onFrame(e.frame);
		else if (e.type === "server_error") onServerError(e.error);
		else if (e.type === "item") tick();
		else if (e.type === "state") {
			if (e.state === "connected") onConnected();
			else failPending(new TaskError("not_connected", "connection lost"));
		}
	});

	// ---- receiving side ----

	const dispatcherCall = (fn: () => void) => {
		try {
			fn();
		} catch (error) {
			if (error instanceof DispatchError && error.code === "unknown_item")
				return;
			warn(
				`dispatcher: ${error instanceof DispatchError ? error.code : "error"}`,
			);
		}
	};

	function stopHeartbeat(t: OpenTask) {
		if (t.heartbeat !== undefined) clearInterval(t.heartbeat);
		t.heartbeat = undefined;
	}

	/**
	 * Ends this process's work on the task. `final`: the task reached a final
	 * state (dispatcher item done); otherwise it went back to submitted and
	 * the item may move again.
	 */
	function finishOpen(t: OpenTask, state: TaskHandleState, final: boolean) {
		if (t.phase === "done") return;
		t.phase = "done";
		t.handleState = state;
		stopHeartbeat(t);
		const k = keyString(t.key);
		if (open.get(k) === t) open.delete(k);
		const dispatcher = options.dispatcher;
		if (dispatcher) {
			// Dispatch items are keyed by (sender device, item id).
			const ref = { senderDeviceId: t.key.peerDeviceId, itemId: t.itemId };
			if (final) dispatcherCall(() => dispatcher.markDone(ref));
			else dispatcherCall(() => dispatcher.releaseClaim(ref));
		}
		try {
			log.update(t.key, { leaseId: null });
		} catch {
			// the log keeps the old lease id; harmless
		}
		t.wake?.();
	}

	function leaseLost(t: OpenTask, state: TaskState | null) {
		if (t.phase === "done" || t.lost) return;
		t.lost = true;
		log.addEvent(t.key, "lease_lost", {
			detail: state ? JSON.stringify(state) : null,
		});
		const beforeRunning = t.phase === "claimed";
		stopHeartbeat(t);
		emitHandle(t, { type: "lease_lost", state });
		if (beforeRunning) {
			// Nothing ran: the task is back to submitted, the item may move.
			finishOpen(t, "closed", false);
			return;
		}
		finishOpen(t, "lost", true);
		if (state === null) {
			void request<TaskStatusFrame>(
				{
					t: "task_status_query",
					taskId: t.key.taskId,
					sender: t.key.peerDeviceId,
				},
				"task_status",
			).catch(() => {});
		}
	}

	async function beat(t: OpenTask): Promise<void> {
		if (t.phase === "done" || session.state !== "connected") return;
		try {
			await request<TaskLeaseFrame>(
				{ t: "task_heartbeat", leaseId: t.leaseId },
				"task_lease",
			);
		} catch (error) {
			if (!(error instanceof TaskError)) return;
			if (
				error.code === "lease_lost" ||
				error.code === "expired" ||
				error.code === "invalid_state"
			) {
				leaseLost(t, null);
			}
			// timeouts and disconnects: try again with the next beat
		}
	}

	function startHeartbeat(t: OpenTask) {
		stopHeartbeat(t);
		t.heartbeat = setInterval(() => void beat(t), heartbeatMs);
	}

	async function leaseEvent(
		t: OpenTask,
		event: TaskLeaseEventType,
	): Promise<TaskState> {
		const frame = await request<TaskStatusFrame>(
			{ t: "task_event", leaseId: t.leaseId, event },
			"task_status",
		);
		return frame.state;
	}

	const queryOwnState = async (t: OpenTask): Promise<TaskState | undefined> => {
		try {
			const f = await request<TaskStatusFrame>(
				{
					t: "task_status_query",
					taskId: t.key.taskId,
					sender: t.key.peerDeviceId,
				},
				"task_status",
			);
			recordState(t.key, f.state);
			return f.state;
		} catch {
			return undefined;
		}
	};

	/**
	 * policy_allow / approve. When the answer is lost (timeout) but the server
	 * applied the event, the task runs: continue instead of releasing it.
	 */
	async function startRunning(
		t: OpenTask,
		event: "policy_allow" | "approve",
	): Promise<TaskState> {
		try {
			return await leaseEvent(t, event);
		} catch (error) {
			const e = mapServerError(error);
			if (e.code !== "timeout" || isDone(t)) throw e;
			const state = await queryOwnState(t);
			if (state?.status === "running" && !isDone(t)) return state;
			throw e;
		}
	}

	const sendFollowUp = async (
		to: string,
		payload: ItemPayload,
		itemId?: string,
	) => {
		const sent = await session.sendPayload({
			to,
			payload,
			// Follow-ups must not be lost when the peer is briefly offline.
			deliveryClass: "durable",
			...(itemId !== undefined ? { itemId } : {}),
		});
		return sent;
	};

	async function decline(
		t: OpenTask,
		event: "policy_deny" | "decline",
		reason: string | undefined,
	): Promise<TaskRecord> {
		const state = await leaseEvent(t, event);
		recordState(t.key, state);
		const payload: ItemPayload = {
			kind: "task_declined",
			taskId: t.key.taskId,
			...(reason !== undefined ? { reason } : {}),
		};
		const itemId = newId();
		log.update(t.key, {
			outcome: payload,
			outcomeItemId: itemId,
			outcomeSent: "sending",
		});
		try {
			await sendFollowUp(t.key.peerDeviceId, payload, itemId);
			log.update(t.key, { outcomeSent: "sent" });
		} catch (error) {
			log.update(t.key, { outcomeSent: "failed", error: describe(error) });
			warn(`decline not sent: ${describe(error)}`);
		}
		finishOpen(t, "closed", true);
		return log.get(t.key) as TaskRecord;
	}

	async function release(t: OpenTask) {
		t.releasing = true;
		try {
			const frame = await request<TaskStatusFrame>(
				{ t: "task_release", leaseId: t.leaseId },
				"task_status",
			);
			recordState(t.key, frame.state);
		} catch (error) {
			warn(`lease release: ${describe(error)}`);
		}
		log.addEvent(t.key, "released");
	}

	/** Ends a failed open (nothing ran): maps the error and cleans up. */
	async function abortOpen(t: OpenTask, error: unknown): Promise<never> {
		let e = mapServerError(error);
		if (t.phase === "done") throw stoppedError(t, e);
		const state = await queryOwnState(t);
		if (state?.status === "cancelled") e = new TaskError("cancelled");
		else if (state?.status === "expired")
			e = new TaskError("expired", state.reason);
		const final = state !== undefined && isFinal(state);
		if (!isDone(t)) {
			if (!final && state?.status !== "submitted") await release(t);
			finishOpen(t, "closed", final);
		}
		throw e;
	}

	/** Why an open task stopped while the open was in progress. */
	function stoppedError(t: OpenTask, fallback: TaskError): TaskError {
		const row = log.get(t.key);
		if (row?.status === "cancelled") return new TaskError("cancelled");
		if (row?.status === "expired") return new TaskError("expired");
		if (t.lost) return new TaskError("lease_lost");
		if (closed) return new TaskError("handle_closed", "engine closed");
		return fallback;
	}

	function findRequest(
		id: string,
		senderDeviceId: string | undefined,
	): InboxItem {
		const rows = store.db
			.prepare(
				`SELECT sender_device_id AS sender, item_id AS item, task_id AS task, policy_effect AS effect FROM inbox_items
				 WHERE kind = 'task_request' AND (item_id = ? OR task_id = ?) ${senderDeviceId !== undefined ? "AND sender_device_id = ?" : ""}
				 ORDER BY received_at DESC LIMIT 10`,
			)
			.all(
				...(senderDeviceId !== undefined ? [id, id, senderDeviceId] : [id, id]),
			);
		const senders = new Set(rows.map((r) => String(r.sender)));
		if (rows.length === 0) throw new TaskError("unknown_task");
		if (senders.size > 1) throw new TaskError("ambiguous_task");
		const first = rows[0] as {
			sender: unknown;
			item: unknown;
			task: unknown;
			effect: unknown;
		};
		if (first.effect === "deny") {
			// Denied at arrival: metadata only (no content to open). It was
			// declined on arrival; report how it ended.
			const rec =
				typeof first.task === "string"
					? log.get({
							direction: "in",
							peerDeviceId: String(first.sender),
							taskId: first.task,
						})
					: undefined;
			if (rec && isFinalStatus(rec.status)) {
				throw new TaskError("task_final", rec.status);
			}
			throw new TaskError("unknown_task", "denied by policy at arrival");
		}
		const item = session.inbox.get(String(first.sender), String(first.item));
		if (item?.payload.kind !== "task_request")
			throw new TaskError("unknown_task");
		return item;
	}

	const promptAvailable = (): boolean => {
		try {
			return options.prompter?.canPrompt() === true;
		} catch {
			return false;
		}
	};

	/** The instance's opt-in for running tasks while it cannot prompt. */
	const unattendedAllowed = (): boolean => {
		const dispatcher = options.dispatcher;
		if (!dispatcher) return options.acceptsUnattendedTasks === true;
		try {
			return (
				dispatcher
					.listInstances()
					.find((i) => i.instanceId === session.instanceId)
					?.acceptsUnattendedTasks === true
			);
		} catch {
			return false;
		}
	};

	/**
	 * The unattended tasks rule: an instance that cannot prompt runs a task
	 * only when it registered for unattended tasks and the policy allows the
	 * task without any dialog (allow, no result check). A deny needs nobody.
	 */
	const assertCanRun = (
		decision: Pick<PolicyDecision, "effect" | "resultCheck">,
	) => {
		if (decision.effect === "deny" || promptAvailable()) return;
		if (!unattendedAllowed()) {
			throw new TaskError(
				"cannot_prompt",
				"this instance cannot prompt and does not accept unattended tasks",
			);
		}
		if (decision.effect !== "allow" || decision.resultCheck) {
			throw new TaskError(
				"cannot_prompt",
				"the task needs a dialog with the user",
			);
		}
	};

	const evaluate = (sender: string) =>
		evaluatePolicy(store, session.contacts.directory, {
			deviceId: sender,
			action: "task",
		});

	/** Same rule as the receive path: only active (trusted) contacts. */
	const senderTrusted = (sender: string) => {
		try {
			return session.contacts.directory.lookup(sender) !== undefined;
		} catch {
			return false;
		}
	};

	const newOpenTask = (
		key: TaskKey,
		itemId: string,
		req: TaskRequestPayload,
		leaseId: string,
	): OpenTask => ({
		key,
		itemId,
		request: req,
		leaseId,
		phase: "claimed",
		handleState: "running",
		resultCheck: false,
		cancelled: false,
		lost: false,
		releasing: false,
		heartbeat: undefined,
		listeners: new Set(),
		refusedChecks: 0,
		question: undefined,
		answered: undefined,
	});

	/** task_claim; a final task is reported as task_final (state recorded). */
	async function claim(key: TaskKey): Promise<TaskLeaseFrame> {
		try {
			return await request<TaskLeaseFrame>(
				{ t: "task_claim", sender: key.peerDeviceId, taskId: key.taskId },
				"task_lease",
			);
		} catch (error) {
			const e = mapServerError(error);
			if (e.code === "invalid_state") {
				// Final on the server: learn how it ended.
				try {
					const f = await request<TaskStatusFrame>(
						{
							t: "task_status_query",
							taskId: key.taskId,
							sender: key.peerDeviceId,
						},
						"task_status",
					);
					recordState(key, f.state);
				} catch {
					// keep the local state
				}
				throw new TaskError("task_final", undefined, {
					protocolCode: e.protocolCode,
				});
			}
			throw e;
		}
	}

	/** Declines a task denied by policy without showing it to any agent. Never rejects. */
	function autoDecline(d: DeniedRequest): Promise<void> {
		return autoDeclineOnce(d).catch((error) => {
			warn(`auto decline: ${describe(error)}`);
		});
	}

	async function autoDeclineOnce(d: DeniedRequest): Promise<void> {
		const key: TaskKey = {
			direction: "in",
			peerDeviceId: d.senderDeviceId,
			taskId: d.taskId,
		};
		const k = keyString(key);
		if (closed || open.has(k) || opening.has(k)) return;
		if (session.state !== "connected") return; // the reconnect sweep retries
		const existing = log.get(key);
		if (
			existing &&
			(isFinalStatus(existing.status) ||
				existing.error === AUTO_DECLINE_GAVE_UP)
		)
			return;
		let decision: PolicyDecision;
		try {
			decision = evaluate(d.senderDeviceId);
		} catch {
			return;
		}
		if (decision.effect !== "deny") return;
		opening.add(k);
		try {
			// Metadata only: no title or instructions of a denied task.
			log.ensure({
				...key,
				requestItemId: d.itemId,
				title: "",
				deliveryClass: d.deliveryClass,
			});
			log.update(key, { policyEffect: "deny" });
			let lease: TaskLeaseFrame;
			try {
				lease = await claim(key);
			} catch (error) {
				const e = mapServerError(error);
				if (e.code === "unknown_task") {
					log.update(key, { error: AUTO_DECLINE_GAVE_UP });
				}
				if (e.code !== "task_final" && e.code !== "claimed_elsewhere") {
					warn(`auto decline: ${describe(e)}`);
				}
				return;
			}
			const t = newOpenTask(
				key,
				d.itemId,
				{
					kind: "task_request",
					taskId: d.taskId,
					threadId: d.itemId,
					title: "-",
					instructions: "-",
					deliveryClass: d.deliveryClass,
				},
				lease.leaseId,
			);
			open.set(k, t);
			log.update(key, {
				instanceId: session.instanceId,
				leaseId: lease.leaseId,
			});
			log.addEvent(key, "claimed", { detail: session.instanceId });
			log.addEvent(key, "policy", { detail: "deny (on arrival)" });
			try {
				const task = await decline(t, "policy_deny", undefined);
				emit({ type: "auto_declined", task });
			} catch (error) {
				warn(`auto decline: ${describe(error)}`);
				if (!isDone(t)) {
					await release(t);
					finishOpen(t, "closed", false);
				}
			}
		} catch (error) {
			warn(`auto decline: ${describe(error)}`);
		} finally {
			opening.delete(k);
		}
	}

	async function openTask(
		id: string,
		opts: OpenTaskOptions = {},
	): Promise<OpenTaskResult> {
		if (closed) throw new TaskError("handle_closed", "engine closed");
		if (typeof id !== "string" || id.length === 0)
			throw new TaskError("invalid_argument", "id");
		const item = findRequest(id, opts.senderDeviceId);
		const req = item.payload as TaskRequestPayload;
		const key: TaskKey = {
			direction: "in",
			peerDeviceId: item.senderDeviceId,
			taskId: req.taskId,
		};
		const k = keyString(key);
		if (open.has(k) || opening.has(k)) throw new TaskError("already_open");
		const existing = log.get(key);
		if (existing && isFinalStatus(existing.status)) {
			throw new TaskError("task_final", existing.status);
		}
		if (!senderTrusted(key.peerDeviceId)) {
			// Removed, blocked or not verified since the request arrived.
			const dispatcher = options.dispatcher;
			if (dispatcher) {
				dispatcherCall(() =>
					dispatcher.markDone({
						senderDeviceId: key.peerDeviceId,
						itemId: item.itemId,
					}),
				);
			}
			throw new TaskError("contact_not_active");
		}
		// The unattended rule, before anything is reported to the server.
		assertCanRun(evaluate(key.peerDeviceId));
		// Reserved synchronously: a concurrent open in this process gets already_open.
		opening.add(k);
		try {
			return await openReserved(item, req, key, opts);
		} finally {
			opening.delete(k);
		}
	}

	async function openReserved(
		item: InboxItem,
		req: TaskRequestPayload,
		key: TaskKey,
		opts: OpenTaskOptions,
	): Promise<OpenTaskResult> {
		const k = keyString(key);
		log.ensure({
			...key,
			requestItemId: item.itemId,
			threadId: req.threadId,
			title: req.title,
			deliveryClass: req.deliveryClass,
		});

		// 1. Claim the lease.
		const lease = await claim(key);
		const t = newOpenTask(key, item.itemId, req, lease.leaseId);
		open.set(k, t);
		log.update(key, { instanceId: session.instanceId, leaseId: lease.leaseId });
		log.addEvent(key, "claimed", { detail: session.instanceId });
		startHeartbeat(t);
		if (options.dispatcher) {
			try {
				options.dispatcher.markClaimed(
					{ senderDeviceId: key.peerDeviceId, itemId: item.itemId },
					session.instanceId,
				);
			} catch (error) {
				if (
					!(error instanceof DispatchError && error.code === "unknown_item")
				) {
					await release(t);
					finishOpen(t, "closed", false);
					throw error;
				}
			}
		}

		// 2. Policy (evaluated now, not at arrival: the rules may have changed).
		try {
			const decision = evaluate(key.peerDeviceId);
			log.update(key, { policyEffect: decision.effect });
			log.addEvent(key, "policy", {
				detail: decision.error
					? `${decision.effect} (${decision.error.code})`
					: decision.effect,
			});
			let running: TaskState;
			if (decision.effect === "deny") {
				// Metadata only for a denied task.
				log.update(key, { title: "" });
				// Never the caller's reason: an automatic decline sends no free text.
				const task = await decline(t, "policy_deny", undefined);
				return { status: "declined", by: "policy", task };
			}
			// The unattended rule again: the prompter state or the rules may have changed.
			try {
				assertCanRun(decision);
			} catch (error) {
				await release(t);
				finishOpen(t, "closed", false);
				throw error;
			}
			if (decision.effect === "ask") {
				recordState(key, await leaseEvent(t, "policy_ask"));
				const prompter = options.prompter;
				const outcome = prompter
					? await requestTaskApproval(
							store,
							session.contacts.directory,
							prompter,
							{
								deviceId: key.peerDeviceId,
								title: req.title,
								instructions: req.instructions,
							},
							{ now },
						)
					: ({ status: "cannot_prompt" } as const);
				if (outcome.status !== "answered") {
					log.addEvent(key, "approval", { detail: outcome.status });
					if (t.phase === "done")
						throw stoppedError(t, new TaskError("lease_lost"));
					await release(t);
					finishOpen(t, "closed", false);
					throw new TaskError(
						outcome.status === "cannot_prompt"
							? "cannot_prompt"
							: "approval_dismissed",
					);
				}
				const response = outcome.response;
				log.addEvent(key, "approval", { detail: response.choice });
				if (t.phase === "done")
					throw stoppedError(t, new TaskError("lease_lost"));
				if (response.choice === "decline") {
					const task = await decline(t, "decline", opts.declineReason);
					return { status: "declined", by: "user", task };
				}
				if (response.choice === "always_allow") {
					try {
						applyAlwaysAllowFromApproval(store, response, key.peerDeviceId, {
							now,
						});
					} catch {
						warn("always allow not stored");
					}
				}
				t.resultCheck = response.resultCheck;
				running = await startRunning(t, "approve");
			} else {
				t.resultCheck = decision.resultCheck;
				running = await startRunning(t, "policy_allow");
			}
			recordState(key, running);
			// 3. Execute only after the server confirmed `running`.
			if (running.status !== "running") {
				throw new TaskError("invalid_state", `server state ${running.status}`);
			}
		} catch (error) {
			if (error instanceof TaskError && t.phase === "done") throw error;
			if (!(error instanceof TaskError) && !(error instanceof NetError)) {
				// Policy or prompt failure: give the lease back, nothing ran.
				if (t.phase !== "done") {
					await release(t);
					finishOpen(t, "closed", false);
				}
				throw error;
			}
			if (error instanceof TaskError && error.code === "cannot_prompt")
				throw error;
			return abortOpen(t, error);
		}
		if (isDone(t)) throw stoppedError(t, new TaskError("handle_closed"));
		t.phase = "running";
		log.update(key, { resultCheck: t.resultCheck });
		const handle = makeHandle(t);
		return { status: "running", handle, task: log.get(key) as TaskRecord };
	}

	function makeHandle(t: OpenTask): TaskHandle {
		const sender = t.key.peerDeviceId;
		const assertActive = () => {
			if (t.phase === "done") {
				throw new TaskError(
					t.lost ? "lease_lost" : "handle_closed",
					t.handleState,
				);
			}
		};

		/** Withheld without a prompt once the user refused too many checks. */
		const checkLimit = (): WithheldReason | undefined =>
			t.refusedChecks >= MAX_REFUSED_CHECKS ? "too_many_checks" : undefined;

		const finish = async (
			payload: TaskResultPayload,
			event: "complete" | "fail",
		): Promise<FinishResult> => {
			// After a lost lease the server still accepts the result (the
			// outcome must not be lost), but no event can be reported.
			if (t.phase === "done" && !t.lost) {
				throw new TaskError("handle_closed", t.handleState);
			}
			if (
				event === "complete" &&
				t.phase === "input_required" &&
				!t.cancelled
			) {
				throw new TaskError("invalid_state", "waiting for input");
			}
			const parsed = TaskResultPayloadSchema.safeParse(payload);
			if (!parsed.success) throw new TaskError("invalid_argument", "result");
			const result = parsed.data;
			const errorCode =
				result.status === "failed" ? result.errorCode : undefined;
			const filePending =
				result.status === "completed" ? result.filePending : undefined;
			// Everything that leaves is checked; only a bare "failed" is not.
			const checked =
				t.resultCheck &&
				(result.status === "completed" ||
					result.output.length > 0 ||
					errorCode !== undefined);
			if (checked) {
				const limited = checkLimit();
				if (limited) {
					log.addEvent(t.key, "result_withheld", { detail: limited });
					return { status: "withheld", reason: limited };
				}
				const prompter = options.prompter;
				const outcome = prompter
					? await requestResultCheck(
							store,
							session.contacts.directory,
							prompter,
							{
								recipient: sender,
								taskTitle: t.request.title,
								result: result.output,
								status: result.status,
								errorCode,
								filePending,
							},
							{ now },
						)
					: ({ status: "cannot_prompt" } as const);
				if (outcome.status !== "answered" || outcome.choice !== "send") {
					const reason =
						outcome.status === "answered" ? "cancelled" : outcome.status;
					t.refusedChecks++;
					log.addEvent(t.key, "result_withheld", { detail: reason });
					return { status: "withheld", reason };
				}
				if (t.phase === "done" && !t.lost) {
					throw new TaskError("handle_closed", t.handleState);
				}
				assertResultSendApproved(outcome.approval, sender, {
					status: result.status,
					output: result.output,
					errorCode,
					filePending,
				});
			}
			// Keep the outcome before sending: it is never lost locally.
			const row = log.get(t.key);
			const itemId =
				row?.outcomeItemId &&
				row.untrusted.outcome &&
				JSON.stringify(row.untrusted.outcome) === JSON.stringify(result)
					? row.outcomeItemId
					: newId();
			log.update(t.key, {
				outcome: result,
				outcomeItemId: itemId,
				outcomeSent: "sending",
			});
			try {
				await sendFollowUp(sender, result, itemId);
			} catch (error) {
				log.update(t.key, { outcomeSent: "failed", error: describe(error) });
				throw mapServerError(error);
			}
			log.update(t.key, { outcomeSent: "sent" });
			log.addEvent(t.key, "result", { detail: result.status });
			const late = t.cancelled || t.lost;
			if (t.lost) return { status: "sent", late: true, checked };
			let state: TaskState | undefined;
			try {
				state = await leaseEvent(t, event);
				recordState(t.key, state);
			} catch (error) {
				const e = mapServerError(error);
				if (e.code === "lease_lost" || e.code === "expired") {
					leaseLost(t, null);
					return { status: "sent", late: true, checked };
				}
				throw e;
			}
			finishOpen(t, event === "complete" ? "completed" : "failed", true);
			return { status: "sent", late, checked, state };
		};

		let waiting = false;

		const waitForAnswer = (
			q: OpenQuestion,
			timeoutMs: number | undefined,
		): Promise<{ itemId: string; answer: string }> =>
			new Promise((resolve, reject) => {
				let timer: ReturnType<typeof setTimeout> | undefined;
				const done = () => {
					if (timer !== undefined) clearTimeout(timer);
					if (t.wake === check) t.wake = undefined;
				};
				const check = () => {
					if (t.phase === "done") {
						done();
						reject(new TaskError(t.lost ? "lease_lost" : "handle_closed"));
						return;
					}
					if (t.cancelled) {
						done();
						reject(new TaskError("cancelled"));
						return;
					}
					const ev = log.answerTo(t.key, q.itemId);
					if (ev?.itemId) {
						done();
						resolve({ itemId: ev.itemId, answer: ev.untrusted.detail ?? "" });
					}
				};
				if (timeoutMs !== undefined) {
					timer = setTimeout(() => {
						done();
						reject(new TaskError("timeout", "no answer"));
					}, timeoutMs);
				}
				t.wake = check;
				tick();
				check();
			});

		const handle: TaskHandle = {
			taskId: t.key.taskId,
			senderDeviceId: sender,
			requestItemId: t.itemId,
			threadId: t.request.threadId,
			deliveryClass: t.request.deliveryClass,
			deadlines: t.request.deadlines,
			untrusted: {
				title: t.request.title,
				instructions: t.request.instructions,
				...(t.request.hints !== undefined ? { hints: t.request.hints } : {}),
			},
			get state() {
				return t.phase === "input_required" ? "input_required" : t.handleState;
			},
			get resultCheck() {
				return t.resultCheck;
			},
			get cancelled() {
				return t.cancelled;
			},
			async progress(note, opts = {}) {
				assertActive();
				const percent = opts.percent;
				if (
					percent !== undefined &&
					(!Number.isInteger(percent) || percent < 0 || percent > 100)
				) {
					throw new TaskError("invalid_argument", "percent");
				}
				const free = note !== undefined && note !== "";
				if (free && t.resultCheck) {
					throw new TaskError(
						"free_text_not_allowed",
						"progress carries no free text while the result check is on",
					);
				}
				const text = free
					? note
					: percent !== undefined
						? `working (${percent}%)`
						: "working";
				const parsed = TaskProgressPayload.safeParse({
					kind: "task_progress",
					taskId: t.key.taskId,
					note: text,
				});
				if (!parsed.success) throw new TaskError("invalid_argument", "note");
				try {
					await sendFollowUp(sender, parsed.data);
				} catch (error) {
					throw mapServerError(error);
				}
				log.addEvent(t.key, "progress", { detail: text });
			},
			async requestInput(question, opts = {}) {
				assertActive();
				if (t.cancelled) throw new TaskError("invalid_state", "cancelled");
				if (waiting) {
					throw new TaskError("invalid_state", "already waiting for an answer");
				}
				const parsed = TaskInputRequestPayload.safeParse({
					kind: "task_input_request",
					taskId: t.key.taskId,
					question,
				});
				if (!parsed.success) {
					throw new TaskError("invalid_argument", "question");
				}
				waiting = true;
				try {
					if (t.phase === "input_required") {
						// Asking again: only the open question (re-sent if needed).
						if (t.question === undefined || t.question.text !== question) {
							throw new TaskError("invalid_state", "another question is open");
						}
					} else if (t.phase === "running") {
						let approval: QuestionSendApproval | undefined;
						if (t.resultCheck) {
							const limited = checkLimit();
							if (limited) {
								log.addEvent(t.key, "question_withheld", { detail: limited });
								return { status: "withheld", reason: limited };
							}
							const prompter = options.prompter;
							const outcome = prompter
								? await requestQuestionCheck(
										store,
										session.contacts.directory,
										prompter,
										{ recipient: sender, taskTitle: t.request.title, question },
										{ now },
									)
								: ({ status: "cannot_prompt" } as const);
							if (outcome.status !== "answered" || outcome.choice !== "send") {
								const reason =
									outcome.status === "answered" ? "cancelled" : outcome.status;
								t.refusedChecks++;
								log.addEvent(t.key, "question_withheld", { detail: reason });
								return { status: "withheld", reason };
							}
							approval = outcome.approval;
							assertActive();
							if (t.phase !== "running" || t.cancelled) {
								throw new TaskError(
									"invalid_state",
									t.cancelled ? "cancelled" : t.phase,
								);
							}
						}
						// The server state first, so the sender sees input_required
						// before the question arrives.
						let state: TaskState;
						try {
							state = await leaseEvent(t, "request_input");
						} catch (error) {
							throw mapServerError(error);
						}
						recordState(t.key, state);
						t.phase = "input_required";
						t.question = {
							itemId: newId(),
							text: question,
							sent: false,
							approval,
						};
						log.update(t.key, {
							pendingQuestion: question,
							pendingQuestionItemId: t.question.itemId,
						});
						log.addEvent(t.key, "input_request", { detail: question });
					} else {
						throw new TaskError("invalid_state", t.phase);
					}
					const q = t.question as OpenQuestion;
					if (!t.answered) {
						if (!q.sent) {
							if (q.approval) {
								assertQuestionSendApproved(q.approval, sender, q.text);
							}
							try {
								// Same item id on every attempt: never two questions.
								await sendFollowUp(sender, parsed.data, q.itemId);
							} catch (error) {
								throw mapServerError(error);
							}
							q.sent = true;
						}
						const a = await waitForAnswer(q, opts.timeoutMs);
						t.answered = {
							questionItemId: q.itemId,
							answerItemId: a.itemId,
							answer: a.answer,
						};
					}
					const answered = t.answered;
					// Kept until provide_input is reported: a retry returns it.
					let state: TaskState;
					try {
						state = await leaseEvent(t, "provide_input");
					} catch (error) {
						throw mapServerError(error);
					}
					recordState(t.key, state);
					t.phase = "running";
					t.question = undefined;
					t.answered = undefined;
					log.update(t.key, {
						pendingQuestion: null,
						pendingQuestionItemId: null,
					});
					return {
						status: "answered",
						questionItemId: answered.questionItemId,
						answerItemId: answered.answerItemId,
						untrusted: { answer: answered.answer },
					};
				} finally {
					waiting = false;
				}
			},
			complete(output, opts = {}) {
				return finish(
					{
						kind: "task_result",
						taskId: t.key.taskId,
						status: "completed",
						output,
						...(opts.filePending ? { filePending: opts.filePending } : {}),
					},
					"complete",
				);
			},
			fail(errorCode, output = "") {
				return finish(
					{
						kind: "task_result",
						taskId: t.key.taskId,
						status: "failed",
						output,
						...(errorCode !== undefined ? { errorCode } : {}),
					},
					"fail",
				);
			},
			async close() {
				if (t.phase === "done") return;
				await release(t);
				// Running when released: the server ends it as failed / lost.
				finishOpen(t, "closed", true);
			},
			subscribe(listener) {
				t.listeners.add(listener);
				return () => t.listeners.delete(listener);
			},
		};
		return handle;
	}

	// ---- sending side ----

	const ownTask = (taskId: string): TaskRecord => {
		const row = log.byTaskId(taskId, "out")[0];
		if (!row) throw new TaskError("unknown_task");
		return row;
	};

	/** Sends a stored or new task request and records the outcome in the log. */
	async function transmitRequest(
		key: TaskKey,
		payload: TaskRequestPayload,
		itemId: string,
	): Promise<SentTask> {
		try {
			const sent = await session.sendPayload({
				to: key.peerDeviceId,
				payload,
				deliveryClass: payload.deliveryClass,
				itemId,
			});
			return {
				taskId: key.taskId,
				itemId,
				threadId: payload.threadId,
				sendStatus: sent.status,
				deadlines: payload.deadlines ?? {},
				task: log.get(key) as TaskRecord,
			};
		} catch (error) {
			if (
				error instanceof NetError &&
				error.protocolCode === "recipient_offline"
			) {
				recordState(key, { status: "rejected" });
				throw new TaskError("recipient_offline", undefined, {
					protocolCode: "recipient_offline",
				});
			}
			const row = log.get(key);
			if (row && row.state === null) {
				log.update(key, { status: "send_failed", error: describe(error) });
				log.addEvent(key, "send_failed", { detail: describe(error) });
			}
			throw mapServerError(error);
		}
	}

	/** `sendTask` with `taskId`: the stored request again, same ids. */
	/**
	 * The stored request of the task `taskId` sent to `input.to`, when `input`
	 * repeats it (`invalid_argument` otherwise, also when its content is gone).
	 */
	function sameSentTask(input: SendTaskInput, taskId: string) {
		const key: TaskKey = { direction: "out", peerDeviceId: input.to, taskId };
		const row = log.get(key);
		if (!row || row.requestItemId === null) {
			throw new TaskError(
				"invalid_argument",
				"no task with this id was sent to this contact",
			);
		}
		const stored = session.inbox.getSent(row.requestItemId);
		const parsed = TaskRequestPayloadSchema.safeParse(stored?.payload);
		if (
			!stored ||
			stored.contentRemovedAt !== null ||
			!parsed.success ||
			parsed.data.taskId !== taskId
		) {
			throw new TaskError("invalid_argument", "the stored request is gone");
		}
		const p = parsed.data;
		const same =
			stored.recipientDeviceId === input.to &&
			p.title === input.title &&
			p.instructions === input.instructions &&
			p.deliveryClass === input.deliveryClass &&
			(input.threadId === undefined || input.threadId === p.threadId) &&
			(input.replyTo === undefined || input.replyTo === p.replyTo) &&
			(input.hints === undefined ||
				JSON.stringify(input.hints) === JSON.stringify(p.hints)) &&
			(input.deadlines === undefined ||
				JSON.stringify(
					taskDeadlinesWithDefaults(input.deliveryClass, input.deadlines),
				) === JSON.stringify(p.deadlines));
		if (!same) {
			throw new TaskError(
				"invalid_argument",
				"the retry differs from the task sent with this id",
			);
		}
		return { key, row, payload: p, itemId: row.requestItemId };
	}

	async function retrySendTask(
		input: SendTaskInput,
		taskId: string,
	): Promise<SentTask> {
		const { key, row, payload, itemId } = sameSentTask(input, taskId);
		if (row.state !== null) {
			throw new TaskError(
				"invalid_state",
				"the server already confirmed this task",
			);
		}
		log.update(key, { status: "pending", error: null });
		log.addEvent(key, "sent", { detail: "retry" });
		return transmitRequest(key, payload, itemId);
	}

	async function sendTask(input: SendTaskInput): Promise<SentTask> {
		if (input.taskId !== undefined) {
			return retrySendTask(input, input.taskId);
		}
		const taskId = input.newTaskId ?? newId();
		if (input.newTaskId !== undefined) {
			if (!isUuidV7(input.newTaskId)) {
				throw new TaskError("invalid_argument", "newTaskId");
			}
			if (log.get({ direction: "out", peerDeviceId: input.to, taskId })) {
				throw new TaskError(
					"invalid_argument",
					"a task with this id was already sent to this contact",
				);
			}
		}
		const threadId = input.threadId ?? newId();
		const parsed = TaskRequestPayloadSchema.safeParse({
			kind: "task_request",
			taskId,
			threadId,
			title: input.title,
			instructions: input.instructions,
			deliveryClass: input.deliveryClass,
			...(input.replyTo !== undefined ? { replyTo: input.replyTo } : {}),
			...(input.hints !== undefined ? { hints: input.hints } : {}),
			deadlines: taskDeadlinesWithDefaults(
				input.deliveryClass,
				input.deadlines,
			),
		});
		if (!parsed.success) {
			throw new TaskError(
				"invalid_argument",
				parsed.error.issues[0]?.path.join(".") || "task request",
			);
		}
		const payload = parsed.data;
		const key: TaskKey = { direction: "out", peerDeviceId: input.to, taskId };
		const itemId = newId();
		log.ensure({
			...key,
			requestItemId: itemId,
			threadId,
			title: payload.title,
			deliveryClass: payload.deliveryClass,
			// Events about this task go to this instance first.
			instanceId: session.instanceId,
		});
		log.addEvent(key, "sent");
		return transmitRequest(key, payload, itemId);
	}

	async function answerInput(taskId: string, answer: string): Promise<void> {
		tick();
		const row = ownTask(taskId);
		const questionItemId = row.pendingQuestionItemId;
		if (questionItemId === null) {
			throw new TaskError(
				"invalid_state",
				row.status === "input_required"
					? "the question has not arrived yet"
					: row.status,
			);
		}
		const payload: ItemPayload = {
			kind: "task_input_answer",
			taskId,
			replyTo: questionItemId,
			answer,
		};
		try {
			await sendFollowUp(row.peerDeviceId, payload);
		} catch (error) {
			throw mapServerError(error);
		}
		log.update(row, { pendingQuestion: null, pendingQuestionItemId: null });
		log.addEvent(row, "input_answer", {
			detail: answer,
			replyTo: questionItemId,
		});
	}

	async function cancelTask(taskId: string): Promise<TaskState> {
		const row = ownTask(taskId);
		let state: TaskState;
		try {
			const frame = await request<TaskStatusFrame>(
				{ t: "task_cancel", taskId },
				"task_status",
			);
			state = frame.state;
		} catch (error) {
			const e = mapServerError(error);
			if (e.code === "invalid_state") {
				const s = await queryStatus(taskId).catch(() => undefined);
				throw new TaskError("task_final", s?.status ?? row.status);
			}
			throw e;
		}
		recordState(row, state);
		log.addEvent(row, "cancel");
		// Best effort notice to the receiver; the server already pushed the state.
		try {
			await sendFollowUp(row.peerDeviceId, { kind: "task_cancel", taskId });
		} catch (error) {
			warn(`cancel notice not sent: ${describe(error)}`);
		}
		return state;
	}

	async function queryStatus(
		taskId: string,
		senderDeviceId?: string,
	): Promise<TaskState> {
		const frame = await request<TaskStatusFrame>(
			{
				t: "task_status_query",
				taskId,
				...(senderDeviceId !== undefined ? { sender: senderDeviceId } : {}),
			},
			"task_status",
		);
		// onStatus already recorded it.
		return frame.state;
	}

	async function resendOutcome(
		senderDeviceId: string,
		taskId: string,
	): Promise<ResendOutcomeResult> {
		const key: TaskKey = {
			direction: "in",
			peerDeviceId: senderDeviceId,
			taskId,
		};
		const row = log.get(key);
		if (!row) throw new TaskError("unknown_task");
		const outcome = row.untrusted.outcome;
		if (!outcome || !row.outcomeItemId) {
			throw new TaskError("invalid_state", "no stored outcome");
		}
		try {
			// Same item id and the stored bytes: the server treats a still-stored
			// item as a resend; nothing new is sent, so no new check is needed.
			const sent = await sendFollowUp(
				senderDeviceId,
				outcome,
				row.outcomeItemId,
			);
			log.update(key, { outcomeSent: "sent" });
			log.addEvent(key, "result_resent", { detail: sent.status });
			return {
				status: "resent",
				sendStatus: sent.status,
				task: log.get(key) as TaskRecord,
			};
		} catch (error) {
			if (
				error instanceof NetError &&
				error.code === "send_failed" &&
				(error.protocolCode === "forbidden" ||
					error.protocolCode === "not_found")
			) {
				log.addEvent(key, "error", {
					detail: `resend refused: ${error.protocolCode}`,
				});
				return { status: "not_accepted", outcome, task: row };
			}
			throw mapServerError(error);
		}
	}

	// ---- start ----

	try {
		eventCursor = log.maxSeq();
		inboxCursor = maxInboxRowid();
		lastDataVersion = dataVersion();
	} catch (error) {
		warn(`task log: ${describe(error)}`);
	}
	maybePrune();
	const timer = setInterval(() => void tick(), pollMs);
	(timer as { unref?: () => void }).unref?.();
	if (session.state === "connected") queueMicrotask(() => onConnected());

	return {
		log,
		sendTask,
		assertSameSentTask(input, taskId) {
			sameSentTask(input, taskId);
		},
		answerInput,
		cancelTask,
		queryStatus,
		openTask,
		resendOutcome,
		getTask(taskId, opts = {}) {
			tick();
			const rows = log
				.byTaskId(taskId, opts.direction)
				.filter(
					(r) =>
						opts.peerDeviceId === undefined ||
						r.peerDeviceId === opts.peerDeviceId,
				);
			if (rows.length > 1) throw new TaskError("ambiguous_task");
			return rows[0];
		},
		listTasks(filter) {
			tick();
			return log.list(filter);
		},
		taskEvents: (key) => log.events(key),
		sync,
		subscribe(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		close() {
			if (closed) return;
			for (const t of [...open.values()]) {
				stopHeartbeat(t);
				const beforeRunning = t.phase === "claimed";
				if (!t.lost && session.state === "connected") {
					// Best effort; the answer is not awaited.
					session.sendFrame({
						t: "task_release",
						leaseId: t.leaseId,
						ref: newId(),
					});
				}
				t.releasing = true;
				try {
					log.addEvent(t.key, "closed");
				} catch {
					// ignore
				}
				finishOpen(t, "closed", !beforeRunning);
				emitHandle(t, { type: "closed" });
			}
			closed = true;
			clearInterval(timer);
			unsubscribe();
			failPending(new TaskError("handle_closed", "engine closed"));
			emit({ type: "closed" });
			listeners.clear();
		},
	};
}
