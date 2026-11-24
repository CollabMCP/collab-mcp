// User prompt request interface: the client core asks a structured question,
// the connector shows it (e.g. an elicitation dialog) or declares it cannot.
// Implementations live in connectors and the CLI, never in client-core.
//
// Every text shown in a prompt outside the fields marked untrusted is produced
// by the client core from verified local data (contact directory, stored
// rules), not by the model, so an agent cannot talk the user into a decision
// with misleading wording.
//
// Rendering contract for connectors:
// - Show the core-generated fields (contact `display`, `notice`, `summary`,
//   `description`) first and as plain text.
// - Render contact- or agent-supplied text (fields marked untrusted) after
//   them, inside one clearly delimited block labelled as untrusted content,
//   so it can never appear above or among the core-generated fields.
// - Never drop the "not shown" information: when an excerpt is partial, the
//   dialog must say how much is not shown (the `notice` / `summary` text does).

export const TASK_APPROVAL_OPTIONS = [
	"allow_once",
	"always_allow",
	"decline",
] as const;
export type TaskApprovalChoice = (typeof TASK_APPROVAL_OPTIONS)[number];

/** "edit" is not offered in the MVP. */
export const RESULT_CHECK_OPTIONS = ["send", "cancel"] as const;
export type ResultCheckChoice = (typeof RESULT_CHECK_OPTIONS)[number];

/** Options of a question check (a question to the task sender). */
export const QUESTION_CHECK_OPTIONS = ["send", "cancel"] as const;
export type QuestionCheckChoice = (typeof QUESTION_CHECK_OPTIONS)[number];

/** Options of a content check (outgoing content to a contact with a checked task open). */
export const CONTENT_CHECK_OPTIONS = ["send", "cancel"] as const;
export type ContentCheckChoice = (typeof CONTENT_CHECK_OPTIONS)[number];

/** What a content check is about. */
export const CONTENT_CHECK_KINDS = [
	"message",
	"task",
	"answer",
	"signal",
] as const;
export type ContentCheckWhat = (typeof CONTENT_CHECK_KINDS)[number];

export const POLICY_CHANGE_OPTIONS = ["confirm", "reject"] as const;
export type PolicyChangeChoice = (typeof POLICY_CHANGE_OPTIONS)[number];

/** A contact as shown in a prompt, resolved from the local contact directory. */
export interface PromptContact {
	/**
	 * Core-generated one-line rendering to show: the local name escaped and
	 * quoted, followed by the device id (and ", own device" when confirmed), or
	 * the device id alone when there is no visible local name.
	 */
	display: string;
	/** Sanitized local name (unescaped); the device id when hasLocalName is false. */
	localName: string;
	hasLocalName: boolean;
	deviceId: string;
	/** True only when the user confirmed locally that this is an own device. */
	ownDevice: boolean;
}

export interface TaskApprovalPrompt {
	kind: "task_approval";
	sender: PromptContact;
	/** Contact-supplied (untrusted), sanitized, one line. */
	title: string;
	/** Contact-supplied (untrusted), sanitized head excerpt. */
	instructionsExcerpt: string;
	/** Length of the full instructions in characters (code points). */
	instructionsLength: number;
	/** Characters after the excerpt that are not shown (0 when complete). */
	instructionsNotShown: number;
	/** Invisible or control characters removed from the instructions. */
	instructionsHidden: number;
	/** Core-generated sentence about sender and what is not shown. */
	notice: string;
	/**
	 * Owner-only (0600) file with the full request (title and instructions;
	 * control characters written as visible escapes), for inspection before
	 * approving. Deleted once the prompt is answered. Null when the store has
	 * no data dir (previews, tests).
	 */
	requestFile: string | null;
	options: readonly TaskApprovalChoice[];
	/** Initial state of the "check the result before sending" toggle. */
	resultCheckDefault: boolean;
}

