import { describe, expect, test } from "bun:test";
import { isMessageStateAdvance, ResultAck } from "./delivery.ts";
import { ErrorCode, MAX_ERROR_MESSAGE_BYTES, ProtocolError } from "./errors.ts";
import {
	MAX_FILE_PATH_BYTES,
	MAX_FILE_PATHS,
	MAX_PROJECT_NAME_BYTES,
	MAX_REPO_REMOTE_BYTES,
	MAX_TOPIC_BYTES,
	sameTaskHints,
	TaskHints,
} from "./hints.ts";
import { newId } from "./ids.ts";
import {
	DEFAULT_OVERALL_DEADLINE_MS,
	FileTransferPayload,
	ITEM_PAYLOAD_KINDS,
	ItemData,
	ItemPayload,
	type ItemPayloadKind,
	isSupportedPayloadKind,
	MAX_ANSWER_BYTES,
	MAX_DATA_BODY_BYTES,
	MAX_DATA_TYPE_LENGTH,
	MAX_DEADLINE_MS,
	MAX_DECLINE_REASON_BYTES,
	MAX_FILE_NAME_BYTES,
	MAX_GROUP_NAME_BYTES,
	MAX_INLINE_PAYLOAD_BYTES,
	MAX_INVITE_HANDLES,
	MAX_KEY_PACKAGE_CHARS,
	MAX_MESSAGE_TEXT_BYTES,
	MAX_PROGRESS_NOTE_BYTES,
	MAX_QUESTION_BYTES,
	MAX_RECEIPT_ITEMS,
	MAX_RESULT_OUTPUT_BYTES,
	MAX_TASK_ERROR_CODE_LENGTH,
	MAX_TASK_INSTRUCTIONS_BYTES,
	MAX_TASK_TITLE_BYTES,
	REQUEST_RETENTION_MS,
	RESERVED_PAYLOAD_KINDS,
	sameItemData,
	TaskDeadlines,
	TaskRequestHeaderFields,
	type TaskRequestPayload,
	taskRequestHeaderFields,
	taskRequestMatchesHeader,
} from "./payloads.ts";

const threadId = newId();
const taskId = newId();
const itemId = newId();

const request = (extra: Record<string, unknown>) => ({
	kind: "task_request",
	taskId,
	threadId,
	title: "t",
	instructions: "i",
	deliveryClass: "durable",
	...extra,
});

const valid: Record<string, unknown> = {
	message: { kind: "message", threadId, text: "hello" },
	messageFull: {
		kind: "message",
		threadId,
		replyTo: itemId,
		text: "line 1\nline 2",
		hints: {
			projectName: "collab",
			repoRemote: "git@github.com:a/b.git",
			filePaths: ["src/a.ts"],
		},
	},
	taskRequest: request({ deliveryClass: "live_only" }),
	taskRequestFull: request({
		replyTo: itemId,
		hints: {},
		deadlines: {
			claimMs: 30_000,
			approvalMs: 1_800_000,
			overallMs: MAX_DEADLINE_MS,
		},
	}),
	taskRequestCjkInstructions: request({
		instructions: "\u4e2d".repeat(MAX_TASK_INSTRUCTIONS_BYTES / 3 - 1),
	}),
	progress: { kind: "task_progress", taskId, note: "50%" },
	inputRequest: {
		kind: "task_input_request",
		taskId,
		question: "Which branch?",
	},
	inputAnswer: { kind: "task_input_answer", taskId, answer: "main" },
	resultCompleted: {
		kind: "task_result",
		taskId,
		status: "completed",
		output: "ok",
	},
	resultFailed: { kind: "task_result", taskId, status: "failed", output: "" },
	resultFailedCode: {
		kind: "task_result",
		taskId,
		status: "failed",
		output: "tests failed",
		errorCode: "result_check_failed",
	},
	resultFilePending: {
		kind: "task_result",
		taskId,
		status: "completed",
		output: "see file",
		filePending: { name: "report.pdf", size: 5_000_000 },
	},
	declined: { kind: "task_declined", taskId },
	declinedReason: {
		kind: "task_declined",
		taskId,
		reason: "Policy denies tasks from this contact",
	},
	cancel: { kind: "task_cancel", taskId },
	messageWithData: {
		kind: "message",
		threadId,
		text: "slot proposal attached",
		data: { type: "myapp.calendar_slot", body: '{"start":1.5}' },
	},
	requestWithData: request({ data: { type: "acme.job" } }),
	progressWithData: {
		kind: "task_progress",
		taskId,
		note: "half",
		data: { type: "acme.progress", body: "0.5" },
	},
	resultWithData: {
		kind: "task_result",
		taskId,
		status: "failed",
		output: "",
		data: { type: "acme.report", body: "[]" },
	},
	receipt: { kind: "receipt", state: "delivered", itemIds: [itemId] },
	signal: { kind: "signal", data: { type: "myapp.seen" } },
	signalFull: {
		kind: "signal",
		data: { type: "myapp.seen", body: '{"id":23,"kind":"seen"}' },
		threadId,
		replyTo: itemId,
		taskId,
	},
	group_invite: {
		kind: "group_invite",
		groupId: threadId,
		groupName: "Tech",
		personId: "0123456789abcdef0123456789abcdef",
		memberCount: 3,
		byAdmin: true,
		memberHandles: ["alice@collab.example", "bob"],
	},
	group_join: {
		kind: "group_join",
		groupId: threadId,
		replyTo: itemId,
		keyPackage: "AAEC_-z9",
	},
	group_join_declined: {
		kind: "group_join",
		groupId: threadId,
		replyTo: itemId,
	},
};

