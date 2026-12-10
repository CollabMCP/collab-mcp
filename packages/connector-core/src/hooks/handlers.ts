// Hook handlers for harness sessions, built on the neutral hook model
// and client-core. They only read the device store (plus reportActivity
// and the small per-instance hook state) and print metadata summaries:
// counts, kinds and sender names, never item content.
//
// - session-start: items waiting for this session (nothing else: device-wide
//   counts and connection state stay in the status line).
// - user-prompt-submit: reports activity for the instance; what arrived for
//   THIS instance since the hooks last reported.
// - stop: when items arrived for this instance during the turn, continue
//   the turn once so the agent reads messages and updates to the user and
//   opens task requests (the approval dialog). No contact names in the
//   stop feedback (counts, instructions and item ids only).
//
// Every output ends with nextStepsText: the agent acts on the items right
// away instead of asking the user whether to read or open them; the policy
// and the dialogs the tools show are the user's decisions.

import {
	appendHookLog,
	describeError,
	type HookEventName,
	type HookHandler,
	type HookHandlerContext,
	type HookInput,
	type HookResult,
} from "@collabmcp/cli";
import {
	groupNameOf,
	pendingGroupDecisions,
	readReportStyle,
} from "@collabmcp/client-core";
import { noteExposure } from "../mcp/format.ts";
import { type ResolveOptions, resolveHookInstance } from "./instance.ts";
import { claimNewItems, newItemsFor, pauseOf } from "./pending.ts";
import { claimKeys, pruneHookStates } from "./state.ts";
import { type DeviceView, openDeviceView } from "./store.ts";
import {
	countItems,
	countsText,
	nextStepsText,
	pauseNoticeText,
	pauseUserText,
	renderSummary,
	type SummaryItem,
	youHaveText,
} from "./summary.ts";

export interface HookHandlerOptions {
	/** Harness id (HarnessProfile.id): hook state folder and instance filter. */
	harnessId: string;
	/** How a session without a matching session id finds its instance. */
	resolve?: Pick<
		ResolveOptions,
		"ancestry" | "workspace" | "ancestryNeedsWorkspace"
	>;
	/** Harness-specific work at session start (best effort, errors logged). */
	onSessionStart?: (ctx: HookHandlerContext) => void;
	/** Log code of a failed onSessionStart (default "session_start_failed"). */
	onSessionStartLogCode?: string;
	/** Opens the device store; default `openDeviceView` (undefined: nothing to report). */
	openView?: (ctx: HookHandlerContext) => Promise<DeviceView | undefined>;
	now?: () => number;
	/** Ancestor pids of the hook process, closest first (default: walk /proc or ps). */
	ancestors?: () => readonly number[];
	/** How the user resumes collab in this harness (pause notice). */
	resumeHint?: string;
	/**
	 * A harness-specific line for the user (e.g. a feature that does not run
	 * in this harness version), shown at the next prompt once per instance
	 * (`key` names it in the hook state). Our own text only.
	 */
	promptNotice?: (
		ctx: HookHandlerContext,
	) => { key: string; text: string } | undefined;
}

/** Resume hint when the harness has nothing better. */
export const DEFAULT_RESUME_HINT =
	'ask the agent to resume collab (the user confirms in a dialog) or run "collab resume" in a terminal';

