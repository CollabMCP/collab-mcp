// Group frames (spec/groups.md): WebSocket frames between devices and the relay's
// MLS delivery service. They carry MLS messages (commits and proposals as
// PublicMessage, application messages as PrivateMessage, Welcome, GroupInfo) and
// ids; content stays end-to-end encrypted inside MLS. Normative description:
// spec/groups.md, "Relay: delivery service", and spec/transport.md section 5.5.
import { z } from "zod";
import { MAX_ENVELOPE_BYTES } from "./envelope.ts";
import { TaskHints } from "./hints.ts";
import { DeviceId, ItemId, ThreadId, UuidV7 } from "./ids.ts";
import {
	ItemData,
	MAX_GROUP_NAME_BYTES,
	MAX_INVITE_HANDLES,
	MAX_MESSAGE_TEXT_BYTES,
	MemberHandle,
	MlsMessageText,
	PersonId,
} from "./payloads.ts";
import { longText, singleLine } from "./text.ts";
import { Bytes, FrameRef } from "./transport.ts";

/** Group id: a UUIDv7 chosen by the creator (also the MLS group id, as ASCII). */
export const GroupId = UuidV7;
export type GroupId = z.infer<typeof GroupId>;

/** Relay-assigned id of one device's copy of a group item (acked by that device). */
export const GroupItemId = UuidV7;
export type GroupItemId = z.infer<typeof GroupItemId>;

/** An MLS epoch (0 for a new group). */
export const Epoch = z.int().min(0).max(Number.MAX_SAFE_INTEGER);
export type Epoch = z.infer<typeof Epoch>;

/** Largest MLS application message (one `group_send`). */
export const MAX_MLS_MESSAGE_BYTES = MAX_ENVELOPE_BYTES;
/** Largest commit (or proposal), GroupInfo and Welcome: together they fit one frame. */
export const MAX_COMMIT_BYTES = 256 * 1024;
export const MAX_GROUP_INFO_BYTES = 256 * 1024;
export const MAX_WELCOME_BYTES = 480 * 1024;

const MlsBytes = Bytes(1, MAX_MLS_MESSAGE_BYTES);
const CommitBytes = Bytes(1, MAX_COMMIT_BYTES);
const GroupInfoBytes = Bytes(1, MAX_GROUP_INFO_BYTES);
const WelcomeBytes = Bytes(1, MAX_WELCOME_BYTES);

// ---- device -> server ----

/** Start a group: the creator's GroupInfo at epoch 0 (the creator alone). */
export const GroupCreateFrame = z.strictObject({
	t: z.literal("group_create"),
	groupId: GroupId,
	groupInfo: GroupInfoBytes,
	ref: FrameRef,
});
export type GroupCreateFrame = z.infer<typeof GroupCreateFrame>;

/**
 * A commit built on `epoch`, with the GroupInfo of the new epoch and, when it
 * adds devices, the Welcome for them; a resync is an external commit without a
 * Welcome. The relay accepts exactly one commit per epoch and refuses one that
 * breaks the membership rules; a resend of the accepted commit's bytes is
 * answered `group_accepted` again.
 */
export const GroupCommitFrame = z.strictObject({
	t: z.literal("group_commit"),
	groupId: GroupId,
	epoch: Epoch,
	commit: CommitBytes,
	groupInfo: GroupInfoBytes,
	welcome: WelcomeBytes.optional(),
	ref: FrameRef,
});
export type GroupCommitFrame = z.infer<typeof GroupCommitFrame>;

/** A by-reference proposal (only a SelfRemove). */
export const GroupProposalFrame = z.strictObject({
	t: z.literal("group_proposal"),
	groupId: GroupId,
	epoch: Epoch,
	proposal: CommitBytes,
	ref: FrameRef,
});
export type GroupProposalFrame = z.infer<typeof GroupProposalFrame>;

