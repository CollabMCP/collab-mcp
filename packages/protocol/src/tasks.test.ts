import { describe, expect, test } from "bun:test";
import {
	ACTIVE_TASK_STATUSES,
	acceptsLateResult,
	FINAL_TASK_STATUSES,
	isActive,
	isFinal,
	TASK_EVENT_TYPES,
	TASK_STATUSES,
	type TableTaskEventType,
	TaskEvent,
	type TaskEventType,
	TaskState,
	type TaskStatus,
	transitionTask,
} from "./tasks.ts";

const TABLE_EVENTS = TASK_EVENT_TYPES.filter(
	(t): t is TableTaskEventType => t !== "submit" && t !== "late_result",
);

// Allowed transitions, written out independently of TASK_TRANSITIONS.
// Every (status, table event) pair not listed here must be rejected.
const ALLOWED: ReadonlyArray<[TaskStatus, TableTaskEventType, TaskState]> = [
	["submitted", "claim", { status: "claimed" }],
	[
		"submitted",
		"claim_timeout",
		{ status: "expired", reason: "claim_timeout", wasRunning: false },
	],
	["submitted", "cancel", { status: "cancelled", wasRunning: false }],
	[
		"submitted",
		"overall_timeout",
		{ status: "expired", reason: "overall_timeout", wasRunning: false },
	],
	[
		"submitted",
		"device_revoked",
		{ status: "cancelled", wasRunning: false, reason: "device_revoked" },
	],
	[
		"submitted",
		"account_deleted",
		{ status: "cancelled", wasRunning: false, reason: "account_deleted" },
	],
	[
		"submitted",
		"contact_removed",
		{ status: "cancelled", wasRunning: false, reason: "contact_removed" },
	],

	["claimed", "lease_lost", { status: "submitted" }],
	["claimed", "policy_allow", { status: "running" }],
	["claimed", "policy_ask", { status: "awaiting_approval" }],
	["claimed", "policy_deny", { status: "declined" }],
	["claimed", "cancel", { status: "cancelled", wasRunning: false }],
	[
		"claimed",
		"overall_timeout",
		{ status: "expired", reason: "overall_timeout", wasRunning: false },
	],
	[
		"claimed",
		"device_revoked",
		{ status: "cancelled", wasRunning: false, reason: "device_revoked" },
	],
	[
		"claimed",
		"account_deleted",
		{ status: "cancelled", wasRunning: false, reason: "account_deleted" },
	],
	[
		"claimed",
		"contact_removed",
		{ status: "cancelled", wasRunning: false, reason: "contact_removed" },
	],

	["awaiting_approval", "lease_lost", { status: "submitted" }],
	["awaiting_approval", "approve", { status: "running" }],
	["awaiting_approval", "decline", { status: "declined" }],
	[
		"awaiting_approval",
		"approval_timeout",
		{ status: "expired", reason: "approval_timeout", wasRunning: false },
	],
	["awaiting_approval", "cancel", { status: "cancelled", wasRunning: false }],
	[
		"awaiting_approval",
		"overall_timeout",
		{ status: "expired", reason: "overall_timeout", wasRunning: false },
	],
	[
		"awaiting_approval",
		"device_revoked",
		{ status: "cancelled", wasRunning: false, reason: "device_revoked" },
	],
	[
		"awaiting_approval",
		"account_deleted",
		{ status: "cancelled", wasRunning: false, reason: "account_deleted" },
	],
	[
		"awaiting_approval",
		"contact_removed",
		{ status: "cancelled", wasRunning: false, reason: "contact_removed" },
	],

	["running", "request_input", { status: "input_required" }],
	["running", "complete", { status: "completed" }],
	["running", "fail", { status: "failed", reason: "error" }],
	["running", "lease_lost", { status: "failed", reason: "lost" }],
	["running", "cancel", { status: "cancelled", wasRunning: true }],
	[
		"running",
		"overall_timeout",
		{ status: "expired", reason: "overall_timeout", wasRunning: true },
	],
	[
		"running",
		"device_revoked",
		{ status: "cancelled", wasRunning: true, reason: "device_revoked" },
	],
	[
		"running",
		"account_deleted",
		{ status: "cancelled", wasRunning: true, reason: "account_deleted" },
	],
	[
		"running",
		"contact_removed",
		{ status: "cancelled", wasRunning: true, reason: "contact_removed" },
	],

	["input_required", "provide_input", { status: "running" }],
	["input_required", "fail", { status: "failed", reason: "error" }],
	["input_required", "lease_lost", { status: "failed", reason: "lost" }],
	["input_required", "cancel", { status: "cancelled", wasRunning: true }],
	[
		"input_required",
		"overall_timeout",
		{ status: "expired", reason: "overall_timeout", wasRunning: true },
	],
	[
		"input_required",
		"device_revoked",
		{ status: "cancelled", wasRunning: true, reason: "device_revoked" },
	],
	[
		"input_required",
		"account_deleted",
		{ status: "cancelled", wasRunning: true, reason: "account_deleted" },
	],
	[
		"input_required",
		"contact_removed",
		{ status: "cancelled", wasRunning: true, reason: "contact_removed" },
	],
];

