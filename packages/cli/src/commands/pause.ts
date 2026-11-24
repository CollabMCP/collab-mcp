// `collab pause` / `collab resume`: the user's switch to keep collab quiet.
//
//   collab pause global          the whole device (kept across restarts)
//   collab pause <session>       one running session (by name or instance id)
//   collab resume global | <session>
//
// Items keep arriving and are stored while paused; they wait (or go to an
// unpaused session) and are reported after the resume. Pausing hides what
// contacts send, so these commands refuse to run inside an agent harness:
// an agent never pauses collab on its own (in a session, the user pauses
// through the agent with a confirmation dialog instead).

import {
	createDispatcher,
	type Dispatcher,
	type InstanceProfile,
} from "@collab-mcp/client-core";
import type { CliContext, Command, ParsedInput } from "../command.ts";
import { openCliStore, toCliError } from "../device.ts";
import { CliError, UsageError } from "../errors.ts";
import {
	agentEnvironmentVar,
	sanitizeForTerminal,
} from "../prompt/terminal.ts";

/** The connectors' default dispatch mode (used when the device has none stored). */
const DEFAULT_MODE = "routed";

function when(ms: number | null): string {
	if (ms === null) return "-";
	if (ms <= 1) return "an unknown time";
	return `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

function sessionLabel(i: InstanceProfile): string {
	return `${sanitizeForTerminal(i.displayName)} (${i.instanceId.slice(0, 8)})`;
}

/** The running session named by `target`: friendly name, instance id or an 8+ char id prefix. */
export function findSession(
	sessions: readonly InstanceProfile[],
	target: string,
): InstanceProfile {
	const key = target.toLowerCase();
	const byName = sessions.filter((i) => i.displayName.toLowerCase() === key);
	if (byName.length === 1 && byName[0]) return byName[0];
	const byId =
		target.length >= 8
			? sessions.filter((i) => i.instanceId.startsWith(target))
			: [];
	if (byId.length === 1 && byId[0]) return byId[0];
	throw new UsageError(
		`no single running session "${sanitizeForTerminal(target)}"; running: ${sessions.map(sessionLabel).join(", ") || "none"}`,
	);
}

function refuseInAgent(ctx: CliContext, verb: string): void {
	const agent = agentEnvironmentVar(ctx.env);
	if (agent !== undefined) {
		throw new CliError(
			`${verb}_refused`,
			`collab ${verb} is refused inside an agent harness (${agent} is set): run it in your own terminal, or ask the agent (you confirm it in a dialog)`,
		);
	}
}

async function withDispatcher<T>(
	ctx: CliContext,
	fn: (d: Dispatcher) => T,
): Promise<T> {
	const store = await openCliStore(ctx);
	try {
		try {
			return fn(createDispatcher({ store, defaultMode: DEFAULT_MODE }));
		} catch (error) {
			throw toCliError(error);
		}
	} finally {
		store.close();
	}
}

function make(verb: "pause" | "resume"): Command {
	const pausing = verb === "pause";
	return {
		name: verb,
		summary: pausing
			? "Pause collab for a session or the whole device (nothing is reported)"
			: "Resume collab for a session or the whole device",
		description: [
			pausing
				? "global: no session reports anything new or is woken until `collab resume global`; messages and tasks are still received and kept (kept across restarts)."
				: "global: ends the device-wide pause; waiting items are reported by the sessions they go to.",
			pausing
				? "<session>: that running session takes nothing new (items go to other sessions or wait) until it is resumed or ends."
				: "<session>: that session takes items again, starting with what waited.",
			"Without an argument it lists the running sessions. Refused inside an agent harness.",
		].join("\n"),
		args: [
			{
				name: "target",
				description: "global, or a running session's name or instance id",
			},
		],
		async run(ctx, input: ParsedInput) {
			const [target, extra] = input.args;
			if (extra !== undefined) throw new UsageError("one target at most");
			refuseInAgent(ctx, verb);
			return withDispatcher(ctx, (d) => {
				const sessions = d.listInstances();
				if (target === undefined) {
					throw new UsageError(
						`name a session or "global" (collab ${verb} global). Running sessions: ${sessions.map(sessionLabel).join(", ") || "none"}`,
					);
				}
				if (target === "global") {
					const before = d.devicePausedAt();
					const waiting = d.unassignedItems().length;
					const at = d.setDevicePaused(pausing);
					const data = {
						scope: "device",
						paused: at !== null,
						since: at,
						changed: (before !== null) !== (at !== null),
						waiting,
					};
					ctx.out.result(data, () => {
						if (pausing) {
							return data.changed
								? "collab is paused on this device: no session reports anything new until `collab resume global`."
								: `collab was already paused on this device (since ${when(at)}).`;
						}
						return data.changed
							? `collab is resumed on this device. ${waiting} item${waiting === 1 ? "" : "s"} waited; sessions report them at their next prompt or when idle.`
							: "collab was not paused on this device.";
					});
					return 0;
				}
				const session = findSession(sessions, target);
				const before = session.pausedAt;
				const updated = d.setInstancePaused(session.instanceId, pausing);
				const waiting = pausing
					? 0
					: d.pendingFor(session.instanceId, { includeAcknowledged: false })
							.length;
				const data = {
					scope: "session",
					session: session.displayName,
					instanceId: session.instanceId,
					paused: updated.pausedAt !== null,
					since: updated.pausedAt,
					changed: (before !== null) !== (updated.pausedAt !== null),
					devicePaused: d.devicePausedAt() !== null,
					waiting,
				};
				ctx.out.result(data, () => {
					const label = sessionLabel(session);
					const device = data.devicePaused
						? " (collab is still paused on the whole device: collab resume global)"
						: "";
					if (pausing) {
						return data.changed
							? `collab is paused for session ${label}: it reports nothing new until \`collab resume ${sanitizeForTerminal(session.displayName)}\`.`
							: `session ${label} was already paused (since ${when(before)}).`;
					}
					return data.changed
						? `collab is resumed for session ${label}; ${waiting} item${waiting === 1 ? "" : "s"} waiting for it${device}.`
						: `session ${label} was not paused${device}.`;
				});
				return 0;
			});
		},
	};
}

export const pauseCommand: Command = make("pause");
export const resumeCommand: Command = make("resume");

/** Pause lines for `collab status` (device and paused running sessions). */
export function pauseStatus(d: Dispatcher): {
	device: number | null;
	sessions: { name: string; instanceId: string; since: number }[];
} {
	return {
		device: d.devicePausedAt(),
		sessions: d
			.listInstances()
			.filter((i) => i.pausedAt !== null)
			.map((i) => ({
				name: i.displayName,
				instanceId: i.instanceId,
				since: i.pausedAt ?? 0,
			})),
	};
}

export function pauseStatusText(p: ReturnType<typeof pauseStatus>): string {
	const parts: string[] = [];
	if (p.device !== null) parts.push(`whole device since ${when(p.device)}`);
	for (const s of p.sessions) {
		parts.push(
			`session ${sanitizeForTerminal(s.name)} (${s.instanceId.slice(0, 8)}) since ${when(s.since)}`,
		);
	}
	return parts.length === 0 ? "no" : parts.join("; ");
}