export interface ResultCheckPrompt {
	kind: "result_check";
	/** Who receives the result. */
	recipient: PromptContact;
	/** Contact-supplied (untrusted), sanitized, one line. */
	taskTitle: string;
	/** Whether the result reports the task as completed or failed. */
	resultStatus: "completed" | "failed";
	/**
	 * Error code sent with a failed result, or null. Produced by the agent
	 * (untrusted); lowercase snake_case, at most 64 characters.
	 */
	errorCode: string | null;
	/**
	 * File announcement sent with the result, or null. `name` is produced by
	 * the agent (untrusted), sanitized, one line; `size` in bytes.
	 */
	filePending: { name: string; size: number } | null;
	/** Size of the full result output that "send" sends. */
	resultCharacters: number;
	resultBytes: number;
	/** Produced by the agent (untrusted), sanitized head excerpt. */
	resultHead: string;
	/** Sanitized tail excerpt; "" when the head shows everything. */
	resultTail: string;
	/** Characters between head and tail that are not shown (0 when complete). */
	resultNotShown: number;
	/** Invisible or control characters removed from the excerpts. */
	resultHidden: number;
	/**
	 * Owner-only (0600) file with the full result, for inspection before
	 * sending. Deleted once the prompt is answered. Without error code and
	 * file announcement it holds the output exactly; otherwise a short header
	 * with those fields, then the output.
	 */
	resultFile: string;
	/**
	 * SHA-256 (hex) of the file content, so of everything that is sent
	 * (output, error code, file announcement); a "send" answer must echo it.
	 */
	resultSha256: string;
	/** Core-generated sentence: recipient, size, what is not shown, file. */
	summary: string;
	options: readonly ResultCheckChoice[];
}

/**
 * Check of a question the agent wants to ask the task sender, shown when the
 * task's result check is on (everything that leaves the task is checked).
 */
export interface QuestionCheckPrompt {
	kind: "question_check";
	/** Who receives the question (the contact that sent the task). */
	recipient: PromptContact;
	/** Contact-supplied (untrusted), sanitized, one line. */
	taskTitle: string;
	/** Size of the full question that "send" sends. */
	questionCharacters: number;
	questionBytes: number;
	/** Produced by the agent (untrusted), sanitized head excerpt. */
	questionHead: string;
	/** Sanitized tail excerpt; "" when the head shows everything. */
	questionTail: string;
	/** Characters between head and tail that are not shown (0 when complete). */
	questionNotShown: number;
	/** Invisible or control characters removed from the excerpts. */
	questionHidden: number;
	/**
	 * Owner-only (0600) file with the full question, for inspection before
	 * sending. Deleted once the prompt is answered.
	 */
	questionFile: string;
	/** SHA-256 (hex) of the full question; a "send" answer must echo it. */
	questionSha256: string;
	/** Core-generated sentence: recipient, size, what is not shown, file. */
	summary: string;
	options: readonly QuestionCheckChoice[];
}

/**
 * Check of other content the agent wants to send to a contact while a task
 * from that contact with the result check on is open on this device: a
 * message, a task request or an answer to a question. Without it the agent
 * could send the data the result check guards through another tool.
 */
export interface ContentCheckPrompt {
	kind: "content_check";
	/** Who receives the content. */
	recipient: PromptContact;
	what: ContentCheckWhat;
	/** Contact-supplied (untrusted), sanitized, one line: the open checked task. */
	taskTitle: string;
	/** Number of open tasks from this contact with the result check on. */
	checkedTasks: number;
	/** Size of the full content that "send" sends. */
	contentCharacters: number;
	contentBytes: number;
	/** Produced by the agent (untrusted), sanitized head excerpt. */
	contentHead: string;
	/** Sanitized tail excerpt; "" when the head shows everything. */
	contentTail: string;
	/** Characters between head and tail that are not shown (0 when complete). */
	contentNotShown: number;
	/** Invisible or control characters removed from the excerpts. */
	contentHidden: number;
	/**
	 * Owner-only (0600) file with the full content, for inspection before
	 * sending. Deleted once the prompt is answered.
	 */
	contentFile: string;
	/** SHA-256 (hex) of the full content; a "send" answer must echo it. */
	contentSha256: string;
	/** Core-generated sentence: why, recipient, size, what is not shown, file. */
	summary: string;
	options: readonly ContentCheckChoice[];
}