/** Every valid state value (all variants of the final states). */
const ALL_STATES: TaskState[] = [
	...ACTIVE_TASK_STATUSES.map((status) => ({ status })),
	{ status: "completed" },
	{ status: "declined" },
	{ status: "rejected" },
	{ status: "failed", reason: "error" },
	{ status: "failed", reason: "lost" },
	{ status: "expired", reason: "claim_timeout", wasRunning: false },
	{ status: "expired", reason: "approval_timeout", wasRunning: false },
	{ status: "expired", reason: "overall_timeout", wasRunning: false },
	{ status: "expired", reason: "overall_timeout", wasRunning: true },
	{
		status: "expired",
		reason: "overall_timeout",
		wasRunning: true,
		outcome: "completed",
	},
	{ status: "cancelled", wasRunning: false },
	{ status: "cancelled", wasRunning: true },
	{ status: "cancelled", wasRunning: true, outcome: "failed" },
	{ status: "cancelled", wasRunning: false, reason: "device_revoked" },
	{ status: "cancelled", wasRunning: true, reason: "device_revoked" },
	{ status: "cancelled", wasRunning: false, reason: "account_deleted" },
	{ status: "cancelled", wasRunning: true, reason: "contact_removed" },
];

function stateOf(status: TaskStatus): TaskState {
	switch (status) {
		case "failed":
			return { status, reason: "error" };
		case "expired":
			return { status, reason: "claim_timeout", wasRunning: false };
		case "cancelled":
			return { status, wasRunning: false };
		default:
			return { status };
	}
}

function eventOf(type: TaskEventType): TaskEvent {
	if (type === "submit")
		return { type, deliveryClass: "durable", recipientOnline: true };
	if (type === "late_result") return { type, outcome: "completed" };
	return { type };
}

describe("transitionTask: submit", () => {
	test.each([
		["durable", true, "submitted"],
		["durable", false, "submitted"],
		["live_only", true, "submitted"],
		["live_only", false, "rejected"],
	] as const)(
		"%s, recipientOnline=%p -> %s",
		(deliveryClass, recipientOnline, expected) => {
			const r = transitionTask(null, {
				type: "submit",
				deliveryClass,
				recipientOnline,
			});
			expect(r).toEqual({ ok: true, state: { status: expected } });
		},
	);

	test.each(TASK_EVENT_TYPES.filter((t) => t !== "submit"))(
		"no state + %s is rejected",
		(type) => {
			const r = transitionTask(null, eventOf(type));
			expect(r.ok).toBe(false);
		},
	);

	test.each(ALL_STATES.map((s) => [JSON.stringify(s), s] as const))(
		"duplicate submit in %s is idempotent",
		(_name, state) => {
			const r = transitionTask(state, eventOf("submit"));
			expect(r).toEqual({ ok: true, state, duplicate: true });
			if (r.ok) expect(r.state).not.toBe(state);
		},
	);

	test("duplicate live_only submit with no recipient online keeps the state", () => {
		const r = transitionTask(
			{ status: "running" },
			{ type: "submit", deliveryClass: "live_only", recipientOnline: false },
		);
		expect(r).toEqual({
			ok: true,
			state: { status: "running" },
			duplicate: true,
		});
	});
});

