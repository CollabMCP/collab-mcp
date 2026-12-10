import { z } from "zod";
import { DeliveryClass } from "./delivery.ts";
import { TaskHints } from "./hints.ts";
import { ItemId, TaskId, ThreadId, UuidV7 } from "./ids.ts";
import { jsonText, longText, singleLine } from "./text.ts";

/**
 * Maximum size of the plaintext deterministic CBOR encoding of one item
 * payload (1 MiB). Envelope and AEAD overhead are budgeted separately. Every
 * payload kind's worst case under the field bounds below stays under this
 * limit (see spec/tasks.md "Size limits").
 */
export const MAX_INLINE_PAYLOAD_BYTES = 1_048_576;

// Field bounds in UTF-8 bytes.
export const MAX_MESSAGE_TEXT_BYTES = 786_432;
export const MAX_TASK_TITLE_BYTES = 512;
export const MAX_TASK_INSTRUCTIONS_BYTES = 786_432;
export const MAX_PROGRESS_NOTE_BYTES = 16_384;
export const MAX_QUESTION_BYTES = 65_536;
export const MAX_ANSWER_BYTES = 65_536;
/** A result whose output does not fit must be returned with `filePending`. */
export const MAX_RESULT_OUTPUT_BYTES = 786_432;
export const MAX_FILE_NAME_BYTES = 255;
export const MAX_DECLINE_REASON_BYTES = 1024;
export const MAX_TASK_ERROR_CODE_LENGTH = 64;
export const MAX_DATA_TYPE_LENGTH = 128;
export const MAX_DATA_BODY_BYTES = 65_536;
/** Most item IDs one receipt may acknowledge. */
export const MAX_RECEIPT_ITEMS = 64;

/** How long the server keeps an undelivered task request: 7 days in milliseconds. */
export const REQUEST_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
/** Upper bound for any deadline duration: the request retention. */
export const MAX_DEADLINE_MS = REQUEST_RETENTION_MS;
/** Overall deadline applied by the server when the sender sets none. */
export const DEFAULT_OVERALL_DEADLINE_MS = REQUEST_RETENTION_MS;

const DeadlineMs = z.int().min(1).max(MAX_DEADLINE_MS);

/**
 * Sender-set relative deadlines in milliseconds. `claimMs` and `overallMs` are
 * measured from the server's receipt of the submission; `approvalMs` from the
 * moment the task first entered `awaiting_approval`. They do not restart when a
 * task returns to `submitted` after a lost lease. Defaults apply when omitted;
 * overallMs defaults to DEFAULT_OVERALL_DEADLINE_MS.
 */
export const TaskDeadlines = z
	.strictObject({
		claimMs: DeadlineMs.optional(),
		approvalMs: DeadlineMs.optional(),
		overallMs: DeadlineMs.optional(),
	})
	.refine(
		(d) =>
			d.overallMs === undefined ||
			((d.claimMs === undefined || d.claimMs <= d.overallMs) &&
				(d.approvalMs === undefined || d.approvalMs <= d.overallMs)),
		{
			message: "claimMs and approvalMs must not exceed overallMs",
			path: ["overallMs"],
		},
	);
export type TaskDeadlines = z.infer<typeof TaskDeadlines>;

/** Reference to a large result file kept on the receiving device (transfer is post-MVP). */
export const FilePending = z.strictObject({
	name: singleLine(1, MAX_FILE_NAME_BYTES),
	size: z.int().min(0).max(Number.MAX_SAFE_INTEGER),
});
export type FilePending = z.infer<typeof FilePending>;

/** Machine-readable failure code of a failed result: lowercase snake_case. */
export const TASK_ERROR_CODE_PATTERN = /^[a-z][a-z0-9]*(_[a-z0-9]+)*$/;
export const TaskErrorCode = z
	.string()
	.min(1)
	.max(MAX_TASK_ERROR_CODE_LENGTH)
	.regex(TASK_ERROR_CODE_PATTERN, "error code must be lowercase snake_case");
export type TaskErrorCode = z.infer<typeof TaskErrorCode>;

/**
 * Type of structured data: dot-separated lowercase segments, at least two
 * (`<namespace>.<name>`, for example `myapp.calendar_slot`). Types are chosen
 * by the applications that exchange them; the namespace `collab` is reserved
 * for this protocol and rejected in version 1.
 */
