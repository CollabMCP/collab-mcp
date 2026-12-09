import type { TaskHints } from "@collabmcp/protocol";
import { repoName, scoreTopic, type TopicMatch } from "./topic.ts";
import type {
	InstanceProfile,
	ItemKind,
	ReceivePolicy,
	ThreadHistoryEntry,
	ThreadPin,
} from "./types.ts";
import { folderName, normalizeGitRemote } from "./workspace.ts";

/*
 * Ranked assignment rules (routed mode). Every rule is a pure function over
 * the remaining candidates, the item and a context. Rules do not weigh: each
 * one only breaks the ties the previous ones left. Rule names are stable
 * identifiers (stored with assignments and in the rule order setting).
 */

export interface RuleItem {
	itemId: string;
	kind: ItemKind;
	senderDeviceId: string;
	threadId: string;
	needsDialog: boolean;
	hints: TaskHints;
}

export interface RuleContext {
	item: RuleItem;
	/** Pin of the item's thread, if any. */
	pin: ThreadPin | undefined;
	/** Thread history, newest first. */
	history: readonly ThreadHistoryEntry[];
	/**
	 * Every running instance, before exclusions (an instance being moved away
	 * from is not a candidate but still running).
	 */
	running: readonly InstanceProfile[];
	/**
	 * Instances that stopped responding but may still come back (see
	 * `InstanceProfile.goneAt`), and running ones the user paused (see
	 * `InstanceProfile.pausedAt`): an instance pin to one of them holds the
	 * item. `running` does not include paused instances.
	 */
	paused: readonly InstanceProfile[];
	/**
	 * The first hinted file of the item found in this workspace folder, or
	 * null. Precomputed outside the write lock; never touches the file system
	 * itself.
	 */
	hintedFile: (folder: string) => string | null;
	/** The focus text of an instance (spec/topics.md), or null. */
	focus: (instanceId: string) => string | null;
	now: number;
}

export type RuleOutcome =
	/** The rule has no opinion: candidates stay as they are. */
	| { kind: "abstain" }
	/**
	 * Keep only `keep` (non-empty). `positive` is true when the kept instances
	 * actively match (a reason worth reporting), false for a plain filter.
	 */
	| {
			kind: "narrow";
			keep: InstanceProfile[];
			positive: boolean;
			explanation: string;
	  }
	/** No candidate may take the item: it stays unassigned. */
	| { kind: "hold"; explanation: string };

export interface Rule {
	name: string;
	description: string;
	apply(candidates: readonly InstanceProfile[], ctx: RuleContext): RuleOutcome;
}

/** Longest hint text (code points) quoted in an explanation. */
export const MAX_QUOTED_LENGTH = 80;

/**
 * Quotes untrusted hint text for explanations: shortened to `max` code
 * points (never splitting a surrogate pair) and JSON-escaped.
 */
export function quote(text: string, max = MAX_QUOTED_LENGTH): string {
	const chars = [...text];
	const short =
		chars.length > max ? `${chars.slice(0, max - 3).join("")}...` : text;
	return JSON.stringify(short);
}

/**
 * Whether handling an item needs a dialog with the user, from the policy
 * decision: `ask` needs approval, and `allow` with a result check needs a
 * review when the result is ready. `deny` never reaches the dispatcher.
 */
export function deriveNeedsDialog(policy: ReceivePolicy): boolean {
	return (
		policy.effect === "ask" ||
		(policy.effect === "allow" && policy.resultCheck === true)
	);
}

/**
 * Whether an instance may take an item at all: a dialog item needs an
 * instance that can prompt, and a task needs an attended instance (can
 * prompt) or one registered with `acceptsUnattendedTasks`.
 */
export function canTake(
	item: Pick<RuleItem, "kind" | "needsDialog">,
	inst: Pick<InstanceProfile, "canPrompt" | "acceptsUnattendedTasks">,
): boolean {
	if (item.needsDialog && !inst.canPrompt) return false;
	if (item.kind === "task" && !inst.canPrompt && !inst.acceptsUnattendedTasks) {
		return false;
	}
	return true;
}