const invalid: Record<string, unknown> = {
	unknownKind: { kind: "group_message", threadId, text: "x" },
	noKind: { threadId, text: "x" },
	emptyText: { kind: "message", threadId, text: "" },
	badThreadId: { kind: "message", threadId: "123", text: "x" },
	v4ThreadId: {
		kind: "message",
		threadId: "9b2b7f4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b",
		text: "x",
	},
	extraField: { kind: "message", threadId, text: "x", from: "mallory" },
	tooLongText: {
		kind: "message",
		threadId,
		text: "x".repeat(MAX_MESSAGE_TEXT_BYTES + 1),
	},
	textLoneSurrogate: { kind: "message", threadId, text: "a\ud800" },
	textEscape: { kind: "message", threadId, text: "a\u001b[2J" },
	taskNoTaskId: {
		kind: "task_request",
		threadId,
		title: "t",
		instructions: "i",
		deliveryClass: "durable",
	},
	taskNoDelivery: {
		kind: "task_request",
		taskId,
		threadId,
		title: "t",
		instructions: "i",
	},
	taskBadDelivery: request({ deliveryClass: "sometimes" }),
	taskTitleNewline: request({ title: "a\nb" }),
	taskTitleEscape: request({ title: "a\u001b[31m" }),
	taskTitleBidi: request({ title: "invoice\u202efdp.exe" }),
	taskTitleC1: request({ title: "a\u009b" }),
	taskTitleTooLong: request({ title: "t".repeat(MAX_TASK_TITLE_BYTES + 1) }),
	taskTitleTooManyBytes: request({
		title: "\u4e2d".repeat(MAX_TASK_TITLE_BYTES / 3 + 1),
	}),
	taskInstructionsTooManyBytes: request({
		instructions: "\u4e2d".repeat(MAX_TASK_INSTRUCTIONS_BYTES / 3 + 1),
	}),
	taskZeroDeadline: request({ deadlines: { claimMs: 0 } }),
	taskHugeDeadline: request({ deadlines: { overallMs: MAX_DEADLINE_MS + 1 } }),
	taskFractionalDeadline: request({ deadlines: { approvalMs: 1.5 } }),
	taskClaimAfterOverall: request({
		deadlines: { claimMs: 60_000, overallMs: 30_000 },
	}),
	progressEmpty: { kind: "task_progress", taskId, note: "" },
	inputNoTask: { kind: "task_input_request", question: "q" },
	resultBadStatus: {
		kind: "task_result",
		taskId,
		status: "running",
		output: "",
	},
	resultDeclinedStatus: {
		kind: "task_result",
		taskId,
		status: "declined",
		output: "",
	},
	resultFailedFilePending: {
		kind: "task_result",
		taskId,
		status: "failed",
		output: "",
		filePending: { name: "a", size: 1 },
	},
	resultCompletedErrorCode: {
		kind: "task_result",
		taskId,
		status: "completed",
		output: "",
		errorCode: "x",
	},
	resultBadErrorCode: {
		kind: "task_result",
		taskId,
		status: "failed",
		output: "",
		errorCode: "Tool-Error",
	},
	resultLongErrorCode: {
		kind: "task_result",
		taskId,
		status: "failed",
		output: "",
		errorCode: "e".repeat(MAX_TASK_ERROR_CODE_LENGTH + 1),
	},
	resultOutputTooManyBytes: {
		kind: "task_result",
		taskId,
		status: "completed",
		output: "\u4e2d".repeat(MAX_RESULT_OUTPUT_BYTES / 3 + 1),
	},
	resultNegativeSize: {
		kind: "task_result",
		taskId,
		status: "completed",
		output: "",
		filePending: { name: "a", size: -1 },
	},
	declinedEmptyReason: { kind: "task_declined", taskId, reason: "" },
	declinedMultilineReason: { kind: "task_declined", taskId, reason: "a\nb" },
	cancelNoTask: { kind: "task_cancel" },
	fileTransferReserved: {
		kind: "file_transfer",
		transferId: newId(),
		name: "a.bin",
		size: 10,
	},
	notObject: "message",
	nullValue: null,
};