export const DATA_TYPE_PATTERN =
	/^(?!collab\.)[a-z][a-z0-9_-]*(\.[a-z][a-z0-9_-]*)+$/;
export const DataType = z
	.string()
	.min(3)
	.max(MAX_DATA_TYPE_LENGTH)
	.regex(
		DATA_TYPE_PATTERN,
		"type must be dot-separated lowercase segments outside the collab namespace",
	);
export type DataType = z.infer<typeof DataType>;

/**
 * Structured data for programs, carried next to (or, in a `signal`, instead
 * of) natural-language text. `body` is a JSON text; receivers never interpret
 * it as instructions and hand it only to consumers that accept `type`.
 */
export const ItemData = z.strictObject({
	type: DataType,
	body: jsonText(MAX_DATA_BODY_BYTES).optional(),
});
export type ItemData = z.infer<typeof ItemData>;

/** True when two optional data values are equal (type and body text). */
export function sameItemData(a?: ItemData, b?: ItemData): boolean {
	return a?.type === b?.type && a?.body === b?.body;
}

export const MessagePayload = z.strictObject({
	kind: z.literal("message"),
	threadId: ThreadId,
	replyTo: ItemId.optional(),
	text: longText(1, MAX_MESSAGE_TEXT_BYTES),
	hints: TaskHints.optional(),
	data: ItemData.optional(),
});
export type MessagePayload = z.infer<typeof MessagePayload>;

/**
 * `taskId`, `deliveryClass` and `deadlines` are also carried in the
 * authenticated envelope header, where the server reads them. The receiver
 * rejects the item unless they match (see taskRequestMatchesHeader).
 */
export const TaskRequestPayload = z.strictObject({
	kind: z.literal("task_request"),
	taskId: TaskId,
	threadId: ThreadId,
	replyTo: ItemId.optional(),
	title: singleLine(1, MAX_TASK_TITLE_BYTES),
	instructions: longText(1, MAX_TASK_INSTRUCTIONS_BYTES),
	hints: TaskHints.optional(),
	deliveryClass: DeliveryClass,
	deadlines: TaskDeadlines.optional(),
	data: ItemData.optional(),
});
export type TaskRequestPayload = z.infer<typeof TaskRequestPayload>;

/**
 * Task metadata of a task_request that is also visible to the server in the
 * envelope header. `deadlines` is mandatory in the header of a task_request (the
 * empty map when the payload sets none): it is the server's only signal that an
 * item is a submission. No other item kind carries it.
 */
export const TaskRequestHeaderFields = z.strictObject({
	taskId: TaskId,
	deliveryClass: DeliveryClass,
	deadlines: TaskDeadlines,
});
export type TaskRequestHeaderFields = z.infer<typeof TaskRequestHeaderFields>;

/** The header-visible fields of a task request, for the sender to copy into the envelope. */
export function taskRequestHeaderFields(
	payload: TaskRequestPayload,
): TaskRequestHeaderFields {
	return {
		taskId: payload.taskId,
		deliveryClass: payload.deliveryClass,
		deadlines: { ...payload.deadlines },
	};
}

/**
 * True if the decrypted task request agrees with the envelope header. The
 * receiver must reject the item (fail closed) when this is false. The header
 * must carry `deadlines` (possibly empty); an absent payload `deadlines` equals
 * an empty one.
 */
export function taskRequestMatchesHeader(
	payload: TaskRequestPayload,
	header: {
		taskId: string;
		deliveryClass: string;
		deadlines?: TaskDeadlines | undefined;
	},
): boolean {
	if (header.deadlines === undefined) return false;
	const a = payload.deadlines ?? {};
	const b = header.deadlines;
	return (
		payload.taskId === header.taskId &&
		payload.deliveryClass === header.deliveryClass &&
		a.claimMs === b.claimMs &&
		a.approvalMs === b.approvalMs &&
		a.overallMs === b.overallMs
	);
}

export const TaskProgressPayload = z.strictObject({
	kind: z.literal("task_progress"),
	taskId: TaskId,
	note: longText(1, MAX_PROGRESS_NOTE_BYTES),
	data: ItemData.optional(),
});
export type TaskProgressPayload = z.infer<typeof TaskProgressPayload>;

