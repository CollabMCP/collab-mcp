import { z } from "zod";
import { DeliveryClass } from "./delivery.ts";

/*
 * Task state machine. All state and event names are lowercase snake_case
 * (A2A-aligned vocabulary). See spec/tasks.md for the full transition table.
 */

export const ACTIVE_TASK_STATUSES = [
	"submitted",
	"claimed",
	"awaiting_approval",
	"running",
	"input_required",
] as const;
export const FINAL_TASK_STATUSES = [
	"completed",
	"failed",
	"declined",
	"expired",
	"cancelled",
	"rejected",
] as const;
export const TASK_STATUSES = [
	...ACTIVE_TASK_STATUSES,
	...FINAL_TASK_STATUSES,
] as const;

export const ActiveTaskStatus = z.enum(ACTIVE_TASK_STATUSES);
export type ActiveTaskStatus = z.infer<typeof ActiveTaskStatus>;
export const FinalTaskStatus = z.enum(FINAL_TASK_STATUSES);
export type FinalTaskStatus = z.infer<typeof FinalTaskStatus>;
export const TaskStatus = z.enum(TASK_STATUSES);
export type TaskStatus = z.infer<typeof TaskStatus>;

/** error: the executing agent reported failure. lost: the execution lease was lost. */
export const FailureReason = z.enum(["error", "lost"]);
export type FailureReason = z.infer<typeof FailureReason>;

/** Which deadline expired the task. */
export const ExpiryReason = z.enum([
	"claim_timeout",
	"approval_timeout",
	"overall_timeout",
]);
export type ExpiryReason = z.infer<typeof ExpiryReason>;

/** Outcome of a result that arrived after the task was cancelled or timed out while running. */
export const LateOutcome = z.enum(["completed", "failed"]);
export type LateOutcome = z.infer<typeof LateOutcome>;

const ExpiredTaskState = z.discriminatedUnion("wasRunning", [
	z.strictObject({
		status: z.literal("expired"),
		reason: ExpiryReason,
		wasRunning: z.literal(false),
	}),
	z.strictObject({
		status: z.literal("expired"),
		reason: z.literal("overall_timeout"),
		wasRunning: z.literal(true),
		outcome: LateOutcome.optional(),
	}),
]);

/**
 * Why a task was cancelled when the sender did not cancel it (raised by the
 * server): `device_revoked`, the sender or recipient device was revoked;
 * `account_deleted`, the account of the sender or recipient device was deleted;
 * `contact_removed`, one of the two devices removed the other as a contact.
 */
export const CancelReason = z.enum([
	"device_revoked",
	"account_deleted",
	"contact_removed",
]);
export type CancelReason = z.infer<typeof CancelReason>;

const CancelledTaskState = z.discriminatedUnion("wasRunning", [
	z.strictObject({
		status: z.literal("cancelled"),
		wasRunning: z.literal(false),
		reason: CancelReason.optional(),
	}),
	z.strictObject({
		status: z.literal("cancelled"),
		wasRunning: z.literal(true),
		reason: CancelReason.optional(),
		outcome: LateOutcome.optional(),
	}),
]);

/**
 * Task state. `failed` carries a reason; `expired` carries the deadline that
 * passed; `cancelled` carries a reason only when the server cancelled it
 * (`CancelReason`). `expired` and `cancelled` record whether the task was
 * running (running or input_required) at that moment and, once a late result
 * has been accepted, its outcome (see acceptsLateResult).
 */
export const TaskState = z.discriminatedUnion("status", [
	z.strictObject({
		status: z.enum([
			"submitted",
			"claimed",
			"awaiting_approval",
			"running",
			"input_required",
			"completed",
			"declined",
			"rejected",
		]),
	}),
	z.strictObject({ status: z.literal("failed"), reason: FailureReason }),
	ExpiredTaskState,
	CancelledTaskState,
]);
export type TaskState = z.infer<typeof TaskState>;

/** A final state ended while running, which may record the outcome of a late result. */
export type LateResultTaskState = Extract<TaskState, { wasRunning: true }>;