describe("ItemPayload", () => {
	test.each(Object.entries(valid))("accepts %s", (_name, value) => {
		const r = ItemPayload.safeParse(value);
		if (!r.success) throw r.error;
	});

	test.each(Object.entries(invalid))("rejects %s", (_name, value) => {
		expect(ItemPayload.safeParse(value).success).toBe(false);
	});

	test("ITEM_PAYLOAD_KINDS lists every kind", () => {
		type Missing = Exclude<
			ItemPayloadKind,
			(typeof ITEM_PAYLOAD_KINDS)[number]
		>;
		const exhaustive: [Missing] extends [never] ? true : false = true;
		expect(exhaustive).toBe(true);
		for (const k of ITEM_PAYLOAD_KINDS) {
			expect(isSupportedPayloadKind(k)).toBe(true);
		}
	});

	test("file_transfer is reserved and not part of the v1 union", () => {
		expect(RESERVED_PAYLOAD_KINDS).toContain("file_transfer");
		expect(isSupportedPayloadKind("file_transfer")).toBe(false);
		expect(isSupportedPayloadKind("nope")).toBe(false);
		const ft = invalid.fileTransferReserved;
		expect(FileTransferPayload.safeParse(ft).success).toBe(true);
		expect(ItemPayload.safeParse(ft).success).toBe(false);
	});
});

describe("TaskDeadlines", () => {
	test("retention and defaults", () => {
		expect(REQUEST_RETENTION_MS).toBe(7 * 24 * 60 * 60 * 1000);
		expect(MAX_DEADLINE_MS).toBe(REQUEST_RETENTION_MS);
		expect(DEFAULT_OVERALL_DEADLINE_MS).toBe(REQUEST_RETENTION_MS);
	});

	test.each([
		[{}, true],
		[{ claimMs: 1000 }, true],
		[{ claimMs: 1000, overallMs: 1000 }, true],
		[{ approvalMs: 5000, overallMs: 4000 }, false],
		[{ claimMs: 5000, overallMs: 4000 }, false],
		[{ claimMs: MAX_DEADLINE_MS, approvalMs: MAX_DEADLINE_MS }, true],
		[{ claimMs: MAX_DEADLINE_MS + 1 }, false],
	])("%p -> %p", (value, ok) => {
		expect(TaskDeadlines.safeParse(value).success).toBe(ok);
	});
});