export const TaskInputRequestPayload = z.strictObject({
	kind: z.literal("task_input_request"),
	taskId: TaskId,
	question: longText(1, MAX_QUESTION_BYTES),
});
export type TaskInputRequestPayload = z.infer<typeof TaskInputRequestPayload>;

/**
 * The sender's answer to a question. `replyTo` is the item id of the
 * `task_input_request` it answers, so a late answer to an earlier question is
 * never taken for the answer to a later one.
 */
export const TaskInputAnswerPayload = z.strictObject({
	kind: z.literal("task_input_answer"),
	taskId: TaskId,
	replyTo: ItemId.optional(),
	answer: longText(1, MAX_ANSWER_BYTES),
});
export type TaskInputAnswerPayload = z.infer<typeof TaskInputAnswerPayload>;

export const TaskResultCompletedPayload = z.strictObject({
	kind: z.literal("task_result"),
	taskId: TaskId,
	status: z.literal("completed"),
	output: longText(0, MAX_RESULT_OUTPUT_BYTES),
	filePending: FilePending.optional(),
	data: ItemData.optional(),
});
export type TaskResultCompletedPayload = z.infer<
	typeof TaskResultCompletedPayload
>;

export const TaskResultFailedPayload = z.strictObject({
	kind: z.literal("task_result"),
	taskId: TaskId,
	status: z.literal("failed"),
	output: longText(0, MAX_RESULT_OUTPUT_BYTES),
	errorCode: TaskErrorCode.optional(),
	data: ItemData.optional(),
});
export type TaskResultFailedPayload = z.infer<typeof TaskResultFailedPayload>;

/** Result of a task, discriminated by `status`. Only a completed result may carry filePending. */
export const TaskResultPayload = z.discriminatedUnion("status", [
	TaskResultCompletedPayload,
	TaskResultFailedPayload,
]);
export type TaskResultPayload = z.infer<typeof TaskResultPayload>;

/** Sent by the receiver when the task is declined (by device policy or by the user). */
export const TaskDeclinedPayload = z.strictObject({
	kind: z.literal("task_declined"),
	taskId: TaskId,
	reason: singleLine(1, MAX_DECLINE_REASON_BYTES).optional(),
});
export type TaskDeclinedPayload = z.infer<typeof TaskDeclinedPayload>;

export const TaskCancelPayload = z.strictObject({
	kind: z.literal("task_cancel"),
	taskId: TaskId,
});
export type TaskCancelPayload = z.infer<typeof TaskCancelPayload>;

/** Delivery state reported by a receipt (`sent` is only ever local). */
export const ReceiptState = z.enum(["delivered", "read"]);
export type ReceiptState = z.infer<typeof ReceiptState>;

/**
 * Sent by the recipient device of `message` items: they were stored
 * (`delivered`) or shown to the user or agent (`read`). Every item ID must be
 * a message the receipt's recipient sent to its sender; the receiver ignores
 * the others. States only advance (isMessageStateAdvance). Never acknowledged
 * by another receipt.
 */
export const ReceiptPayload = z.strictObject({
	kind: z.literal("receipt"),
	state: ReceiptState,
	itemIds: z
		.array(ItemId)
		.min(1)
		.max(MAX_RECEIPT_ITEMS)
		.refine((ids) => new Set(ids).size === ids.length, {
			message: "item ids must be unique",
		}),
});
export type ReceiptPayload = z.infer<typeof ReceiptPayload>;

/**
 * Structured data without a natural-language message. Optional references
 * tie it to a thread, an item or a task of the same pair of devices; they are
 * hints for the consumer and never change a task's state. Never acknowledged
 * by a receipt.
 */
export const SignalPayload = z.strictObject({
	kind: z.literal("signal"),
	data: ItemData,
	threadId: ThreadId.optional(),
	replyTo: ItemId.optional(),
	taskId: TaskId.optional(),
});
export type SignalPayload = z.infer<typeof SignalPayload>;

/** Largest group name (UTF-8 bytes). */
export const MAX_GROUP_NAME_BYTES = 128;
/** Most member handles listed in an invite. */
export const MAX_INVITE_HANDLES = 50;
/** Largest key package (base64url characters). */
export const MAX_KEY_PACKAGE_CHARS = 16_384;