/** What a policy change applies to, as structured fields. */
export type PolicyChangeSubject =
	| { scope: "contact"; contact: PromptContact }
	| { scope: "group"; group: string }
	| { scope: "default" };

export type PolicyChangeRisk =
	| "tasks_without_asking"
	| "results_without_check"
	| "messages_without_asking";

export interface PolicyChangePrompt {
	kind: "policy_change";
	subject: PolicyChangeSubject;
	action: string;
	/** Human-readable description of the change, generated by the client core. */
	description: string;
	/**
	 * Who asked for the change: "agent" when the model proposed it (a tool
	 * call), "user" when the user started it outside the model (CLI).
	 */
	proposedBy: "agent" | "user";
	/** Core-generated, a few words for the first lines: the rule that applies now. */
	currentText?: string;
	/** Core-generated, a few words: what applies after ("New: ...", "Afterwards: ..."). */
	newText?: string;
	/** What the change loosens, as structured flags (the warnings say it in words). */
	risks?: readonly PolicyChangeRisk[];
	/**
	 * Core-generated warnings, one sentence each, when the change makes tasks
	 * run without asking, results go out without a check, messages reach the
	 * agent without asking, or when it applies to every contact or every own
	 * device. Empty for a change that loosens nothing.
	 */
	warnings: readonly string[];
	options: readonly PolicyChangeChoice[];
}

export type UserPromptRequest =
	| TaskApprovalPrompt
	| ResultCheckPrompt
	| QuestionCheckPrompt
	| ContentCheckPrompt
	| PolicyChangePrompt;
export type UserPromptKind = UserPromptRequest["kind"];

export interface TaskApprovalAnswer {
	kind: "task_approval";
	choice: TaskApprovalChoice;
	/**
	 * State of the result check toggle when the user answered. Required for
	 * allow_once and always_allow; may be omitted for decline.
	 */
	resultCheck?: boolean;
}

export interface ResultCheckAnswer {
	kind: "result_check";
	choice: ResultCheckChoice;
	/** Required for "send": the `resultSha256` of the prompt being answered. */
	resultSha256?: string;
}

export interface QuestionCheckAnswer {
	kind: "question_check";
	choice: QuestionCheckChoice;
	/** Required for "send": the `questionSha256` of the prompt being answered. */
	questionSha256?: string;
}

export interface ContentCheckAnswer {
	kind: "content_check";
	choice: ContentCheckChoice;
	/** Required for "send": the `contentSha256` of the prompt being answered. */
	contentSha256?: string;
}

export interface PolicyChangeAnswer {
	kind: "policy_change";
	choice: PolicyChangeChoice;
}

/** The user closed the prompt without answering (or it timed out). */
export interface PromptDismissed {
	kind: UserPromptKind;
	dismissed: true;
}

export interface UserPromptAnswers {
	task_approval: TaskApprovalAnswer;
	result_check: ResultCheckAnswer;
	question_check: QuestionCheckAnswer;
	content_check: ContentCheckAnswer;
	policy_change: PolicyChangeAnswer;
}

/** The response to a request of kind `K`: its answer, or dismissed. */
export type UserPromptResponse<K extends UserPromptKind = UserPromptKind> =
	| UserPromptAnswers[K]
	| PromptDismissed;

export interface UserPrompter {
	/**
	 * False when no user can be asked right now (e.g. a headless run). The core
	 * then refuses actions that need the user instead of guessing.
	 */
	canPrompt(): boolean;
	ask<R extends UserPromptRequest>(
		request: R,
	): Promise<UserPromptResponse<R["kind"]>>;
}
