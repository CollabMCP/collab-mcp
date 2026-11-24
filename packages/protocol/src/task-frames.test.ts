import { describe, expect, test } from "bun:test";
import { newId } from "./ids.ts";
import {
	TASK_HEARTBEAT_INTERVAL_MS,
	TASK_LEASE_MS,
	TaskClientFrame,
	TaskServerFrame,
} from "./task-frames.ts";
import { decodeFrame, encodeFrame } from "./transport.ts";

const DEVICE = "AAAAAAAAAAAAAAAAAAAAAA";

describe("task frames", () => {
	test("client frames round trip through canonical CBOR", () => {
		const frames = [
			{ t: "task_claim", sender: DEVICE, taskId: newId(), ref: "r1" },
			{ t: "task_heartbeat", leaseId: newId() },
			{ t: "task_event", leaseId: newId(), event: "policy_ask" },
			{ t: "task_release", leaseId: newId() },
			{ t: "task_cancel", taskId: newId() },
			{ t: "task_status_query", taskId: newId(), sender: DEVICE },
		];
		for (const frame of frames) {
			const decoded = decodeFrame(encodeFrame(frame));
			expect(TaskClientFrame.parse(decoded)).toEqual(frame as never);
		}
	});

	test("server frames round trip, including structured states", () => {
		const frames = [
			{
				t: "task_lease",
				sender: DEVICE,
				taskId: newId(),
				leaseId: newId(),
				expiresAt: 1_750_000_000_000,
			},
			{
				t: "task_status",
				sender: DEVICE,
				taskId: newId(),
				state: { status: "cancelled", wasRunning: true, outcome: "completed" },
				ref: "x",
			},
		];
		for (const frame of frames) {
			const decoded = decodeFrame(encodeFrame(frame));
			expect(TaskServerFrame.parse(decoded)).toEqual(frame as never);
		}
	});

	test("rejects unknown events, extra fields and server-only events", () => {
		const leaseId = newId();
		for (const event of ["claim", "cancel", "late_result", "lease_lost", "x"]) {
			expect(
				TaskClientFrame.safeParse({ t: "task_event", leaseId, event }).success,
			).toBe(false);
		}
		expect(
			TaskClientFrame.safeParse({
				t: "task_cancel",
				taskId: newId(),
				extra: 1,
			}).success,
		).toBe(false);
		expect(
			TaskClientFrame.safeParse({ t: "task_cancel", taskId: "nope" }).success,
		).toBe(false);
	});

	test("heartbeats fit several times into a lease", () => {
		expect(TASK_LEASE_MS).toBeGreaterThanOrEqual(
			3 * TASK_HEARTBEAT_INTERVAL_MS,
		);
	});
});