function narrow(
	candidates: readonly InstanceProfile[],
	keep: InstanceProfile[],
	explanation: string,
	positive = true,
): RuleOutcome {
	if (keep.length === 0) return { kind: "abstain" };
	if (!positive && keep.length === candidates.length)
		return { kind: "abstain" };
	return { kind: "narrow", keep, positive, explanation };
}

export const needsDialogRule: Rule = {
	name: "needs_dialog",
	description:
		"Filter: an item that needs a dialog only goes to instances that can prompt the user.",
	apply(candidates, ctx) {
		if (!ctx.item.needsDialog) return { kind: "abstain" };
		const keep = candidates.filter((c) => c.canPrompt);
		if (keep.length === 0) {
			return {
				kind: "hold",
				explanation:
					"needs a dialog with the user and no running instance can prompt",
			};
		}
		return narrow(
			candidates,
			keep,
			"only instance that can prompt the user",
			false,
		);
	},
};

export const unattendedTasksRule: Rule = {
	name: "unattended_tasks",
	description:
		"Filter: a task only goes to an attended instance (can prompt the user) or to one registered with acceptsUnattendedTasks.",
	apply(candidates, ctx) {
		if (ctx.item.kind !== "task") return { kind: "abstain" };
		const keep = candidates.filter(
			(c) => c.canPrompt || c.acceptsUnattendedTasks,
		);
		if (keep.length === 0) {
			return {
				kind: "hold",
				explanation:
					"a task needs an attended instance and no running instance can prompt the user or accepts unattended tasks",
			};
		}
		return narrow(
			candidates,
			keep,
			"only instance that is attended or accepts unattended tasks",
			false,
		);
	},
};

export const manualPinRule: Rule = {
	name: "manual_pin",
	description:
		"The user moved this thread to a folder or instance (folder pins hold the item until a session opens there; instance pins while that instance is not responding).",
	apply(candidates, ctx) {
		const pin = ctx.pin;
		if (!pin) return { kind: "abstain" };
		if (pin.targetKind === "instance") {
			const keep = candidates.filter((c) => c.instanceId === pin.target);
			const away = ctx.paused.find((p) => p.instanceId === pin.target);
			if (keep.length === 0 && away) {
				return {
					kind: "hold",
					explanation:
						away.pausedAt !== null && away.goneAt === null
							? `thread was moved to ${pin.targetLabel}, which is paused; waiting until it is resumed`
							: `thread was moved to ${pin.targetLabel}, which is not responding; waiting for it to come back`,
				};
			}
			return narrow(
				candidates,
				keep,
				`thread was moved here by the user (${pin.targetLabel})`,
			);
		}
		const keep = candidates.filter((c) =>
			c.workspace.folders.includes(pin.target),
		);
		if (keep.length > 0) {
			return narrow(
				candidates,
				keep,
				`thread was moved to folder ${pin.targetLabel} by the user`,
			);
		}
		const open = ctx.running.some((r) =>
			r.workspace.folders.includes(pin.target),
		);
		if (!open) {
			const pausedThere = ctx.paused.some(
				(p) =>
					p.pausedAt !== null &&
					p.goneAt === null &&
					p.workspace.folders.includes(pin.target),
			);
			return {
				kind: "hold",
				explanation: pausedThere
					? `thread was moved to folder ${pin.targetLabel}; the session there is paused`
					: `thread was moved to folder ${pin.targetLabel}; no session is open there`,
			};
		}
		return { kind: "abstain" };
	},
};

export const gitRemoteRule: Rule = {
	name: "git_remote",
	description:
		"Strong workspace match: a git remote of the instance equals the hinted repo remote (normalized).",
	apply(candidates, ctx) {
		const hint = ctx.item.hints.repoRemote;
		if (!hint) return { kind: "abstain" };
		const want = normalizeGitRemote(hint);
		if (!want) return { kind: "abstain" };
		const keep = candidates.filter((c) =>
			c.workspace.gitRemotes.some((r) => normalizeGitRemote(r) === want),
		);
		return narrow(
			candidates,
			keep,
			`same git remote as the item ${quote(want)}`,
		);
	},
};

