export type PolicyErrorCode =
	/** A contact device id, action, effect or scope is malformed. */
	| "invalid_input"
	/** The approval response was not produced by the approval flow, or was already used. */
	| "approval_not_valid"
	/** The approval response expired or the policy changed since it was issued. */
	| "approval_stale"
	/** A stored rule could not be read; evaluation fails closed. */
	| "invalid_rule"
	/** The full result could not be written to the review file. */
	| "review_file_failed"
	/** The approval does not match this request (choice, contact or content). */
	| "approval_mismatch"
	/** The connector returned something that is not a valid answer to the prompt. */
	| "invalid_prompt_response";

const MESSAGES: Record<PolicyErrorCode, string> = {
	invalid_input: "invalid policy input",
	approval_not_valid: "the approval response is not valid",
	approval_mismatch: "the approval response does not match this request",
	invalid_prompt_response: "the user prompt returned an invalid response",
	approval_stale:
		"the approval expired or the policy changed since it was given",
	invalid_rule: "a stored policy rule is unreadable",
	review_file_failed: "could not write the result review file",
};

export class PolicyError extends Error {
	readonly code: PolicyErrorCode;

	constructor(code: PolicyErrorCode, detail?: string) {
		super(detail ? `${MESSAGES[code]} (${detail})` : MESSAGES[code]);
		this.name = "PolicyError";
		this.code = code;
	}
}