describe("task request header fields", () => {
	const payload = ItemPayload.parse(
		valid.taskRequestFull,
	) as TaskRequestPayload;

	test("extracted fields match", () => {
		const header = taskRequestHeaderFields(payload);
		expect(header).toEqual({
			taskId,
			deliveryClass: "durable",
			deadlines: payload.deadlines ?? {},
		});
		expect(taskRequestMatchesHeader(payload, header)).toBe(true);
	});

	test("absent payload deadlines equal an empty header map; the header map is mandatory", () => {
		const p = ItemPayload.parse(request({})) as TaskRequestPayload;
		expect(
			taskRequestMatchesHeader(p, {
				taskId,
				deliveryClass: "durable",
				deadlines: {},
			}),
		).toBe(true);
		expect(taskRequestHeaderFields(p)).toEqual({
			taskId,
			deliveryClass: "durable",
			deadlines: {},
		});
		expect(
			taskRequestMatchesHeader(p, { taskId, deliveryClass: "durable" }),
		).toBe(false);
		expect(
			TaskRequestHeaderFields.safeParse({ taskId, deliveryClass: "durable" })
				.success,
		).toBe(false);
	});

	test.each([
		["taskId", { taskId: newId() }],
		["deliveryClass", { deliveryClass: "live_only" }],
		["deadlines removed", { deadlines: undefined }],
		["claimMs", { deadlines: { ...payload.deadlines, claimMs: 1 } }],
		["approvalMs", { deadlines: { ...payload.deadlines, approvalMs: 1 } }],
		["overallMs", { deadlines: { ...payload.deadlines, overallMs: 1 } }],
	])("mismatch in %s is detected", (_name, change) => {
		const header = { ...taskRequestHeaderFields(payload), ...change };
		expect(taskRequestMatchesHeader(payload, header)).toBe(false);
	});
});

describe("sameTaskHints", () => {
	test("compares field by field, ignoring key order and an empty file list", () => {
		expect(
			sameTaskHints(
				{ topic: "a", projectName: "p" },
				{ projectName: "p", topic: "a" },
			),
		).toBe(true);
		expect(sameTaskHints({ topic: "a" }, { topic: "b" })).toBe(false);
		expect(sameTaskHints({ topic: "a" }, undefined)).toBe(false);
		expect(sameTaskHints({}, { filePaths: [] })).toBe(true);
		expect(
			sameTaskHints({ filePaths: ["a", "b"] }, { filePaths: ["b", "a"] }),
		).toBe(false);
		expect(sameTaskHints(undefined, undefined)).toBe(true);
	});
});

describe("TaskHints", () => {
	const paths = (n: number, len = 3) =>
		Array.from({ length: n }, (_, i) => `${i}`.padEnd(len, "x"));
	test.each([
		[{}, true],
		[{ filePaths: [] }, true],
		[{ filePaths: paths(MAX_FILE_PATHS) }, true],
		[{ filePaths: paths(MAX_FILE_PATHS + 1) }, false],
		[{ filePaths: paths(1, MAX_FILE_PATH_BYTES) }, true],
		[{ filePaths: paths(1, MAX_FILE_PATH_BYTES + 1) }, false],
		[{ filePaths: [""] }, false],
		[{ filePaths: ["src/\u200ba.ts"] }, false],
		[{ projectName: "" }, false],
		[{ projectName: "x".repeat(MAX_PROJECT_NAME_BYTES + 1) }, false],
		[{ repoRemote: "https://example.com/a.git\n" }, false],
		[{ topic: "release of the api" }, true],
		[{ topic: "x".repeat(MAX_TOPIC_BYTES) }, true],
		[{ topic: "x".repeat(MAX_TOPIC_BYTES + 1) }, false],
		[{ topic: "" }, false],
		[{ topic: "two\nlines" }, false],
		[{ topic: "bidi \u202e text" }, false],
		[{ unknown: 1 }, false],
	])("%p -> %p", (value, ok) => {
		expect(TaskHints.safeParse(value).success).toBe(ok);
	});
});

// Size of the deterministic CBOR encoding (RFC 8949) of plain JSON-like data:
// maps, arrays, text strings, unsigned integers and booleans.
function cborHead(n: number): number {
	if (n < 24) return 1;
	if (n < 0x100) return 2;
	if (n < 0x10000) return 3;
	if (n < 0x100000000) return 5;
	return 9;
}
function cborSize(v: unknown): number {
	if (typeof v === "string") {
		const n = new TextEncoder().encode(v).length;
		return cborHead(n) + n;
	}
	if (typeof v === "number") return cborHead(v);
	if (typeof v === "boolean") return 1;
	if (Array.isArray(v))
		return cborHead(v.length) + v.reduce((a, x) => a + cborSize(x), 0);
	if (typeof v === "object" && v !== null) {
		const entries = Object.entries(v);
		return (
			cborHead(entries.length) +
			entries.reduce((a, [k, x]) => a + cborSize(k) + cborSize(x), 0)
		);
	}
	throw new Error("unsupported value");
}