export const threadAffinityRule: Rule = {
	name: "thread_affinity",
	description: "The running instance that most recently handled this thread.",
	apply(candidates, ctx) {
		for (const entry of ctx.history) {
			const hit = candidates.find((c) => c.instanceId === entry.instanceId);
			if (hit) {
				return narrow(
					candidates,
					[hit],
					`handled this thread most recently (${hit.displayName})`,
				);
			}
		}
		return { kind: "abstain" };
	},
};

export const projectNameRule: Rule = {
	name: "project_name",
	description:
		"Weaker workspace match: the hinted project name equals a workspace folder name (case-insensitive).",
	apply(candidates, ctx) {
		const name = ctx.item.hints.projectName;
		if (!name) return { kind: "abstain" };
		const want = name.toLowerCase();
		const keep = candidates.filter((c) =>
			c.workspace.folders.some((f) => folderName(f).toLowerCase() === want),
		);
		return narrow(
			candidates,
			keep,
			`project name ${quote(name)} matches the workspace folder`,
		);
	},
};

export const fileInWorkspaceRule: Rule = {
	name: "file_in_workspace",
	description:
		"Weaker workspace match: a hinted file path exists inside a workspace folder.",
	apply(candidates, ctx) {
		const paths = ctx.item.hints.filePaths ?? [];
		if (paths.length === 0) return { kind: "abstain" };
		let first: string | null = null;
		const keep = candidates.filter((c) => {
			for (const folder of c.workspace.folders) {
				const found = ctx.hintedFile(folder);
				if (found !== null) {
					first ??= found;
					return true;
				}
			}
			return false;
		});
		return narrow(
			candidates,
			keep,
			`mentioned file ${quote(first ?? "")} exists in the workspace`,
		);
	},
};

export const topicRule: Rule = {
	name: "topic",
	description:
		"Weaker workspace match: words of the thread's topic match the session's focus or its folder and repository names (attended sessions only).",
	apply(candidates, ctx) {
		const topic = ctx.item.hints.topic;
		if (!topic) return { kind: "abstain" };
		// A topic only ever pulls a thread toward an attended session: an
		// unattended worker or a headless session gets threads through the
		// precise rules or a pin, never because of its focus.
		let best: { c: InstanceProfile; m: TopicMatch }[] = [];
		for (const c of candidates) {
			if (!c.canPrompt || c.acceptsUnattendedTasks) continue;
			const m = scoreTopic(topic, {
				focus: ctx.focus(c.instanceId),
				folderNames: c.workspace.folders.map(folderName),
				repoNames: c.workspace.gitRemotes.map(repoName),
			});
			if (m === null) continue;
			const top = best[0]?.m.score ?? 0;
			if (m.score > top) best = [{ c, m }];
			else if (m.score === top) best.push({ c, m });
		}
		const first = best[0];
		if (!first) return { kind: "abstain" };
		const via =
			first.m.via.kind === "focus"
				? `the session's focus ${quote(first.m.via.text)}`
				: `the ${first.m.via.kind} ${quote(first.m.via.name)}`;
		return narrow(
			candidates,
			best.map((b) => b.c),
			`topic ${quote(topic)} matches ${via}`,
		);
	},
};

export const recentActivityRule: Rule = {
	name: "recent_activity",
	description: "The instance with the most recent user activity.",
	apply(candidates) {
		let best: number | null = null;
		for (const c of candidates) {
			const t = c.lastUserActivityAt;
			if (t !== null && (best === null || t > best)) best = t;
		}
		if (best === null) return { kind: "abstain" };
		const keep = candidates.filter((c) => c.lastUserActivityAt === best);
		return narrow(candidates, keep, "most recent user activity");
	},
};

/** All rules, defined in one place. */
export const RULES: readonly Rule[] = [
	needsDialogRule,
	unattendedTasksRule,
	manualPinRule,
	gitRemoteRule,
	threadAffinityRule,
	projectNameRule,
	fileInWorkspaceRule,
	topicRule,
	recentActivityRule,
];

export const RULE_NAMES: readonly string[] = RULES.map((r) => r.name);

