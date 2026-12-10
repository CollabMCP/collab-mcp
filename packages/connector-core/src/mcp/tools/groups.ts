// The groups tool: group chats (spec/groups.md). Listing is free; every change
// (create, invite, answering an invitation, approving a request, removing,
// promoting, leaving, the group policy) is confirmed by the user in a dialog
// the agent cannot answer. Group names and handles come from other people:
// they are shown framed as untrusted data.

import {
	GroupError,
	type GroupManager,
	type GroupView,
	type InviteRow,
	type RequestRow,
} from "@collabmcp/client-core";
import { z } from "zod";
import { defineTool, type ToolContext } from "../context.ts";
import { ToolError } from "../errors.ts";
import { contactLabel, isoTime, untrusted } from "../format.ts";
import { resolveContact } from "../resolve.ts";
import { ensureConnected } from "./messages.ts";

const ACTIONS = [
	"list",
	"show",
	"create",
	"invite",
	"accept",
	"decline",
	"approve",
	"reject",
	"remove",
	"admins",
	"leave",
	"policy",
	"keep",
] as const;

/** A group by name or id; ambiguous names ask for the id. */
export function resolveGroup(groups: GroupManager, ref: string): GroupView {
	const key = ref.replace(/^group:/i, "").trim();
	const found = groups.find(key);
	if (found.length === 1 && found[0]) return found[0];
	if (found.length > 1) {
		throw new ToolError(
			"ambiguous_group",
			`Several groups are named like that: ${found.map((g) => g.groupId).join(", ")}. Ask the user which one and pass its id.`,
		);
	}
	throw new ToolError(
		"unknown_group",
		"No such group (see groups action list).",
	);
}

function memberLabel(ctx: ToolContext, g: GroupView, deviceId: string) {
	const m = g.members.find((x) => x.deviceId === deviceId);
	if (m?.self) return "this device";
	const contact = ctx.rt.session.contacts.trusted(deviceId);
	return contact
		? contactLabel(ctx.rt.session.contacts, deviceId)
		: `member device ${deviceId.slice(0, 10)}... (not a contact)`;
}

/** Members grouped by person: "Bob, 2 devices". */
function membersText(ctx: ToolContext, g: GroupView): string[] {
	const people = new Map<string, typeof g.members>();
	for (const m of g.members) {
		const list = people.get(m.personId) ?? [];
		list.push(m);
		people.set(m.personId, list);
	}
	return [...people.values()].map((devices) => {
		const first = devices.find((d) => d.self) ?? devices[0];
		const who = first ? memberLabel(ctx, g, first.deviceId) : "?";
		const admin = devices.some((d) => d.admin) ? ", admin" : "";
		return `- ${who}${devices.length > 1 ? `, ${devices.length} devices` : ""}${admin} (devices: ${devices.map((d) => d.deviceId).join(", ")})`;
	});
}

function inviteLine(ctx: ToolContext, i: InviteRow): string {
	return `- group id ${i.groupId}, from ${contactLabel(ctx.rt.session.contacts, i.inviterDevice)}${i.byAdmin ? " (an admin)" : " (a member: the admins still decide)"}, ${i.memberCount} member(s), received ${isoTime(i.receivedAt)}`;
}

function requestLine(ctx: ToolContext, g: GroupView, r: RequestRow): string {
	return `- request ${r.requestId}: member ${memberLabel(ctx, g, r.byDevice)} asks to add a contact of theirs${r.handle ? " (handle below)" : ""}, ${isoTime(r.at)}`;
}

/** Runs a confirmed change; maps group errors to tool errors. */
async function confirmed(
	ctx: ToolContext,
	dialog: {
		message: string;
		yes: string;
		no: string;
		untrusted?: { text: string; origin: string };
	},
	run: () => Promise<string>,
): Promise<string> {
	if (!ctx.bridge.canPrompt()) {
		throw new ToolError(
			"needs_interactive",
			"Group changes are confirmed by the user in a dialog; this session cannot show dialogs.",
		);
	}
	const yes = await ctx.bridge.confirm(dialog);
	if (!yes) return "The user did not confirm; nothing changed.";
	try {
		return await run();
	} catch (error) {
		if (error instanceof GroupError) {
			throw new ToolError(`group_${error.code}`, error.message);
		}
		throw error;
	}
}

