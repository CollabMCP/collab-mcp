import {
	BUILTIN_DEFAULT_RULES,
	describeEffectivePolicy,
	listPolicyRules,
	MAX_REFUSED_PROPOSALS_PER_HOUR,
	POLICY_ACTIONS,
	type PolicyChange,
	type PolicyRule,
	type PolicyScope,
	proposePolicyChange,
	REPORT_STYLES,
	type ReportStyle,
	readReportStyle,
	writeReportStyle,
} from "@collab-mcp/client-core";
import { z } from "zod";
import { defineTool } from "../context.ts";
import { ToolError } from "../errors.ts";
import { contactLabel, quote } from "../format.ts";
import { resolveContact } from "../resolve.ts";
import { currentPause, pauseAction, pauseStatusLine } from "./pause.ts";

const STYLE_TEXT: Record<ReportStyle, string> = {
	direct: "direct (quoted word for word)",
	interpreted: "interpreted (the gist in one sentence)",
};

function ruleText(r: Pick<PolicyRule, "effect" | "resultCheck" | "action">) {
	return `${r.effect}${r.action === "task" && r.effect !== "deny" ? (r.resultCheck ? ", result checked by the user" : ", result sent without check") : ""}`;
}

export const policyTool = defineTool({
	name: "policy",
	description:
		"Incoming messages and tasks: allow/ask/deny, result check (set/remove), show, style (direct/interpreted), pause/resume (quiet this session, global: device). Changes only when the user asks; set/remove/pause/resume are confirmed in a dialog. set/remove need kind, set effect.",
	input: z.strictObject({
		action: z.enum(["show", "set", "remove", "style", "pause", "resume"]),
		global: z
			.boolean()
			.optional()
			.describe("pause/resume: the whole device instead of this session"),
		style: z
			.enum(REPORT_STYLES)
			.optional()
			.describe("style: direct (quoted) or interpreted (gist)"),
		contact: z
			.string()
			.min(1)
			.max(128)
			.optional()
			.describe("Contact name or device id; omit for the default"),
		ownDevices: z
			.boolean()
			.optional()
			.describe("Rule for all of the user's own devices"),
		kind: z.enum(POLICY_ACTIONS).optional().describe("message or task"),
		effect: z.enum(["allow", "ask", "deny"]).optional(),
		resultCheck: z.boolean().optional(),
	}),
	async run(args, ctx) {
		const { rt, bridge, state } = ctx;
		if (args.action === "pause" || args.action === "resume") {
			return pauseAction(args.action, args.global === true, ctx);
		}
		const book = rt.session.contacts;
		if (args.action === "style") {
			const current = readReportStyle(rt.store.db);
			if (!args.style || args.style === current) {
				return `Messages are passed on ${STYLE_TEXT[current]}.`;
			}
			// The user confirms: a contact's message must not be able to
			// change how its own content reaches the user.
			if (!bridge.canPrompt()) {
				throw new ToolError(
					"needs_interactive",
					"Changing the message style is confirmed by the user in a dialog; this session cannot show dialogs.",
				);
			}
			const yes = await bridge.confirm({
				message: `collab: pass incoming messages on ${STYLE_TEXT[args.style]} from now on? (now: ${current})`,
				yes: "Change it",
				no: "Keep it",
			});
			if (!yes)
				return "The user kept the current message style; nothing changed.";
			writeReportStyle(rt.store.db, args.style);
			return `Messages are now passed on ${STYLE_TEXT[args.style]}.`;
		}
		const contact = args.contact
			? resolveContact(book, args.contact)
			: undefined;
		if (args.action === "show") {
			if (contact) {
				const entries = describeEffectivePolicy(
					rt.store,
					book.directory,
					contact.deviceId,
				);
				return [
					`Effective policy for ${contactLabel(book, contact.deviceId)}:`,
					...entries.map(
						(e) =>
							`- ${e.action}: ${ruleText({ ...e, action: e.action })} (from the ${e.source === "invalid_rule" ? "unreadable rule: denied" : `${e.source} rule`})`,
					),
				].join("\n");
			}
			const rules = listPolicyRules(rt.store);
			const lines = [
				"Rules (a contact rule wins over own devices, then the default):",
			];
			for (const action of POLICY_ACTIONS) {
				const stored = rules.find(
					(r) => "default" in r.scope && r.action === action,
				);
				lines.push(
					`- default ${action}: ${ruleText(stored ?? BUILTIN_DEFAULT_RULES[action])}${stored ? "" : " (built-in)"}`,
				);
			}
			for (const r of rules) {
				if ("default" in r.scope) continue;
				const who =
					"contact" in r.scope
						? contactLabel(book, r.scope.contact)
						: `group ${r.scope.group}`;
				lines.push(`- ${who} ${r.action}: ${ruleText(r)}`);
			}
			lines.push(
				`Messages are passed on ${STYLE_TEXT[readReportStyle(rt.store.db)]}.`,
				pauseStatusLine(currentPause(rt)),
			);
			return lines.join("\n");
		}
		if (!args.kind) throw new ToolError("missing_kind", 'Pass "kind".');
		if (contact && args.ownDevices) {
			throw new ToolError(
				"conflicting_scope",
				'Pass either "contact" or "ownDevices", not both.',
			);
		}
		if (!bridge.canPrompt()) {
			throw new ToolError(
				"needs_interactive",
				"Policy changes are confirmed by the user in a dialog; this session cannot show dialogs.",
			);
		}
		const scope: PolicyScope = contact
			? { contact: contact.deviceId }
			: args.ownDevices
				? { group: "own_devices" }
				: { default: true };
		let change: PolicyChange;
		if (args.action === "set") {
			if (!args.effect) throw new ToolError("missing_effect", 'Pass "effect".');
			change = {
				op: "set",
				scope,
				action: args.kind,
				effect: args.effect,
				...(args.resultCheck !== undefined
					? { resultCheck: args.resultCheck }
					: {}),
			};
		} else {
			change = { op: "remove", scope, action: args.kind };
		}
		const r = await proposePolicyChange(
			rt.store,
			book.directory,
			bridge,
			change,
			{},
			{ proposedBy: "agent", limiter: state.policyLimiter },
		);
		const what = quote(r.description);
		switch (r.status) {
			case "applied":
				return `Applied after the user confirmed: ${what}.`;
			case "unchanged":
				return `Nothing to change: ${what}.`;
			case "rejected":
				return `The user rejected the change: ${what}.`;
			case "dismissed":
				return `The user closed the dialog; nothing changed: ${what}.`;
			case "cannot_prompt":
				return "Nothing changed: no dialog can be shown in this session.";
			case "limited":
				throw new ToolError(
					"too_many_proposals",
					`The user did not confirm ${MAX_REFUSED_PROPOSALS_PER_HOUR} proposals for this scope within the hour; no dialog was shown. Do not propose it again; the user can ask for it explicitly in about ${Math.ceil(r.retryAfterMs / 60_000)} minutes.`,
				);
			case "stale":
				return "The policy changed while the dialog was open; nothing was written. Propose the change again.";
		}
	},
});