export const TASK_EVENT_TYPES = [
	"submit",
	"claim",
	"claim_timeout",
	"lease_lost",
	"policy_allow",
	"policy_ask",
	"policy_deny",
	"approve",
	"decline",
	"approval_timeout",
	"request_input",
	"provide_input",
	"complete",
	"fail",
	"cancel",
	"overall_timeout",
	"device_revoked",
	"account_deleted",
	"contact_removed",
	"late_result",
] as const;
export type TaskEventType = (typeof TASK_EVENT_TYPES)[number];

/** Events that move an active task: the keys of TASK_TRANSITIONS. */
export type TableTaskEventType = Exclude<
	TaskEventType,
	"submit" | "late_result"
>;

const simpleEvent = <T extends TableTaskEventType>(type: T) =>
	z.strictObject({ type: z.literal(type) });

export const TaskEvent = z.discriminatedUnion("type", [
	z.strictObject({
		type: z.literal("submit"),
		deliveryClass: DeliveryClass,
		/** Whether at least one recipient instance is online at submit time. */
		recipientOnline: z.boolean(),
	}),
	simpleEvent("claim"),
	simpleEvent("claim_timeout"),
	simpleEvent("lease_lost"),
	simpleEvent("policy_allow"),
	simpleEvent("policy_ask"),
	simpleEvent("policy_deny"),
	simpleEvent("approve"),
	simpleEvent("decline"),
	simpleEvent("approval_timeout"),
	simpleEvent("request_input"),
	simpleEvent("provide_input"),
	simpleEvent("complete"),
	simpleEvent("fail"),
	simpleEvent("cancel"),
	simpleEvent("overall_timeout"),
	simpleEvent("device_revoked"),
	simpleEvent("account_deleted"),
	simpleEvent("contact_removed"),
	z.strictObject({ type: z.literal("late_result"), outcome: LateOutcome }),
]);
export type TaskEvent = z.infer<typeof TaskEvent>;

export function isFinal(state: TaskState | TaskStatus): boolean {
	const status = typeof state === "string" ? state : state.status;
	return (FINAL_TASK_STATUSES as readonly string[]).includes(status);
}

export function isActive(state: TaskState | TaskStatus): boolean {
	const status = typeof state === "string" ? state : state.status;
	return (ACTIVE_TASK_STATUSES as readonly string[]).includes(status);
}

/**
 * True if a late task result can still be recorded: the task was cancelled or
 * hit the overall deadline while running or input_required, and no late
 * outcome has been recorded yet. The task stays final either way. A task
 * cancelled by the server (device revoked, account deleted, contact removed)
 * takes no late result (the two devices can no longer exchange items).
 */
export function acceptsLateResult(
	state: TaskState,
): state is LateResultTaskState {
	if (state.status === "cancelled" && state.reason !== undefined) return false;
	return (
		(state.status === "cancelled" || state.status === "expired") &&
		state.wasRunning &&
		state.outcome === undefined
	);
}

/**
 * Transitions for every table event, keyed by active status. Anything not
 * listed is forbidden. `cancel`, `overall_timeout` and the server cancellations
 * (`device_revoked`, `account_deleted`, `contact_removed`) apply to every
 * active status.
 */
export const TASK_TRANSITIONS: Readonly<
	Record<
		ActiveTaskStatus,
		Readonly<Partial<Record<TableTaskEventType, TaskState>>>
	>