export const groupsTool = defineTool({
	name: "groups",
	description:
		'Group chats: list, show, create, invite, accept/decline (invitation), approve/reject (add request), remove, admins, leave, policy, keep. Every change is a dialog for the user; never join or add on your own. Send with send_message to "group:<name>"; a group code is connect open with group.',
	input: z.strictObject({
		action: z.enum(ACTIONS),
		group: z
			.string()
			.min(1)
			.max(128)
			.optional()
			.describe("Group name or id (accept/decline: the invitation's group id)"),
		name: z.string().min(1).max(64).optional().describe("create: the name"),
		contact: z
			.string()
			.min(1)
			.max(128)
			.optional()
			.describe("invite: contact name or device id"),
		members: z
			.array(z.string().min(1).max(128))
			.min(1)
			.max(50)
			.optional()
			.describe(
				"remove/admins/keep: member device ids (admins: the full new list)",
			),
		request: z
			.string()
			.min(1)
			.max(64)
			.optional()
			.describe("approve/reject: request id"),
		effect: z.enum(["allow", "ask", "deny"]).optional().describe("policy"),
	}),
	async run(args, ctx) {
		const groups = ctx.rt.session.groups;
		const need = <T>(v: T | undefined, what: string): T => {
			if (v === undefined)
				throw new ToolError(`missing_${what}`, `Pass "${what}".`);
			return v;
		};
		switch (args.action) {
			case "list": {
				const list = groups.list().filter((g) => g.status === "active");
				const invites = groups.invites().filter((i) => i.status === "pending");
				const requests = groups.requests();
				const lines = [
					list.length === 0
						? "No groups."
						: `Groups (${list.length}; names are chosen by their admins):`,
				];
				const names = list.map(
					(g) =>
						`${g.groupId}: ${g.name} (${g.people} people, ${g.members.length} devices${g.admin ? ", you are an admin" : ""}, policy ${g.policy})`,
				);
				const parts = [lines.join("\n")];
				if (names.length > 0) {
					parts.push(untrusted(names.join("\n"), 4000, "group names"));
				}
				if (invites.length > 0) {
					parts.push(
						`Invitations waiting for the user's answer (groups action accept or decline, confirmed in a dialog):\n${invites.map((i) => inviteLine(ctx, i)).join("\n")}`,
					);
					parts.push(
						untrusted(
							invites.map((i) => `${i.groupId}: ${i.name}`).join("\n"),
							2000,
							"invited group names",
						),
					);
				}
				if (requests.length > 0) {
					parts.push(
						`${requests.length} add request(s) wait for an admin's decision (groups action show).`,
					);
				}
				return parts.join("\n");
			}
			case "show": {
				const g = resolveGroup(groups, need(args.group, "group"));
				const requests = groups.requests(g.groupId);
				const events = groups.events(g.groupId, 10);
				const parts = [
					`Group ${g.groupId}: ${g.people} people, ${g.members.length} devices, epoch ${g.epoch}, policy ${g.policy}${g.admin ? ", you are an admin" : ""}.`,
					untrusted(`Name: ${g.name}`, 500, "the group's admins"),
					"Members (by person):",
					...membersText(ctx, g),
				];
				const reviews = groups.reviews(g.groupId);
				if (reviews.length > 0) {
					parts.push(
						"Devices added by one of your devices that is no longer in the group (the user decides: keep, or remove; both are dialogs):",
						...reviews.map(
							(r) =>
								`- ${memberLabel(ctx, g, r.deviceId)} (device ${r.deviceId}), added by your former device ${r.removedAdder}`,
						),
					);
				}
				if (requests.length > 0) {
					parts.push(
						"Add requests (approve or reject, confirmed in a dialog):",
						...requests.map((r) => requestLine(ctx, g, r)),
					);
					const handles = requests
						.filter((r) => r.handle)
						.map((r) => `${r.requestId}: ${r.handle}`);
					if (handles.length > 0) {
						parts.push(
							untrusted(
								handles.join("\n"),
								1000,
								"handles reported by members",
							),
						);
					}
				}
				if (events.length > 0) {
					// Details carry names, handles and reasons from other people.
					parts.push(
						"Recent notices (details below, as data):",
						...events.map((e) => `- ${isoTime(e.at)} ${e.kind}`),
						untrusted(
							events
								.map(
									(e) => `${e.kind}: ${JSON.stringify(e.detail).slice(0, 300)}`,
								)
								.join("\n"),
							4000,
							"group members and the relay",
						),
					);
				}
				return parts.join("\n");
			}
			case "create": {
				const name = need(args.name, "name").trim();
				await ensureConnected(ctx.rt);
				return confirmed(
					ctx,
					{
						message: "collab: create a new group chat? You will be its admin.",
						yes: "Create it",
						no: "Cancel",
						untrusted: { text: `Name: ${name}`, origin: "the agent" },
					},
					async () => {
						const g = await groups.create(name);
						return `Group created: ${g.groupId}. Invite contacts with groups action invite, or open a group code (connect action open with group).`;
					},
				);
			}
			case "invite": {
				const g = resolveGroup(groups, need(args.group, "group"));
				const contact = resolveContact(
					ctx.rt.session.contacts,
					need(args.contact, "contact"),
				);
				await ensureConnected(ctx.rt);
				const who = contactLabel(ctx.rt.session.contacts, contact.deviceId);
				return confirmed(
					ctx,
					{
						message: `collab: invite ${who} to the group below? ${g.admin ? "They join once they accept." : "You are not an admin: once they accept, the admins decide whether to add them."}`,
						yes: "Invite",
						no: "Cancel",
						untrusted: {
							text: `Group: ${g.name}`,
							origin: "the group's admins",
						},
					},
					async () => {
						await groups.invite(g.groupId, contact.deviceId);
						return `Invitation sent to ${who}.`;
					},
				);
			}
			case "accept":
			case "decline": {
				const id = need(args.group, "group");
				// By group id (names come from the inviters and may collide).
				const matches = groups
					.invites()
					.filter((i) => i.status === "pending" && i.groupId === id);
				if (matches.length > 1) {
					throw new ToolError(
						"ambiguous_invitation",
						"Several devices invited this device to that group; ask the user which inviter and use the groups tool's list output to tell them apart.",
					);
				}
				const invite = matches[0];
				if (!invite) {
					throw new ToolError(
						"unknown_invitation",
						"No such invitation (see groups action list).",
					);
				}
				const from = contactLabel(
					ctx.rt.session.contacts,
					invite.inviterDevice,
				);
				await ensureConnected(ctx.rt);
				if (args.action === "decline") {
					return confirmed(
						ctx,
						{
							message: `collab: decline the invitation from ${from}?`,
							yes: "Decline",
							no: "Keep it",
							untrusted: { text: `Group: ${invite.name}`, origin: from },
						},
						async () => {
							await groups.declineInvite(invite.groupId, invite.inviterDevice);
							return "Invitation declined.";
						},
					);
				}
				return confirmed(
					ctx,
					{
						message: `collab: join the group below, invited by ${from}${invite.byAdmin ? "" : " (not an admin: the admins still decide)"}? It has ${invite.memberCount} member(s). Its members can send messages to this device; they do not become your contacts.`,
						yes: "Join",
						no: "Not now",
						untrusted: {
							text: [
								`Group: ${invite.name}`,
								...invite.memberHandles.map((h) => `Member: ${h}`),
							].join("\n"),
							origin: from,
						},
					},
					async () => {
						await groups.acceptInvite(invite.groupId, invite.inviterDevice);
						const own = ctx.rt.session.contacts
							.list()
							.some((c) => c.ownDeviceConfirmed);
						return `Accepted: this device joins once the group adds it (a notice follows).${own ? " The user's other devices follow by themselves." : " The user's other devices join too only once they are connected as own devices (connect with a code and answer that it is their own device)."}`;
					},
				);
			}
			case "approve":
			case "reject": {
				const g = resolveGroup(groups, need(args.group, "group"));
				const requestId = need(args.request, "request");
				const r = groups
					.requests(g.groupId)
					.find((x) => x.requestId === requestId);
				if (!r)
					throw new ToolError(
						"unknown_request",
						"No such request (groups action show).",
					);
				const by = memberLabel(ctx, g, r.byDevice);
				if (args.action === "reject") {
					return confirmed(
						ctx,
						{
							message: `collab: reject the add request of ${by}?`,
							yes: "Reject",
							no: "Keep it",
						},
						async () => {
							groups.declineRequest(g.groupId, requestId);
							return "Request rejected.";
						},
					);
				}
				await ensureConnected(ctx.rt);
				return confirmed(
					ctx,
					{
						message: `collab: add the device that ${by} asks to add? This device cannot verify it: ${by} vouches for it, and every member sees that.`,
						yes: "Add it",
						no: "Cancel",
						...(r.handle
							? { untrusted: { text: `Handle: ${r.handle}`, origin: by } }
							: {}),
					},
					async () => {
						await groups.approveRequest(g.groupId, requestId);
						return "Added.";
					},
				);
			}
			case "remove":
			case "admins": {
				const g = resolveGroup(groups, need(args.group, "group"));
				const members = need(args.members, "members");
				for (const m of members) {
					if (!g.members.some((x) => x.deviceId === m)) {
						throw new ToolError(
							"unknown_member",
							`Not a member device: ${m} (groups action show).`,
						);
					}
				}
				await ensureConnected(ctx.rt);
				const labels = members.map((m) => memberLabel(ctx, g, m)).join(", ");
				if (args.action === "remove") {
					return confirmed(
						ctx,
						{
							message: `collab: remove ${labels} from the group below? They read nothing sent afterwards.`,
							yes: "Remove",
							no: "Cancel",
							untrusted: {
								text: `Group: ${g.name}`,
								origin: "the group's admins",
							},
						},
						async () => {
							await groups.remove(g.groupId, members);
							return `Removed: ${labels}.`;
						},
					);
				}
				return confirmed(
					ctx,
					{
						message: `collab: make exactly these devices the admins of the group below: ${labels}?${members.includes(ctx.rt.session.device.deviceId) ? "" : " This device is not in the list: it stops being an admin."}`,
						yes: "Set admins",
						no: "Cancel",
						untrusted: {
							text: `Group: ${g.name}`,
							origin: "the group's admins",
						},
					},
					async () => {
						await groups.setAdmins(g.groupId, members);
						return `Admins now: ${labels}.`;
					},
				);
			}
			case "leave": {
				const g = resolveGroup(groups, need(args.group, "group"));
				await ensureConnected(ctx.rt);
				return confirmed(
					ctx,
					{
						message:
							"collab: leave the group below? This device reads nothing sent afterwards.",
						yes: "Leave",
						no: "Stay",
						untrusted: {
							text: `Group: ${g.name}`,
							origin: "the group's admins",
						},
					},
					async () => {
						await groups.leave(g.groupId);
						return "Leaving: another member's device completes it (a notice follows).";
					},
				);
			}
			case "keep": {
				const g = resolveGroup(groups, need(args.group, "group"));
				const deviceId = need(args.members, "members")[0] as string;
				const review = groups
					.reviews(g.groupId)
					.find((r) => r.deviceId === deviceId);
				if (!review) {
					throw new ToolError(
						"unknown_review",
						"No such device to review (groups action show).",
					);
				}
				return confirmed(
					ctx,
					{
						message: `collab: keep ${memberLabel(ctx, g, deviceId)} in the group below? It was added by your device ${review.removedAdder}, which is no longer in the group. Keep it only if you know it is one of yours or someone you trust.`,
						yes: "Keep it",
						no: "Decide later",
						untrusted: {
							text: `Group: ${g.name}`,
							origin: "the group's admins",
						},
					},
					async () => {
						groups.keep(g.groupId, deviceId);
						return "Kept.";
					},
				);
			}
			case "policy": {
				const g = resolveGroup(groups, need(args.group, "group"));
				const effect = need(args.effect, "effect");
				if (effect === g.policy)
					return `The group's policy is already ${effect}.`;
				return confirmed(
					ctx,
					{
						message: `collab: messages from the group below: ${effect}${effect === "allow" ? " (for the people in it now; people added later are asked again)" : ""}?`,
						yes: "Change it",
						no: "Keep it",
						untrusted: {
							text: `Group: ${g.name}`,
							origin: "the group's admins",
						},
					},
					async () => {
						groups.setPolicy(g.groupId, effect);
						return `The group's policy is now ${effect}.`;
					},
				);
			}
		}
	},
});
