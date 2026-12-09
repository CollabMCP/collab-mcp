// `collab focus`: the user sets what a session works on (spec/topics.md).
//
//   collab focus                         lists the running sessions and their focus
//   collab focus <session> <text...>     sets it (keeps a lock as it is)
//   collab focus <session> --clear       clears it
//   collab focus <session> [<text...>] --lock | --unlock
//
// A locked focus can only be changed here: the session's agent cannot change
// it. Refused inside an agent harness, like pause: inside a session the agent
// sets its own focus through its tool (confirmed in a dialog once the session
// has seen contact content).

import {
	createDispatcher,
	type Dispatcher,
	type SessionFocus,
} from "@collabmcp/client-core";
import type { CliContext, Command, ParsedInput } from "../command.ts";
import { openCliStore, toCliError } from "../device.ts";
import { CliError, UsageError } from "../errors.ts";
import {
	agentEnvironmentVar,
	sanitizeForTerminal,
} from "../prompt/terminal.ts";
import { findSession } from "./pause.ts";

const DEFAULT_MODE = "routed";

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

/** One line describing a focus, for humans. */
export function focusText(f: SessionFocus): string {
	if (f.text === null) return f.locked ? "none (locked)" : "none";
	const by = f.setBy ? `, set by the ${f.setBy}` : "";
	return `${JSON.stringify(sanitizeForTerminal(f.text))}${f.locked ? " (locked)" : ""}${by}`;
}

export const focusCommand: Command = {
	name: "focus",
	summary: "Show or set what a session works on (routes thread topics to it)",
	description: [
		"Without arguments: the running sessions and their focus.",
		"<session> <text>: sets the session's focus (one line, at most 200 bytes). New threads whose topic matches it go to that session.",
		"--clear removes it; --lock keeps the session's agent from changing it, --unlock allows it again.",
		"Refused inside an agent harness.",
	].join("\n"),
	args: [
		{ name: "session", description: "a running session's name or instance id" },
		{
			name: "text",
			description: "the focus text (the rest of the line)",
			variadic: true,
		},
	],
	flags: [
		{ name: "clear", type: "boolean", description: "remove the focus" },
		{
			name: "lock",
			type: "boolean",
			description: "the agent cannot change it",
		},
		{ name: "unlock", type: "boolean", description: "the agent may change it" },
	],
	async run(ctx, input: ParsedInput) {
		const [target, ...words] = input.args;
		const clear = input.flags.clear === true;
		const lock = input.flags.lock === true;
		const unlock = input.flags.unlock === true;
		if (lock && unlock) throw new UsageError("--lock or --unlock, not both");
		if (clear && words.length > 0)
			throw new UsageError("--clear takes no text");
		if (target === undefined && (clear || lock || unlock || words.length > 0)) {
			throw new UsageError("name the session (collab focus <session> ...)");
		}
		const agent = agentEnvironmentVar(ctx.env);
		if (agent !== undefined && target !== undefined) {
			throw new CliError(
				"focus_refused",
				`collab focus is refused inside an agent harness (${agent} is set): run it in your own terminal`,
			);
		}
		return withDispatcher(ctx, (d) => {
			const sessions = d.listInstances();
			if (target === undefined) {
				const data = sessions.map((i) => ({
					session: i.displayName,
					instanceId: i.instanceId,
					focus: d.focusOf(i.instanceId),
				}));
				ctx.out.result(data, () =>
					data.length === 0
						? "No running sessions."
						: data
								.map(
									(s) =>
										`${sanitizeForTerminal(s.session)} (${s.instanceId.slice(0, 8)}): ${focusText(s.focus)}`,
								)
								.join("\n"),
				);
				return 0;
			}
			const session = findSession(sessions, target);
			const before = d.focusOf(session.instanceId);
			const text = clear
				? null
				: words.length > 0
					? words.join(" ")
					: before.text;
			if (!clear && words.length === 0 && !lock && !unlock) {
				throw new UsageError(
					"give the focus text, --clear, --lock or --unlock",
				);
			}
			const after = d.setInstanceFocus(session.instanceId, {
				text,
				by: "user",
				...(lock ? { lock: true } : unlock ? { lock: false } : {}),
			});
			const data = {
				session: session.displayName,
				instanceId: session.instanceId,
				focus: after,
			};
			ctx.out.result(
				data,
				() =>
					`Focus of session ${sanitizeForTerminal(session.displayName)} (${session.instanceId.slice(0, 8)}): ${focusText(after)}.`,
			);
			return 0;
		});
	},
};