> = {
	submitted: {
		claim: { status: "claimed" },
		claim_timeout: {
			status: "expired",
			reason: "claim_timeout",
			wasRunning: false,
		},
		cancel: { status: "cancelled", wasRunning: false },
		overall_timeout: {
			status: "expired",
			reason: "overall_timeout",
			wasRunning: false,
		},
		device_revoked: {
			status: "cancelled",
			wasRunning: false,
			reason: "device_revoked",
		},
		account_deleted: {
			status: "cancelled",
			wasRunning: false,
			reason: "account_deleted",
		},
		contact_removed: {
			status: "cancelled",
			wasRunning: false,
			reason: "contact_removed",
		},
	},
	claimed: {
		lease_lost: { status: "submitted" },
		policy_allow: { status: "running" },
		policy_ask: { status: "awaiting_approval" },
		policy_deny: { status: "declined" },
		cancel: { status: "cancelled", wasRunning: false },
		overall_timeout: {
			status: "expired",
			reason: "overall_timeout",
			wasRunning: false,
		},
		device_revoked: {
			status: "cancelled",
			wasRunning: false,
			reason: "device_revoked",
		},
		account_deleted: {
			status: "cancelled",
			wasRunning: false,
			reason: "account_deleted",
		},
		contact_removed: {
			status: "cancelled",
			wasRunning: false,
			reason: "contact_removed",
		},
	},
	awaiting_approval: {
		lease_lost: { status: "submitted" },
		approve: { status: "running" },
		decline: { status: "declined" },
		approval_timeout: {
			status: "expired",
			reason: "approval_timeout",
			wasRunning: false,
		},
		cancel: { status: "cancelled", wasRunning: false },
		overall_timeout: {
			status: "expired",
			reason: "overall_timeout",
			wasRunning: false,
		},
		device_revoked: {
			status: "cancelled",
			wasRunning: false,
			reason: "device_revoked",
		},
		account_deleted: {
			status: "cancelled",
			wasRunning: false,
			reason: "account_deleted",
		},
		contact_removed: {
			status: "cancelled",
			wasRunning: false,
			reason: "contact_removed",
		},
	},
	running: {
		request_input: { status: "input_required" },
		complete: { status: "completed" },
		fail: { status: "failed", reason: "error" },
		lease_lost: { status: "failed", reason: "lost" },
		cancel: { status: "cancelled", wasRunning: true },
		overall_timeout: {
			status: "expired",
			reason: "overall_timeout",
			wasRunning: true,
		},
		device_revoked: {
			status: "cancelled",
			wasRunning: true,
			reason: "device_revoked",
		},
		account_deleted: {
			status: "cancelled",
			wasRunning: true,
			reason: "account_deleted",
		},
		contact_removed: {
			status: "cancelled",
			wasRunning: true,
			reason: "contact_removed",
		},
	},
	input_required: {
		provide_input: { status: "running" },
		fail: { status: "failed", reason: "error" },
		lease_lost: { status: "failed", reason: "lost" },
		cancel: { status: "cancelled", wasRunning: true },
		overall_timeout: {
			status: "expired",
			reason: "overall_timeout",
			wasRunning: true,
		},
		device_revoked: {
			status: "cancelled",
			wasRunning: true,
			reason: "device_revoked",
		},
		account_deleted: {
			status: "cancelled",
			wasRunning: true,
			reason: "account_deleted",
		},
		contact_removed: {
			status: "cancelled",
			wasRunning: true,
			reason: "contact_removed",
		},
	},
};

export type TransitionError = { code: "invalid_transition"; message: string };
export type TransitionResult =
	| {
			ok: true;
			state: TaskState;
			/** Set on a duplicate `submit`: `state` is the existing state, unchanged. */
			duplicate?: true;
	  }
	| { ok: false; error: TransitionError };

function invalid(from: TaskState | null, event: TaskEvent): TransitionResult {
	const fromName = from === null ? "(none)" : from.status;
	return {
		ok: false,
		error: {
			code: "invalid_transition",
			message: `event ${event.type} is not allowed in state ${fromName}`,
		},
	};
}

/**
 * Pure task state transition. `state` is null for a task that does not exist
 * yet; only `submit` is accepted then. A `submit` for an existing task is a
 * duplicate and idempotent: it returns the unchanged state with
 * `duplicate: true`. Final states accept no events, except `late_result` on a
 * state for which acceptsLateResult is true: the status stays the same and the
 * outcome is recorded in the state.
 */
export function transitionTask(
	state: TaskState | null,
	event: TaskEvent,
): TransitionResult {
	if (state === null) {
		if (event.type !== "submit") return invalid(state, event);
		if (event.deliveryClass === "live_only" && !event.recipientOnline) {
			return { ok: true, state: { status: "rejected" } };
		}
		return { ok: true, state: { status: "submitted" } };
	}
	if (event.type === "submit") {
		return { ok: true, state: { ...state }, duplicate: true };
	}
	if (event.type === "late_result") {
		if (!acceptsLateResult(state)) return invalid(state, event);
		return { ok: true, state: { ...state, outcome: event.outcome } };
	}
	if (isFinal(state)) return invalid(state, event);
	const next = TASK_TRANSITIONS[state.status as ActiveTaskStatus][event.type];
	if (next === undefined) return invalid(state, event);
	return { ok: true, state: { ...next } };
}