describe("transitionTask: allowed", () => {
	test.each(ALLOWED.map(([s, e, n]) => [s, e, n.status, n] as const))(
		"%s + %s -> %s",
		(status, type, _name, expected) => {
			const r = transitionTask(stateOf(status), eventOf(type));
			expect(r).toEqual({ ok: true, state: expected });
		},
	);
});

describe("transitionTask: forbidden", () => {
	const allowed = new Set(ALLOWED.map(([s, e]) => `${s}/${e}`));
	const forbidden: [TaskStatus, TableTaskEventType][] = [];
	for (const s of TASK_STATUSES) {
		for (const e of TABLE_EVENTS) {
			if (!allowed.has(`${s}/${e}`)) forbidden.push([s, e]);
		}
	}

	test("covers every remaining pair", () => {
		expect(forbidden.length + ALLOWED.length).toBe(
			TASK_STATUSES.length * TABLE_EVENTS.length,
		);
	});

	test.each(forbidden)("%s + %s is rejected", (status, type) => {
		const r = transitionTask(stateOf(status), eventOf(type));
		expect(r.ok).toBe(false);
		if (!r.ok) {
			expect(r.error.code).toBe("invalid_transition");
			expect(r.error.message).toContain(type);
		}
	});
});

describe("transitionTask: late results", () => {
	const eligible: TaskState[] = [
		{ status: "cancelled", wasRunning: true },
		{ status: "expired", reason: "overall_timeout", wasRunning: true },
	];

	test.each(ALL_STATES.map((s) => [JSON.stringify(s), s] as const))(
		"acceptsLateResult(%s)",
		(_name, state) => {
			const expected = eligible.some(
				(e) => JSON.stringify(e) === JSON.stringify(state),
			);
			expect(acceptsLateResult(state)).toBe(expected);
			for (const outcome of ["completed", "failed"] as const) {
				const r = transitionTask(state, { type: "late_result", outcome });
				if (expected) {
					expect(r).toEqual({
						ok: true,
						state: { ...state, outcome } as TaskState,
					});
				} else {
					expect(r.ok).toBe(false);
				}
			}
		},
	);

	test("cancel while running, then a late completion is recorded once", () => {
		let r = transitionTask({ status: "running" }, { type: "cancel" });
		if (!r.ok) throw new Error(r.error.message);
		expect(isFinal(r.state)).toBe(true);
		r = transitionTask(r.state, { type: "late_result", outcome: "completed" });
		expect(r).toEqual({
			ok: true,
			state: { status: "cancelled", wasRunning: true, outcome: "completed" },
		});
		if (!r.ok) return;
		expect(isFinal(r.state)).toBe(true);
		expect(
			transitionTask(r.state, { type: "late_result", outcome: "failed" }).ok,
		).toBe(false);
		expect(transitionTask(r.state, { type: "complete" }).ok).toBe(false);
	});

	test("overall timeout in input_required keeps a late failure", () => {
		const r = transitionTask(
			{ status: "input_required" },
			{ type: "overall_timeout" },
		);
		if (!r.ok) throw new Error(r.error.message);
		expect(
			transitionTask(r.state, { type: "late_result", outcome: "failed" }),
		).toEqual({
			ok: true,
			state: {
				status: "expired",
				reason: "overall_timeout",
				wasRunning: true,
				outcome: "failed",
			},
		});
	});
});