describe("size budget", () => {
	// Worst cases: every optional field present, every string at its byte bound
	// (ASCII, so characters = bytes), integers at their largest value.
	const s = (n: number) => "x".repeat(n);
	const hints = {
		projectName: s(MAX_PROJECT_NAME_BYTES),
		repoRemote: s(MAX_REPO_REMOTE_BYTES),
		filePaths: Array.from({ length: MAX_FILE_PATHS }, () =>
			s(MAX_FILE_PATH_BYTES),
		),
		topic: s(MAX_TOPIC_BYTES),
	};
	const data = {
		type: `${s(MAX_DATA_TYPE_LENGTH - 2)}.x`,
		body: `"${s(MAX_DATA_BODY_BYTES - 2)}"`,
	};
	const worst: Record<ItemPayloadKind, unknown> = {
		message: {
			kind: "message",
			threadId,
			replyTo: itemId,
			text: s(MAX_MESSAGE_TEXT_BYTES),
			hints,
			data,
		},
		task_request: {
			kind: "task_request",
			taskId,
			threadId,
			replyTo: itemId,
			title: s(MAX_TASK_TITLE_BYTES),
			instructions: s(MAX_TASK_INSTRUCTIONS_BYTES),
			hints,
			deliveryClass: "live_only",
			deadlines: {
				claimMs: MAX_DEADLINE_MS,
				approvalMs: MAX_DEADLINE_MS,
				overallMs: MAX_DEADLINE_MS,
			},
			data,
		},
		task_progress: {
			kind: "task_progress",
			taskId,
			note: s(MAX_PROGRESS_NOTE_BYTES),
			data,
		},
		task_input_request: {
			kind: "task_input_request",
			taskId,
			question: s(MAX_QUESTION_BYTES),
		},
		task_input_answer: {
			kind: "task_input_answer",
			taskId,
			answer: s(MAX_ANSWER_BYTES),
		},
		task_result: {
			kind: "task_result",
			taskId,
			status: "completed",
			output: s(MAX_RESULT_OUTPUT_BYTES),
			filePending: {
				name: s(MAX_FILE_NAME_BYTES),
				size: Number.MAX_SAFE_INTEGER,
			},
			data,
		},
		task_declined: {
			kind: "task_declined",
			taskId,
			reason: s(MAX_DECLINE_REASON_BYTES),
		},
		task_cancel: { kind: "task_cancel", taskId },
		receipt: {
			kind: "receipt",
			state: "delivered",
			itemIds: Array.from({ length: MAX_RECEIPT_ITEMS }, () => newId()),
		},
		signal: { kind: "signal", data, threadId, replyTo: itemId, taskId },
		group_invite: {
			kind: "group_invite",
			groupId: threadId,
			groupName: s(MAX_GROUP_NAME_BYTES),
			personId: "f".repeat(32),
			memberCount: 10_000,
			byAdmin: false,
			memberHandles: Array.from(
				{ length: MAX_INVITE_HANDLES },
				() => `${s(32)}@${s(253)}:65535`,
			),
		},
		group_join: {
			kind: "group_join",
			groupId: threadId,
			replyTo: itemId,
			keyPackage: s(MAX_KEY_PACKAGE_CHARS),
		},
	};
	const failedResult = {
		kind: "task_result",
		taskId,
		status: "failed",
		output: s(MAX_RESULT_OUTPUT_BYTES),
		errorCode: s(MAX_TASK_ERROR_CODE_LENGTH).replaceAll("x", "e"),
		data,
	};

	test.each([...Object.entries(worst), ["task_result (failed)", failedResult]])(
		"%s worst case fits MAX_INLINE_PAYLOAD_BYTES",
		(_name, value) => {
			const r = ItemPayload.safeParse(value);
			if (!r.success) throw r.error;
			expect(cborSize(value)).toBeLessThan(MAX_INLINE_PAYLOAD_BYTES);
		},
	);

	test("hints worst case is small", () => {
		expect(TaskHints.safeParse(hints).success).toBe(true);
		expect(cborSize(hints)).toBeLessThan(56 * 1024);
	});
});

