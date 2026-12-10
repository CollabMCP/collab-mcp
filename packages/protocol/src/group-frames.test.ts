import { describe, expect, test } from "bun:test";
import { decodeCanonical, encodeCanonical } from "./cbor.ts";
import {
	GroupClientFrame,
	GroupConnectInvite,
	GroupConnectJoin,
	GroupDevicesResponse,
	GroupInfoResponse,
	GroupItemFrame,
	GroupPayload,
	GroupServerFrame,
	MAX_COMMIT_BYTES,
	MAX_GROUP_INFO_BYTES,
	MAX_MLS_MESSAGE_BYTES,
	MAX_WELCOME_BYTES,
} from "./group-frames.ts";
import { newId } from "./ids.ts";
import { MAX_MESSAGE_TEXT_BYTES } from "./payloads.ts";
import { MAX_FRAME_BYTES } from "./transport.ts";

const groupId = newId();
const sender = "AAAAAAAAAAAAAAAAAAAAAA";
const bytes = new Uint8Array([1, 2, 3]);

describe("group frames", () => {
	test("client frames", () => {
		for (const f of [
			{ t: "group_create", groupId, groupInfo: bytes, ref: "r1" },
			{
				t: "group_commit",
				groupId,
				epoch: 3,
				commit: bytes,
				groupInfo: bytes,
				ref: "r2",
			},
			{
				t: "group_commit",
				groupId,
				epoch: 0,
				commit: bytes,
				groupInfo: bytes,
				welcome: bytes,
				ref: "r3",
			},
			{ t: "group_proposal", groupId, epoch: 1, proposal: bytes, ref: "r4" },
			{
				t: "group_send",
				groupId,
				epoch: 1,
				itemId: newId(),
				message: bytes,
				ref: "r5",
			},
			{ t: "group_commit_failed", groupId, epoch: 2 },
		]) {
			expect(GroupClientFrame.safeParse(f).success).toBe(true);
		}
		expect(
			GroupClientFrame.safeParse({
				t: "group_send",
				groupId,
				epoch: -1,
				message: bytes,
				ref: "r",
			}).success,
		).toBe(false);
		expect(
			GroupClientFrame.safeParse({
				t: "group_send",
				groupId,
				epoch: 1,
				message: new Uint8Array(0),
				ref: "r",
			}).success,
		).toBe(false);
		expect(
			GroupClientFrame.safeParse({
				t: "group_create",
				groupId: "x",
				groupInfo: bytes,
				ref: "r",
			}).success,
		).toBe(false);
		expect(
			GroupClientFrame.safeParse({
				t: "group_ack",
				groupId,
				itemId: newId(),
				extra: 1,
			}).success,
		).toBe(false);
	});

	test("items: data, count and committer match the kind", () => {
		const base = {
			t: "group_item",
			groupId,
			itemId: newId(),
			epoch: 1,
			sender,
			createdMs: 5,
		};
		const ok = (f: object) => GroupItemFrame.safeParse(f).success;
		expect(
			ok({ ...base, kind: "message", data: bytes, messageId: newId() }),
		).toBe(true);
		expect(ok({ ...base, kind: "message", data: bytes })).toBe(false);
		expect(ok({ ...base, kind: "message" })).toBe(false);
		expect(ok({ ...base, kind: "gap", count: 3 })).toBe(true);
		expect(ok({ ...base, kind: "gap", count: 3, data: bytes })).toBe(false);
		expect(ok({ ...base, kind: "gap" })).toBe(false);
		expect(ok({ ...base, kind: "commit_failed", committer: sender })).toBe(
			true,
		);
		expect(ok({ ...base, kind: "commit_failed" })).toBe(false);
		expect(ok({ ...base, kind: "commit", data: bytes, count: 1 })).toBe(false);
		expect(
			GroupServerFrame.safeParse({
				t: "group_accepted",
				ref: "r",
				groupId,
				epoch: 4,
			}).success,
		).toBe(true);
	});
});