/**
 * Safety filters, not preferences: they always run first, in this order,
 * whatever the configured order says.
 */
export const SAFETY_RULES: readonly Rule[] = [
	needsDialogRule,
	unattendedTasksRule,
];

/** Default order (the safety filters first). */
export const DEFAULT_RULE_ORDER: readonly string[] = [
	"needs_dialog",
	"unattended_tasks",
	"manual_pin",
	"git_remote",
	"thread_affinity",
	"project_name",
	"file_in_workspace",
	"topic",
	"recent_activity",
];

/** Pseudo rule names used when no listed rule decided. */
export const TIE_BREAK_RULE = "lowest_instance_id";
export const ONLY_INSTANCE_RULE = "only_instance";
export const NO_INSTANCE_RULE = "no_instance";

/**
 * Resolves a configured order to rules: unknown names are skipped (a newer
 * client may know more rules), duplicates are dropped and the safety filters
 * (`needs_dialog`, `unattended_tasks`) are forced to the front. Other rules
 * missing from the list are disabled.
 */
export function resolveRuleOrder(order: readonly string[]): Rule[] {
	const byName = new Map(RULES.map((r) => [r.name, r]));
	const out: Rule[] = [...SAFETY_RULES];
	for (const name of order) {
		const rule = byName.get(name);
		if (rule && !out.includes(rule)) out.push(rule);
	}
	return out;
}

export interface TraceStep {
	rule: string;
	outcome: "abstain" | "narrow" | "hold";
	remaining: string[];
}

export interface Decision {
	/** Chosen instance, or null when the item stays unassigned. */
	instanceId: string | null;
	rule: string;
	explanation: string;
	trace: TraceStep[];
}

/**
 * Runs the rules over the candidates. The deciding rule is the first one
 * after which exactly one candidate is left (a filter only counts when it
 * actually removed someone); when one candidate was left from the start and
 * no rule matched it, the rule is `only_instance`; when several are left
 * after all rules, the lowest instance id wins (`lowest_instance_id`).
 */
export function decide(
	candidates: readonly InstanceProfile[],
	ctx: RuleContext,
	rules: readonly Rule[],
): Decision {
	const trace: TraceStep[] = [];
	let set = [...candidates].sort((a, b) =>
		a.instanceId < b.instanceId ? -1 : a.instanceId > b.instanceId ? 1 : 0,
	);
	if (set.length === 0) {
		return {
			instanceId: null,
			rule: NO_INSTANCE_RULE,
			explanation: "no running instance can take it",
			trace,
		};
	}
	let lastReason: string | null = null;
	for (const rule of rules) {
		const before = set.length;
		const out = rule.apply(set, ctx);
		if (out.kind === "hold") {
			trace.push({ rule: rule.name, outcome: "hold", remaining: [] });
			return {
				instanceId: null,
				rule: rule.name,
				explanation: out.explanation,
				trace,
			};
		}
		if (out.kind === "abstain") {
			trace.push({
				rule: rule.name,
				outcome: "abstain",
				remaining: set.map((c) => c.instanceId),
			});
			continue;
		}
		set = out.keep;
		if (out.positive) lastReason = out.explanation;
		trace.push({
			rule: rule.name,
			outcome: "narrow",
			remaining: set.map((c) => c.instanceId),
		});
		const only = set[0];
		if (set.length === 1 && only && (out.positive || before > 1)) {
			return {
				instanceId: only.instanceId,
				rule: rule.name,
				explanation: out.explanation,
				trace,
			};
		}
	}
	const first = set[0];
	if (!first) throw new Error("unreachable: empty candidate set");
	if (set.length === 1) {
		return {
			instanceId: first.instanceId,
			rule: ONLY_INSTANCE_RULE,
			explanation: lastReason ?? "only eligible instance",
			trace,
		};
	}
	return {
		instanceId: first.instanceId,
		rule: TIE_BREAK_RULE,
		explanation: `${lastReason ? `${lastReason}; ` : ""}tie between ${set.length} instances, picked the lowest instance id`,
		trace,
	};
}