describe("structured data", () => {
	const ok = (v: unknown) => ItemData.safeParse(v).success;

	test("type: namespaced lowercase segments, collab reserved", () => {
		expect(ok({ type: "myapp.seen" })).toBe(true);
		expect(ok({ type: "acme.tasks.v2_status" })).toBe(true);
		expect(ok({ type: "a-b.c-d" })).toBe(true);
		for (const type of [
			"seen",
			"Myapp.seen",
			"myapp.",
			".seen",
			"myapp..seen",
			"1x.seen",
			"myapp.seen ",
			"collab.read",
			`a.${"b".repeat(MAX_DATA_TYPE_LENGTH - 1)}`,
		]) {
			expect(ok({ type })).toBe(false);
		}
	});

	test("sameItemData compares type and body", () => {
		const data = { type: "a.b", body: '{"k":1}' };
		expect(sameItemData(data, { ...data })).toBe(true);
		expect(sameItemData(data, { type: "a.b" })).toBe(false);
		expect(sameItemData(data, undefined)).toBe(false);
		expect(sameItemData(undefined, undefined)).toBe(true);
	});

	test("body: a bounded JSON text", () => {
		const type = "myapp.seen";
		for (const body of ['{"id":23}', "[1,2.5,null]", '"x"', "true", " 0 "]) {
			expect(ok({ type, body })).toBe(true);
		}
		for (const body of [
			"",
			"{",
			"{'a':1}",
			"NaN",
			"1 2",
			"\ud800",
			`"${"x".repeat(MAX_DATA_BODY_BYTES - 1)}"`,
			`${"[".repeat(33)}${"]".repeat(33)}`,
		]) {
			expect(ok({ type, body })).toBe(false);
		}
		expect(ok({ type, body: `${"[".repeat(32)}${"]".repeat(32)}` })).toBe(true);
		expect(ok({ type, extra: 1 })).toBe(false);
	});
});

describe("receipts and errors", () => {
	test("receipt payload", () => {
		const r = (v: Record<string, unknown>) =>
			ItemPayload.safeParse({ kind: "receipt", state: "read", ...v }).success;
		expect(r({ itemIds: [itemId] })).toBe(true);
		expect(r({ itemIds: [] })).toBe(false);
		expect(r({ itemIds: [itemId, itemId] })).toBe(false);
		expect(
			r({
				itemIds: Array.from({ length: MAX_RECEIPT_ITEMS + 1 }, () => newId()),
			}),
		).toBe(false);
		expect(r({ itemIds: [itemId], state: "sent" })).toBe(false);
		expect(r({ itemIds: [itemId], threadId })).toBe(false);
	});

	test("signal payload requires data", () => {
		expect(ItemPayload.safeParse({ kind: "signal" }).success).toBe(false);
		expect(
			ItemPayload.safeParse({
				kind: "signal",
				data: { type: "myapp.seen" },
				text: "seen",
			}).success,
		).toBe(false);
	});

	test("ResultAck", () => {
		expect(ResultAck.safeParse({ taskId }).success).toBe(true);
		expect(ResultAck.safeParse({ taskId: "x" }).success).toBe(false);
	});

	test("message state only advances", () => {
		expect(isMessageStateAdvance("sent", "delivered")).toBe(true);
		expect(isMessageStateAdvance("sent", "read")).toBe(true);
		expect(isMessageStateAdvance("delivered", "read")).toBe(true);
		expect(isMessageStateAdvance("read", "delivered")).toBe(false);
		expect(isMessageStateAdvance("delivered", "delivered")).toBe(false);
	});

	test("ProtocolError", () => {
		expect(ErrorCode.options).toContain("unsupported_version");
		expect(ProtocolError.safeParse({ code: "recipient_offline" }).success).toBe(
			true,
		);
		expect(ProtocolError.safeParse({ code: "teapot" }).success).toBe(false);
		expect(
			ProtocolError.safeParse({
				code: "invalid",
				message: "x".repeat(MAX_ERROR_MESSAGE_BYTES + 1),
			}).success,
		).toBe(false);
		expect(
			ProtocolError.safeParse({ code: "invalid", message: "bad\u001b[2J" })
				.success,
		).toBe(false);
	});
});