/** "2026-11-18 14:02 UTC" (an unknown start: "an unknown time"). */
export function pauseTimeText(at: number): string {
	if (at <= 1) return "an unknown time";
	return `${new Date(at).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

export type HookHandlers = Record<HookEventName, HookHandler>;

function budgetOf(ctx: HookHandlerContext): number {
	return ctx.limits.maxContextChars ?? 10_000;
}

export function createHookHandlers(options: HookHandlerOptions): HookHandlers {
	const now = options.now ?? Date.now;
	const openView =
		options.openView ??
		((ctx: HookHandlerContext) =>
			openDeviceView({
				harnessId: options.harnessId,
				env: ctx.env,
				platform: ctx.platform,
				now,
			}));

	function log(
		ctx: HookHandlerContext,
		event: HookEventName,
		code: string,
		detail?: string,
	): void {
		appendHookLog(
			{ event, code, ...(detail !== undefined ? { detail } : {}) },
			{ env: ctx.env, platform: ctx.platform },
		);
	}

	/**
	 * The session's instance: by session id, else by harness pid ancestry or
	 * workspace (then the new session id is moved to it). Logs which way
	 * matched when it was not the session id, and an unresolved session
	 * (ids and paths are never logged).
	 */
	function resolveInstance(
		view: DeviceView,
		input: HookInput,
		event: HookEventName,
		ctx: HookHandlerContext,
	): string | undefined {
		if (input.instanceId) return input.instanceId;
		const found = resolveHookInstance(
			view,
			{
				harnessSessionId: input.harnessSessionId,
				workspace: input.workspace,
			},
			{
				...options.resolve,
				...(options.ancestors ? { ancestors: options.ancestors } : {}),
				// A new session's server registers under the startup id.
				sessionOnly:
					event === "session-start" && input.payload.source === "startup",
				onRebindError: (error) =>
					log(ctx, event, "instance_rebind_failed", describeError(error).code),
			},
		);
		if (found && found.via !== "session") {
			log(ctx, event, "instance_rebound", found.via);
		}
		// At startup the MCP server may simply not have registered yet.
		if (!found && input.harnessSessionId && event !== "session-start") {
			log(ctx, event, "instance_unresolved");
		}
		return found?.instanceId;
	}

	async function withView(
		ctx: HookHandlerContext,
		fn: (view: DeviceView) => HookResult,
	): Promise<HookResult> {
		const view = await openView(ctx);
		if (!view) return {};
		try {
			if (ctx.signal.aborted) return {};
			return fn(view);
		} finally {
			view.close();
		}
	}

	/**
	 * New items of the instance (waiting items, updates on tasks it sent),
	 * claimed atomically so no other hook, watcher or channel reports them
	 * again. The state is best effort: when it cannot be written the items
	 * are still reported and the failure is logged.
	 */
	function takeNew(
		view: DeviceView,
		instanceId: string,
		event: HookEventName,
		ctx: HookHandlerContext,
	): SummaryItem[] {
		const options = {
			now: now(),
			onUpdatesError: (error: unknown) =>
				log(ctx, event, "updates_failed", describeError(error).code),
		};
		try {
			return claimNewItems(view, instanceId, options);
		} catch (error) {
			// Unwritable state: report anyway (at worst again next time). The
			// watcher instead stays quiet, or it would wake again and again.
			log(ctx, event, "state_write_failed", describeError(error).code);
			return newItemsFor(view, instanceId, options).items;
		}
	}

	/**
	 * While paused: the notice for the agent and the line for the user the
	 * first time for this pause (an empty result after that: nothing is
	 * reported); undefined when not paused.
	 */
	function pauseNotice(
		view: DeviceView,
		instanceId: string,
	): HookResult | undefined {
		const p = pauseOf(view, instanceId);
		if (!p) return undefined;
		const scope = p.device !== null ? "device" : "session";
		const at = p.device ?? p.session;
		if (at === null) return undefined;
		let claimed: string[];
		try {
			claimed = claimKeys(
				view.stateDir,
				instanceId,
				[`pause:${scope}:${at}`],
				now(),
			);
		} catch {
			// Unwritable state: tell rather than stay silent.
			claimed = ["pause"];
		}
		if (claimed.length === 0) return {};
		const hint = options.resumeHint ?? DEFAULT_RESUME_HINT;
		const since = pauseTimeText(at);
		return {
			context: pauseNoticeText(scope, since, hint),
			userNotice: pauseUserText(scope, since, hint),
		};
	}

	const sessionStart: HookHandler = (input, ctx) => {
		try {
			options.onSessionStart?.(ctx);
		} catch (error) {
			log(
				ctx,
				"session-start",
				options.onSessionStartLogCode ?? "session_start_failed",
				describeError(error).code,
			);
		}
		return withView(ctx, (view) => {
			pruneHookStates(view.stateDir, now());
			const instanceId = resolveInstance(view, input, "session-start", ctx);
			// Before the MCP server registered this session there is nothing
			// of its own to report: the first prompt (or the watcher) does it.
			if (!instanceId) return {};
			const mine = takeNew(view, instanceId, "session-start", ctx);
			if (mine.length === 0) return {};
			const context = renderSummary({
				head: `collab: you have ${youHaveText(countItems(mine))} for this session.`,
				tail: nextStepsText(mine, { style: readReportStyle(view.store.db) }),
				items: mine,
				contacts: view.contacts,
				groupName: (id) => groupNameOf(view.store.db, id),
				budget: budgetOf(ctx),
			});
			noteExposure(view.dispatcher, instanceId, context);
			return context ? { context } : {};
		});
	};

	const userPromptSubmit: HookHandler = (input, ctx) =>
		withView(ctx, (view) => {
			const instanceId = resolveInstance(
				view,
				input,
				"user-prompt-submit",
				ctx,
			);
			if (!instanceId) return {};
			const d = view.dispatcher;
			if (d.mode === "routed") {
				try {
					d.reportActivity(instanceId);
				} catch {
					// Activity is a ranking hint; never fail the prompt for it.
				}
			}
			const once = oneTimeNotice(view, instanceId, ctx);
			const withOnce = (r: HookResult): HookResult =>
				once
					? {
							...r,
							userNotice: r.userNotice ? `${r.userNotice} ${once}` : once,
						}
					: r;
			const notice = pauseNotice(view, instanceId);
			if (notice !== undefined) return withOnce(notice);
			const decisions = groupDecisionNotice(view, instanceId);
			const withDecisions = (r: HookResult): HookResult =>
				decisions
					? withOnce({
							...r,
							context: r.context ? `${r.context}\n${decisions}` : decisions,
						})
					: withOnce(r);
			const fresh = takeNew(view, instanceId, "user-prompt-submit", ctx);
			if (fresh.length === 0) return withDecisions({});
			const context = renderSummary({
				head: `collab: new for this session: you have ${youHaveText(countItems(fresh))}.`,
				tail: nextStepsText(fresh, { style: readReportStyle(view.store.db) }),
				items: fresh,
				contacts: view.contacts,
				groupName: (id) => groupNameOf(view.store.db, id),
				budget: budgetOf(ctx),
			});
			noteExposure(view.dispatcher, instanceId, context);
			return withDecisions(context ? { context } : {});
		});

	/**
	 * Group invitations and add requests that wait for the user, told once per
	 * session each. Counts and our own words only (names stay in the tool).
	 */
	function groupDecisionNotice(
		view: DeviceView,
		instanceId: string,
	): string | undefined {
		try {
			const { invites, requests, reviews } = pendingGroupDecisions(
				view.store.db,
			);
			const keys = [
				...invites.map(
					(i) => `group-invite:${i.groupId}:${i.inviterDevice}:${i.itemId}`,
				),
				...requests.map((r) => `group-request:${r.groupId}:${r.requestId}`),
				...reviews.map((r) => `group-review:${r.groupId}:${r.deviceId}`),
			];
			if (keys.length === 0) return undefined;
			const claimed = claimKeys(view.stateDir, instanceId, keys, now());
			if (claimed.length === 0) return undefined;
			const nInvites = claimed.filter((k) =>
				k.startsWith("group-invite:"),
			).length;
			const nReviews = claimed.filter((k) =>
				k.startsWith("group-review:"),
			).length;
			const nRequests = claimed.length - nInvites - nReviews;
			const parts = [
				nInvites > 0 ? `${nInvites} group invitation(s)` : "",
				nRequests > 0
					? `${nRequests} request(s) to add someone to a group you administer`
					: "",
				nReviews > 0
					? `${nReviews} device(s) added to a group by one of the user's removed devices (keep or remove)`
					: "",
			].filter((p) => p !== "");
			return `collab: ${parts.join(" and ")} wait for the user's decision. Tell the user (groups action list or show); only the user decides, in the dialog of groups action accept/decline, approve/reject or keep/remove.`;
		} catch {
			return undefined;
		}
	}

	/**
	 * The harness's one-time line for the user (promptNotice), the first
	 * time it applies to this instance; undefined after that or when none.
	 */
	function oneTimeNotice(
		view: DeviceView,
		instanceId: string,
		ctx: HookHandlerContext,
	): string | undefined {
		let notice: { key: string; text: string } | undefined;
		try {
			notice = options.promptNotice?.(ctx);
		} catch {
			notice = undefined;
		}
		if (!notice) return undefined;
		try {
			const claimed = claimKeys(
				view.stateDir,
				instanceId,
				[`notice:${notice.key}`],
				now(),
			);
			return claimed.length > 0 ? notice.text : undefined;
		} catch {
			// Unwritable state: stay quiet rather than repeat it every prompt.
			return undefined;
		}
	}

	const stop: HookHandler = (input, ctx) =>
		withView(ctx, (view) => {
			// Continue a turn at most once: after a continuation, new items
			// wait for the next prompt (harnesses cap such loops too).
			if (input.alreadyContinued) return {};
			const instanceId = resolveInstance(view, input, "stop", ctx);
			if (!instanceId) return {};
			const fresh = takeNew(view, instanceId, "stop", ctx);
			if (fresh.length === 0) return {};
			// No contact-chosen names in the most authoritative text we inject
			// (they show at the next prompt or in the inbox): counts, our own
			// instructions and item ids only. The continued turn reads and
			// reports the items (the user wants arrivals reported without a
			// question); contact content stays framed as untrusted data and the
			// agent never replies without the user (CONTACT_CONTENT_RULE).
			const continueReason = renderSummary({
				head: `collab: new items arrived for this session during this turn: ${countsText(countItems(fresh))}.`,
				tail: nextStepsText(fresh, { style: readReportStyle(view.store.db) }),
				items: [],
				contacts: undefined,
				budget: budgetOf(ctx),
			});
			return continueReason ? { continueReason } : {};
		});

	return {
		"session-start": sessionStart,
		"user-prompt-submit": userPromptSubmit,
		stop,
	};
}