describe("transitionTask: rules", () => {
	test("final states accept no table events", () => {
		for (const s of ALL_STATES.filter((s) => isFinal(s))) {
			for (const e of TABLE_EVENTS) {
				expect(transitionTask(s, eventOf(e)).ok).toBe(false);
			}
		}
	});

	test("cancel and overall_timeout work from every active state", () => {
		for (const s of ACTIVE_TASK_STATUSES) {
			const wasRunning = s === "running" || s === "input_required";
			expect(transitionTask(stateOf(s), eventOf("cancel"))).toEqual({
				ok: true,
				state: { status: "cancelled", wasRunning },
			});
			expect(transitionTask(stateOf(s), eventOf("overall_timeout"))).toEqual({
				ok: true,
				state: { status: "expired", reason: "overall_timeout", wasRunning },
			});
		}
	});

	test("lease lost after running started is never retried", () => {
		for (const s of ["running", "input_required"] as const) {
			const r = transitionTask(stateOf(s), eventOf("lease_lost"));
			expect(r).toEqual({
				ok: true,
				state: { status: "failed", reason: "lost" },
			});
		}
	});

	test("returned state is a fresh object", () => {
		const a = transitionTask({ status: "submitted" }, { type: "claim" });
		const b = transitionTask({ status: "submitted" }, { type: "claim" });
		expect(a.ok && b.ok && a.state !== b.state).toBe(true);
	});

	test("every produced and listed state is valid", () => {
		for (const [, , next] of ALLOWED) {
			expect(TaskState.safeParse(next).success).toBe(true);
		}
		for (const s of ALL_STATES) {
			expect(TaskState.safeParse(s).success).toBe(true);
		}
	});

	test("full happy path", () => {
		const events: TaskEvent[] = [
			{ type: "claim" },
			{ type: "policy_ask" },
			{ type: "approve" },
			{ type: "request_input" },
			{ type: "provide_input" },
			{ type: "complete" },
		];
		let state: TaskState | null = null;
		const r0 = transitionTask(state, {
			type: "submit",
			deliveryClass: "live_only",
			recipientOnline: true,
		});
		if (!r0.ok) throw new Error("submit failed");
		state = r0.state;
		for (const e of events) {
			const r = transitionTask(state, e);
			if (!r.ok) throw new Error(r.error.message);
			state = r.state;
		}
		expect(state).toEqual({ status: "completed" });
	});
});

describe("isFinal / isActive", () => {
	test.each([...TASK_STATUSES])("%s", (status) => {
		const final = (FINAL_TASK_STATUSES as readonly string[]).includes(status);
		expect(isFinal(status)).toBe(final);
		expect(isFinal(stateOf(status))).toBe(final);
		expect(isActive(status)).toBe(!final);
	});
});

describe("schemas", () => {
	test("TaskState", () => {
		expect(TaskState.safeParse({ status: "running" }).success).toBe(true);
		expect(
			TaskState.safeParse({ status: "failed", reason: "lost" }).success,
		).toBe(true);
		expect(TaskState.safeParse({ status: "failed" }).success).toBe(false);
		expect(
			TaskState.safeParse({ status: "running", reason: "lost" }).success,
		).toBe(false);
		expect(TaskState.safeParse({ status: "RUNNING" }).success).toBe(false);
		expect(TaskState.safeParse({ status: "unknown" }).success).toBe(false);
		// expired and cancelled need their fields
		expect(TaskState.safeParse({ status: "expired" }).success).toBe(false);
		expect(TaskState.safeParse({ status: "cancelled" }).success).toBe(false);
		// only an overall timeout can happen while running
		expect(
			TaskState.safeParse({
				status: "expired",
				reason: "claim_timeout",
				wasRunning: true,
			}).success,
		).toBe(false);
		// a late outcome only exists for a task that was running
		expect(
			TaskState.safeParse({
				status: "cancelled",
				wasRunning: false,
				outcome: "completed",
			}).success,
		).toBe(false);
	});

	test("TaskEvent", () => {
		for (const e of TASK_EVENT_TYPES) {
			expect(TaskEvent.safeParse(eventOf(e)).success).toBe(true);
		}
		expect(TaskEvent.safeParse({ type: "submit" }).success).toBe(false);
		expect(TaskEvent.safeParse({ type: "late_result" }).success).toBe(false);
		expect(
			TaskEvent.safeParse({ type: "late_result", outcome: "cancelled" })
				.success,
		).toBe(false);
		expect(TaskEvent.safeParse({ type: "claim", extra: 1 }).success).toBe(
			false,
		);
		expect(TaskEvent.safeParse({ type: "retry" }).success).toBe(false);
		expect(
			TaskState.safeParse({
				status: "cancelled",
				wasRunning: true,
				reason: "user",
			}).success,
		).toBe(false);
	});
});
