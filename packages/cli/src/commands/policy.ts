import {
	BUILTIN_DEFAULT_RULES,
	type ContactDirectory,
	createContactBook,
	describeEffectivePolicy,
	type EffectivePolicyEntry,
	isReportStyle,
	listPolicyRules,
	POLICY_ACTIONS,
	type PolicyRule,
	type PolicyScope,
	REPORT_STYLES,
	readReportStyle,
	storeStatus,
	writeReportStyle,
} from "@collab-mcp/client-core";
import { DEVICE_ID_PATTERN } from "@collab-mcp/protocol";
import type { Command } from "../command.ts";
import { openCliStore, toCliError } from "../device.ts";
import { UsageError } from "../errors.ts";

function scopeLabel(scope: PolicyScope): string {
	if ("contact" in scope) return `contact ${scope.contact}`;
	if ("group" in scope) return `group ${scope.group}`;
	return "default";
}

function ruleLabel(rule: PolicyRule): string {
	const check =
		rule.action === "task"
			? `, result check ${rule.resultCheck ? "on" : "off"}`
			: "";
	return `${rule.action}: ${rule.effect}${check}`;
}

/** JSON-friendly entry: the PolicyError of an invalid rule becomes {code, message}. */
function entryJson(e: EffectivePolicyEntry) {
	const { error, ...rest } = e;
	return error
		? { ...rest, error: { code: error.code, message: error.message } }
		: rest;
}

function entryLine(e: EffectivePolicyEntry): string {
	if (e.error) {
		return `  ${e.action.padEnd(8)} deny (stored rule is invalid: ${e.error.message})`;
	}
	const check =
		e.action === "task" ? `, result check ${e.resultCheck ? "on" : "off"}` : "";
	const from =
		e.source === "contact"
			? "contact rule"
			: e.source === "own_devices"
				? "own devices rule"
				: e.matchedRule.createdAt === 0
					? "built-in default"
					: "default rule";
	return `  ${e.action.padEnd(8)} ${e.effect}${check} (${from})`;
}

/**
 * `policy` group. Device ids are resolved through `contacts` when given,
 * otherwise through the device's contact book (only user-confirmed own
 * devices count as own; unknown devices are strangers).
 */
export function createPolicyCommand(contacts?: ContactDirectory): Command {
	return {
		name: "policy",
		summary:
			"Show permissions (changing them comes with the approval flows) and the message style",
		subcommands: [showCommand(contacts), styleCommand],
	};
}

const showCommand = (contacts: ContactDirectory | undefined): Command => ({
	name: "show",
	summary: "Show stored rules, or the effective policy for one device",
	description: [
		"Without a device id: the stored rules and the default for each action.",
		"With a device id: what happens to a message or task from that device,",
		"resolved through the local contact book (unknown devices are strangers;",
		"the own-devices rule applies only to devices you confirmed as your own).",
	].join("\n"),
	args: [{ name: "deviceId", description: "Device id of a contact" }],
	async run(ctx, input) {
		const [deviceId] = input.args;
		if (deviceId !== undefined && !DEVICE_ID_PATTERN.test(deviceId)) {
			throw new UsageError(`"${deviceId}" is not a device id`);
		}
		const store = await openCliStore(ctx);
		try {
			if (deviceId === undefined) {
				let rules: PolicyRule[];
				try {
					rules = listPolicyRules(store);
				} catch (error) {
					throw toCliError(error);
				}
				const defaults = POLICY_ACTIONS.map(
					(action) =>
						rules.find((r) => "default" in r.scope && r.action === action) ??
						BUILTIN_DEFAULT_RULES[action],
				);
				ctx.out.result({ rules, defaults }, () => [
					"Defaults (contacts without their own rule):",
					...defaults.map((r) => `  ${ruleLabel(r)}`),
					"",
					"Stored rules:",
					...(rules.length
						? rules.map(
								(r) => `  ${scopeLabel(r.scope).padEnd(30)} ${ruleLabel(r)}`,
							)
						: ["  (none)"]),
				]);
				return 0;
			}
			let entries: EffectivePolicyEntry[];
			try {
				const ownDeviceId = storeStatus(store).deviceId;
				const directory =
					contacts ??
					createContactBook(store, ownDeviceId ? { ownDeviceId } : {})
						.directory;
				entries = describeEffectivePolicy(store, directory, deviceId);
			} catch (error) {
				throw toCliError(error);
			}
			ctx.out.result({ deviceId, entries: entries.map(entryJson) }, () => [
				`Effective policy for ${deviceId}:`,
				...entries.map(entryLine),
			]);
			return 0;
		} finally {
			store.close();
		}
	},
});

const styleCommand: Command = {
	name: "style",
	summary: "Show or set how agents pass incoming messages on to you",
	description: [
		'direct: the message quoted word for word (alice said: "Hello!").',
		"interpreted: its gist in one sentence (alice greeted you).",
		"Applies to every session of this device from its next notice on.",
	].join("\n"),
	args: [{ name: "style", description: REPORT_STYLES.join(" or ") }],
	async run(ctx, input) {
		const [style, extra] = input.args;
		if (extra !== undefined) throw new UsageError("one style at most");
		if (style !== undefined && !isReportStyle(style)) {
			throw new UsageError(`style must be ${REPORT_STYLES.join(" or ")}`);
		}
		const store = await openCliStore(ctx);
		try {
			if (style !== undefined) writeReportStyle(store.db, style);
			const current = readReportStyle(store.db);
			ctx.out.result({ style: current }, () =>
				style === undefined
					? `Messages are passed on: ${current}.`
					: `Messages are now passed on: ${current}.`,
			);
			return 0;
		} catch (error) {
			throw toCliError(error);
		} finally {
			store.close();
		}
	},
};

export const policyCommand: Command = createPolicyCommand();
