import type { DeviceId } from "@collab-mcp/protocol";
import type { PolicyError } from "./errors.ts";

/**
 * What a rule governs. Designed to grow (e.g. "file" later); stored as text so
 * a newer client can add actions without a schema change. Readers ignore rows
 * whose action they do not know.
 */
export const POLICY_ACTIONS = ["message", "task"] as const;
export type PolicyAction = (typeof POLICY_ACTIONS)[number];

export const POLICY_EFFECTS = ["allow", "ask", "deny"] as const;
export type PolicyEffect = (typeof POLICY_EFFECTS)[number];

/** Groups a rule can target. Membership is decided locally, never by the server. */
export const POLICY_GROUPS = ["own_devices"] as const;
export type PolicyGroup = (typeof POLICY_GROUPS)[number];

export type PolicyScope =
	| { contact: DeviceId }
	| { group: PolicyGroup }
	| { default: true };

export type PolicyRuleOrigin = "user" | "default";

export interface PolicyRule {
	scope: PolicyScope;
	action: PolicyAction;
	effect: PolicyEffect;
	/**
	 * Whether the user checks the result before it is sent. Only meaningful for
	 * actions that produce a result (`task`); always false for other actions
	 * and for "deny" rules.
	 */
	resultCheck: boolean;
	/** Unix ms. 0 for the built-in fallback defaults (not stored). */
	createdAt: number;
	createdBy: PolicyRuleOrigin;
}

export interface PolicyRequest {
	/** Device id of the contact the item comes from. */
	deviceId: DeviceId;
	action: PolicyAction;
}

/**
 * Which level of the precedence chain produced the decision. "invalid_rule"
 * means a stored rule for this action could not be read; the decision is then
 * "deny" (fail closed) and `error` says why.
 */
export type PolicySource =
	| "contact"
	| "own_devices"
	| "default"
	| "invalid_rule";

/**
 * The outcome of evaluating the policy for one incoming item.
 *
 * Note for the dispatcher: a task is fully automatic only when
 * `effect === "allow" && !resultCheck`. An "allow" with `resultCheck: true`
 * still needs a user prompt when the task completes, so such a task may only
 * be routed to an instance that can prompt (not to a headless session).
 */
export type PolicyDecision =
	| {
			effect: PolicyEffect;
			/** Always false for "deny" and for actions without a result. */
			resultCheck: boolean;
			source: "contact" | "own_devices" | "default";
			matchedRule: PolicyRule;
			error?: undefined;
	  }
	| {
			effect: "deny";
			resultCheck: false;
			source: "invalid_rule";
			matchedRule?: undefined;
			/** PolicyError with code "invalid_rule": surface it to the user. */
			error: PolicyError;
	  };

/** Actions for which a result check is meaningful. */
export function actionHasResult(action: PolicyAction): boolean {
	return action === "task";
}