/**
 * An application message for every other device of the group. `itemId` is the
 * sender's id of the message (also inside the MLS plaintext): a resend with the
 * same id is answered `group_accepted` and stored once.
 */
export const GroupSendFrame = z.strictObject({
	t: z.literal("group_send"),
	groupId: GroupId,
	epoch: Epoch,
	itemId: ItemId,
	message: MlsBytes,
	ref: FrameRef,
});
export type GroupSendFrame = z.infer<typeof GroupSendFrame>;

/**
 * This device cannot process the commit of `epoch` (it resyncs). No answer. The
 * relay tells the group's admins and, after repeated reports about one
 * committer, refuses that device's commits until an admin acts.
 */
export const GroupCommitFailedFrame = z.strictObject({
	t: z.literal("group_commit_failed"),
	groupId: GroupId,
	epoch: Epoch,
});
export type GroupCommitFailedFrame = z.infer<typeof GroupCommitFailedFrame>;

/** Device -> server group frames. Group items are acked with the transport `ack`. */
export const GroupClientFrame = z.discriminatedUnion("t", [
	GroupCreateFrame,
	GroupCommitFrame,
	GroupProposalFrame,
	GroupSendFrame,
	GroupCommitFailedFrame,
]);
export type GroupClientFrame = z.infer<typeof GroupClientFrame>;

// ---- server -> device ----

export const GROUP_ITEM_KINDS = [
	"commit",
	"welcome",
	"proposal",
	"message",
	"gap",
	"commit_failed",
] as const;
export const GroupItemKind = z.enum(GROUP_ITEM_KINDS);
export type GroupItemKind = z.infer<typeof GroupItemKind>;

/**
 * A stored group item for this device, in order per group: commits before the
 * application messages of their epoch. `itemId` is the relay's id of this
 * device's copy; the device acks it with the transport `ack` frame (`from`:
 * `sender`). `sender` is the authenticated uploading device; `messageId` the
 * sender's id of a `message`. `gap` carries `count` (items this device missed
 * because its queue was full; `epoch` is the group's epoch when it was made)
 * and no data; `commit_failed` (to admins) names the reporting device as sender
 * and the committer of `epoch` in `committer`, without data.
 */
export const GroupItemFrame = z
	.strictObject({
		t: z.literal("group_item"),
		groupId: GroupId,
		itemId: GroupItemId,
		kind: GroupItemKind,
		epoch: Epoch,
		sender: DeviceId,
		createdMs: z
			.int()
			.min(0)
			.max(2 ** 48 - 1),
		messageId: ItemId.optional(),
		data: MlsBytes.optional(),
		count: z.int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
		committer: DeviceId.optional(),
	})
	.superRefine((f, ctx) => {
		const issue = (message: string) =>
			ctx.addIssue({ code: "custom", message });
		const needsData = !["gap", "commit_failed"].includes(f.kind);
		if (needsData !== (f.data !== undefined)) issue("data does not match kind");
		if ((f.kind === "gap") !== (f.count !== undefined)) {
			issue("count only for gap");
		}
		if ((f.kind === "commit_failed") !== (f.committer !== undefined)) {
			issue("committer only for commit_failed");
		}
		if ((f.kind === "message") !== (f.messageId !== undefined)) {
			issue("messageId only for message");
		}
	});
export type GroupItemFrame = z.infer<typeof GroupItemFrame>;

/** The relay accepted a group frame (`epoch`: the group's epoch afterwards). */
export const GroupAcceptedFrame = z.strictObject({
	t: z.literal("group_accepted"),
	ref: FrameRef,
	groupId: GroupId,
	epoch: Epoch,
});
export type GroupAcceptedFrame = z.infer<typeof GroupAcceptedFrame>;

/** Server -> device group frames (refusals use the `error` frame with `ref`). */
export const GroupServerFrame = z.discriminatedUnion("t", [
	GroupItemFrame,
	GroupAcceptedFrame,
]);
export type GroupServerFrame = z.infer<typeof GroupServerFrame>;