/**
 * An account handle as a member list shows it: `name` or `name@host` (the
 * relay attests it; a label, never a basis for trust).
 */
export const MemberHandle = z
	.string()
	.regex(
		/^[a-z0-9._-]{1,32}(@[a-z0-9.-]{1,253}(:[0-9]{1,5})?)?$/,
		"invalid handle",
	);

/** A person id (16 bytes) as lowercase hex. */
export const PersonId = z
	.string()
	.regex(/^[0-9a-f]{32}$/, "32 lowercase hex digits");
export type PersonId = z.infer<typeof PersonId>;

/** base64url (no padding) of an MLS message, as payloads carry it. */
export const MlsMessageText = z
	.string()
	.min(1)
	.max(MAX_KEY_PACKAGE_CHARS)
	.regex(/^[A-Za-z0-9_-]+$/, "base64url");

/**
 * An invitation to a group (spec/groups.md, "Joining"), sent 1:1 to a contact
 * by an admin or by a member (who then asks the admins to add the contact).
 * The inviting device is the envelope's sender; the invitee's leaves carry
 * `personId` and that device as added-by. `byAdmin`: the inviter is an admin.
 */
export const GroupInvitePayload = z.strictObject({
	kind: z.literal("group_invite"),
	groupId: UuidV7,
	groupName: singleLine(1, MAX_GROUP_NAME_BYTES),
	personId: PersonId,
	memberCount: z.int().min(1).max(10_000),
	byAdmin: z.boolean(),
	memberHandles: z.array(MemberHandle).max(MAX_INVITE_HANDLES),
});
export type GroupInvitePayload = z.infer<typeof GroupInvitePayload>;

/**
 * The answer to an invitation (`replyTo`: the invite's item id): a fresh key
 * package when the user accepted, none when they declined.
 */
export const GroupJoinPayload = z.strictObject({
	kind: z.literal("group_join"),
	groupId: UuidV7,
	replyTo: ItemId,
	keyPackage: MlsMessageText.optional(),
});
export type GroupJoinPayload = z.infer<typeof GroupJoinPayload>;

/**
 * Plaintext body of an item in protocol version 1, before encryption.
 * Discriminated by `kind`. Frozen once version 1 is declared final: any
 * change, including an additive one, then needs a new protocol version
 * (spec/versioning.md; while the spec is a draft, version 1 is amended in place).
 */
export const ItemPayload = z.discriminatedUnion("kind", [
	MessagePayload,
	TaskRequestPayload,
	TaskProgressPayload,
	TaskInputRequestPayload,
	TaskInputAnswerPayload,
	TaskResultPayload,
	TaskDeclinedPayload,
	TaskCancelPayload,
	ReceiptPayload,
	SignalPayload,
	GroupInvitePayload,
	GroupJoinPayload,
]);
export type ItemPayload = z.infer<typeof ItemPayload>;
export type ItemPayloadKind = ItemPayload["kind"];

export const ITEM_PAYLOAD_KINDS = [
	"message",
	"task_request",
	"task_progress",
	"task_input_request",
	"task_input_answer",
	"task_result",
	"task_declined",
	"task_cancel",
	"receipt",
	"signal",
	"group_invite",
	"group_join",
] as const satisfies readonly ItemPayloadKind[];

/** Kinds reserved for future versions. Not part of ItemPayload; never reuse them. */
export const RESERVED_PAYLOAD_KINDS = ["file_transfer"] as const;

/** True if `kind` is a payload kind of protocol version 1. */
export function isSupportedPayloadKind(kind: string): boolean {
	return (ITEM_PAYLOAD_KINDS as readonly string[]).includes(kind);
}

/**
 * Reserved for the post-MVP live file tunnel. NOT part of the version 1
 * ItemPayload union, which rejects this kind; the shape is a draft and will be
 * defined by the protocol version that introduces it.
 */
export const FileTransferPayload = z
	.strictObject({
		kind: z.literal("file_transfer"),
		transferId: UuidV7,
		taskId: TaskId.optional(),
		name: singleLine(1, MAX_FILE_NAME_BYTES),
		size: z.int().min(0).max(Number.MAX_SAFE_INTEGER),
	})
	.meta({ description: "Reserved, not part of protocol version 1." });
export type FileTransferPayload = z.infer<typeof FileTransferPayload>;