describe("group payloads (inside MLS application messages)", () => {
	test("round trip through deterministic CBOR; strict", () => {
		const samples = [
			{
				kind: "message",
				itemId: newId(),
				threadId: newId(),
				text: "hi",
				hints: { topic: "release" },
			},
			{ kind: "group_name", name: "Tech" },
			{
				kind: "add_request",
				keyPackage: "AAEC",
				personId: "f".repeat(32),
				handle: "carol",
			},
		];
		for (const p of samples) {
			const parsed = GroupPayload.parse(p);
			expect(
				GroupPayload.parse(decodeCanonical(encodeCanonical(parsed))),
			).toEqual(parsed);
		}
		expect(
			GroupPayload.safeParse({ kind: "group_name", name: "a\nb" }).success,
		).toBe(false);
		expect(
			GroupPayload.safeParse({
				kind: "message",
				threadId: newId(),
				text: "x",
				extra: 1,
			}).success,
		).toBe(false);
		expect(GroupPayload.safeParse({ kind: "task_request" }).success).toBe(
			false,
		);
		expect(
			GroupPayload.safeParse({
				kind: "add_request",
				keyPackage: "a b",
				personId: "f".repeat(32),
			}).success,
		).toBe(false);
	});
});

describe("group sizes and responses", () => {
	test("a full commit frame fits one frame", () => {
		expect(
			MAX_COMMIT_BYTES + MAX_GROUP_INFO_BYTES + MAX_WELCOME_BYTES + 4096,
		).toBeLessThan(MAX_FRAME_BYTES);
		const big = (n: number) => new Uint8Array(n);
		const f = {
			t: "group_commit",
			groupId,
			epoch: 1,
			commit: big(MAX_COMMIT_BYTES),
			groupInfo: big(MAX_GROUP_INFO_BYTES),
			welcome: big(MAX_WELCOME_BYTES),
			ref: "r",
		};
		expect(GroupClientFrame.safeParse(f).success).toBe(true);
		expect(
			GroupClientFrame.safeParse({ ...f, welcome: big(MAX_WELCOME_BYTES + 1) })
				.success,
		).toBe(false);
	});
	test("a worst-case group message fits an inline payload with MLS framing", () => {
		const p = {
			kind: "message",
			itemId: newId(),
			threadId: newId(),
			replyTo: newId(),
			text: "x".repeat(MAX_MESSAGE_TEXT_BYTES),
		};
		// MLS PrivateMessage framing and padding to 256 bytes add well under 16 KiB.
		expect(
			encodeCanonical(GroupPayload.parse(p)).length + 16 * 1024,
		).toBeLessThan(MAX_MLS_MESSAGE_BYTES);
	});
	test("responses reject bad input", () => {
		expect(
			GroupInfoResponse.safeParse({ groupId, epoch: 1, groupInfo: "AAEC" })
				.success,
		).toBe(true);
		expect(
			GroupInfoResponse.safeParse({ groupId, epoch: 1, groupInfo: "AA EC" })
				.success,
		).toBe(false);
		expect(
			GroupDevicesResponse.safeParse({
				groupId,
				epoch: 1,
				devices: [{ deviceId: sender, handle: "bob@host", revoked: false }],
			}).success,
		).toBe(true);
		expect(
			GroupDevicesResponse.safeParse({
				groupId,
				epoch: 1,
				devices: [{ deviceId: sender, handle: "Bob Smith", revoked: false }],
			}).success,
		).toBe(false);
	});
	test("connect window data", () => {
		expect(
			GroupConnectInvite.safeParse({
				groupId,
				groupName: "Tech",
				personId: "f".repeat(32),
				memberCount: 2,
				memberHandles: ["alice"],
			}).success,
		).toBe(true);
		expect(
			GroupConnectJoin.safeParse({ groupId, keyPackage: new Uint8Array(4) })
				.success,
		).toBe(true);
	});
});