// ---- HTTP (members of the group only) ----

/** The group's latest GroupInfo (`GET /v1/groups/:id/info`). */
export const GroupInfoResponse = z.strictObject({
	groupId: GroupId,
	epoch: Epoch,
	/** base64url (no padding) of the GroupInfo. */
	groupInfo: z
		.string()
		.min(1)
		.max(Math.ceil((MAX_GROUP_INFO_BYTES * 4) / 3))
		.regex(/^[A-Za-z0-9_-]+$/, "base64url"),
});
export type GroupInfoResponse = z.infer<typeof GroupInfoResponse>;

/** Group directory (`GET /v1/groups/:id/devices`). Bindings are in the MLS tree. */
export const GroupDevicesResponse = z.strictObject({
	groupId: GroupId,
	epoch: Epoch,
	devices: z
		.array(
			z.strictObject({
				deviceId: DeviceId,
				/** Account handle the relay attests (a label, never a basis for trust). */
				handle: MemberHandle.optional(),
				revoked: z.boolean(),
			}),
		)
		.max(1000),
});
export type GroupDevicesResponse = z.infer<typeof GroupDevicesResponse>;

// ---- the plaintext of group application messages ----

/**
 * The plaintext inside an MLS application message, deterministic CBOR
 * (spec/groups.md, "Sending and receiving"). Its sender is the MLS leaf.
 */
export const GroupMessagePayload = z.strictObject({
	kind: z.literal("message"),
	/** The sender's id of the message (the `group_send` itemId), for replies and dedupe. */
	itemId: ItemId,
	threadId: ThreadId,
	replyTo: ItemId.optional(),
	text: longText(1, MAX_MESSAGE_TEXT_BYTES),
	hints: TaskHints.optional(),
	data: ItemData.optional(),
});
export type GroupMessagePayload = z.infer<typeof GroupMessagePayload>;

/** The group's name, from an admin device; the latest wins. */
export const GroupNamePayload = z.strictObject({
	kind: z.literal("group_name"),
	name: singleLine(1, MAX_GROUP_NAME_BYTES),
});
export type GroupNamePayload = z.infer<typeof GroupNamePayload>;

/**
 * A member asks the admins to add a contact of theirs: the contact's key
 * package (from its `group_join` answer to the member's invitation).
 */
export const GroupAddRequestPayload = z.strictObject({
	kind: z.literal("add_request"),
	keyPackage: MlsMessageText,
	/** Person id the key package carries (a new person). */
	personId: PersonId,
	/** The contact's account handle, as the member's device shows it. */
	handle: MemberHandle.optional(),
});
export type GroupAddRequestPayload = z.infer<typeof GroupAddRequestPayload>;

export const GroupPayload = z.discriminatedUnion("kind", [
	GroupMessagePayload,
	GroupNamePayload,
	GroupAddRequestPayload,
]);
export type GroupPayload = z.infer<typeof GroupPayload>;

// ---- the sealed data of a group connect window (spec/connect.md section 8) ----

/** Owner to typer: the invitation (deterministic CBOR, sealed in `cw_data`). */
export const GroupConnectInvite = z.strictObject({
	groupId: GroupId,
	groupName: singleLine(1, MAX_GROUP_NAME_BYTES),
	personId: PersonId,
	memberCount: z.int().min(1).max(10_000),
	memberHandles: z.array(MemberHandle).max(MAX_INVITE_HANDLES),
});
export type GroupConnectInvite = z.infer<typeof GroupConnectInvite>;

/** Typer to owner: its key package (deterministic CBOR, sealed in `cw_data`). */
export const GroupConnectJoin = z.strictObject({
	groupId: GroupId,
	keyPackage: Bytes(1, MAX_COMMIT_BYTES),
});
export type GroupConnectJoin = z.infer<typeof GroupConnectJoin>;
