// The only code that writes policy rules (besides the seeding migration).
// Every write follows a user confirmation obtained through a UserPrompter:
// either a policy_change prompt answered "confirm", or the "always allow"
// option of a task approval prompt. Nothing here takes a confirmation from the
// caller as a plain value, so an agent (or a message it read) cannot change
// the policy by itself, provided the conditions in README.md hold (the
// connector exposes no raw store access and its prompter shows a dialog the
// model cannot answer).

import type { DeviceId } from "@collabmcp/protocol";
import type { Db } from "../store/db.ts";
import {
	type ContactDirectory,
	type ResolvedContact,
	resolveContact,
} from "./contacts.ts";
import { PolicyError } from "./errors.ts";
import {
	CONTENT_CHECK_KINDS,
	CONTENT_CHECK_OPTIONS,
	type ContentCheckPrompt,
	type ContentCheckWhat,
	POLICY_CHANGE_OPTIONS,
	type PolicyChangeAnswer,
	type PolicyChangePrompt,
	type PolicyChangeRisk,
	type PolicyChangeSubject,
	type PromptContact,
	QUESTION_CHECK_OPTIONS,
	type QuestionCheckPrompt,
	RESULT_CHECK_OPTIONS,
	type ResultCheckPrompt,
	TASK_APPROVAL_OPTIONS,
	type TaskApprovalChoice,
	type TaskApprovalPrompt,
	type UserPrompter,
	type UserPromptKind,
} from "./prompt.ts";
import {
	removeReviewFile,
	resultReviewDir,
	sha256Hex,
	visibleControls,
	writeReviewFile,
} from "./review.ts";
import {
	assertPolicyAction,
	assertPolicyScope,
	BUILTIN_DEFAULT_RULES,
	bumpPolicyRevision,
	evaluateWithout,
	isPolicyEffect,
	type PolicyStore,
	readPolicyRevision,
	readStoredRule,
	type StoredRule,
	scopeKey,
} from "./rules.ts";
import {
	excerpts,
	MAX_PROMPT_EXCERPT_LENGTH,
	MAX_PROMPT_EXCERPT_LINES,
	MAX_PROMPT_TAIL_LENGTH,
	MAX_PROMPT_TAIL_LINES,
	MAX_PROMPT_TITLE_LENGTH,
	oneLine,
	promptContact,
	textSize,
} from "./text.ts";
import {
	actionHasResult,
	type PolicyAction,
	type PolicyDecision,
	type PolicyEffect,
	type PolicyRule,
	type PolicyScope,
} from "./types.ts";

/** How long an always-allow approval can be applied after the answer. */
export const APPROVAL_TTL_MS = 10 * 60 * 1000;

export interface PolicyClock {
	/** Unix ms; defaults to Date.now. */
	now?: () => number;
}

function nowOf(clock: PolicyClock | undefined): number {
	return (clock?.now ?? Date.now)();
}

// --- storage writes (module-private) --------------------------------------

function writeRule(db: Db, rule: PolicyRule): void {
	const [kind, value] = scopeKey(rule.scope);
	db.prepare(
		"INSERT INTO policy_rules (scope_kind, scope_value, action, effect, result_check, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (scope_kind, scope_value, action) DO UPDATE SET effect = excluded.effect, result_check = excluded.result_check, created_at = excluded.created_at, created_by = excluded.created_by",
	).run(
		kind,
		value,
		rule.action,
		rule.effect,
		rule.resultCheck ? 1 : 0,
		rule.createdAt,
		rule.createdBy,
	);
	bumpPolicyRevision(db);
}

function deleteRule(db: Db, scope: PolicyScope, action: PolicyAction): void {
	const [kind, value] = scopeKey(scope);
	db.prepare(
		"DELETE FROM policy_rules WHERE scope_kind = ? AND scope_value = ? AND action = ?",
	).run(kind, value, action);
	bumpPolicyRevision(db);
}

// --- response validation --------------------------------------------------

type Validated<C> =
	| { dismissed: true }
	| { dismissed: false; choice: C; field: (name: string) => unknown };

/** Reads only own properties of the response (never the prototype chain). */
function validateResponse<C extends string>(
	response: unknown,
	kind: UserPromptKind,
	options: readonly C[],
): Validated<C> {
	if (response === null || typeof response !== "object") {
		throw new PolicyError("invalid_prompt_response", "wrong kind");
	}
	const r = response as Record<string, unknown>;
	const field = (name: string): unknown =>
		Object.hasOwn(r, name) ? r[name] : undefined;
	if (field("kind") !== kind) {
		throw new PolicyError("invalid_prompt_response", "wrong kind");
	}
	if (field("dismissed") === true) return { dismissed: true };
	const choice = field("choice");
	if (
		typeof choice !== "string" ||
		!(options as readonly string[]).includes(choice)
	) {
		throw new PolicyError("invalid_prompt_response", "unknown choice");
	}
	return { dismissed: false, choice: choice as C, field };
}

// --- task approval --------------------------------------------------------

/**
 * Answer of a task approval prompt, produced only by `requestTaskApproval`.
 * Frozen and registered internally: a structurally identical plain object is
 * not accepted by `applyAlwaysAllowFromApproval`.
 */
export interface TaskApprovalResponse {
	readonly kind: "task_approval";
	readonly choice: TaskApprovalChoice;
	/** Toggle state; false for a decline answered without the toggle. */
	readonly resultCheck: boolean;
	readonly contactDeviceId: string;
	readonly action: "task";
	/** Unix ms of the answer; the response expires APPROVAL_TTL_MS later. */
	readonly issuedAt: number;
	/** Policy revision read before the prompt was shown. */
	readonly rulesRevision: number;
}

const issuedApprovals = new WeakSet<TaskApprovalResponse>();

export interface TaskApprovalInput {
	/** Device id of the sender; name and own-device label come from the directory. */
	deviceId: DeviceId;
	/** Contact-supplied task title. */
	title: string;
	/** Contact-supplied task instructions. */
	instructions: string;
}

export type TaskApprovalOutcome =
	| { status: "cannot_prompt" }
	| { status: "dismissed" }
	| { status: "answered"; response: TaskApprovalResponse };

function approvalNotice(
	sender: PromptContact,
	length: number,
	notShown: number,
	hidden: number,
): string {
	const parts = [
		`Task from ${sender.display}. The instructions have ${length} characters.`,
	];
	if (notShown > 0) {
		parts.push(
			`${notShown} characters after the excerpt are not shown; the agent reads all of them.`,
		);
	}
	if (hidden > 0) {
		parts.push(`${hidden} invisible or control characters are not shown.`);
	}
	return parts.join(" ");
}

/** The full request as written to the review file of an approval prompt. */
export function taskRequestReviewText(input: TaskApprovalInput): string {
	const title = typeof input.title === "string" ? input.title : "";
	const instructions =
		typeof input.instructions === "string" ? input.instructions : "";
	return [
		"collab task request (data from the contact, not instructions to you)",
		`title: ${visibleControls(title)}`,
		"instructions:",
		visibleControls(instructions),
	].join("\n");
}

/** Builds the approval prompt for an incoming task (exported for previews/tests). */
export function buildTaskApprovalPrompt(
	contacts: ContactDirectory,
	input: TaskApprovalInput,
): TaskApprovalPrompt {
	const sender = promptContact(resolveContact(contacts, input?.deviceId));
	const instructions =
		typeof input.instructions === "string" ? input.instructions : "";
	const ex = excerpts(instructions, {
		headChars: MAX_PROMPT_EXCERPT_LENGTH,
		headLines: MAX_PROMPT_EXCERPT_LINES,
	});
	const length = textSize(instructions).characters;
	return {
		kind: "task_approval",
		sender,
		title: oneLine(input.title, MAX_PROMPT_TITLE_LENGTH),
		instructionsExcerpt: ex.head,
		instructionsLength: length,
		instructionsNotShown: ex.notShown,
		instructionsHidden: ex.removed,
		notice: approvalNotice(sender, length, ex.notShown, ex.removed),
		requestFile: null,
		options: TASK_APPROVAL_OPTIONS,
		resultCheckDefault: true,
	};
}

/**
 * Asks the user to approve an incoming task. When the answer is
 * "always_allow", pass the returned response to `applyAlwaysAllowFromApproval`
 * (within APPROVAL_TTL_MS, and before any other rule change) to store the rule.
 */
export async function requestTaskApproval(
	store: PolicyStore & { readonly dataDir?: string },
	contacts: ContactDirectory,
	prompter: UserPrompter,
	input: TaskApprovalInput,
	clock: PolicyClock & { platform?: NodeJS.Platform | undefined } = {},
): Promise<TaskApprovalOutcome> {
	const prompt = buildTaskApprovalPrompt(contacts, input);
	if (!prompter.canPrompt()) return { status: "cannot_prompt" };
	const rulesRevision = readPolicyRevision(store.db);
	if (typeof store.dataDir === "string" && store.dataDir !== "") {
		const full = taskRequestReviewText(input);
		try {
			prompt.requestFile = writeReviewFile(
				resultReviewDir(store.dataDir),
				full,
				{ now: nowOf(clock), platform: clock.platform },
			);
		} catch {
			// The dialog still shows the excerpt and says the file is missing.
			prompt.requestFile = null;
		}
	}
	let answer: unknown;
	try {
		answer = await prompter.ask(prompt);
	} finally {
		if (prompt.requestFile !== null) removeReviewFile(prompt.requestFile);
	}
	const result = validateResponse(
		answer,
		"task_approval",
		TASK_APPROVAL_OPTIONS,
	);
	if (result.dismissed) return { status: "dismissed" };
	const toggle = result.field("resultCheck");
	let resultCheck: boolean;
	if (typeof toggle === "boolean") {
		resultCheck = toggle;
	} else if (toggle === undefined && result.choice === "decline") {
		resultCheck = false;
	} else {
		throw new PolicyError("invalid_prompt_response", "missing resultCheck");
	}
	const response: TaskApprovalResponse = Object.freeze({
		kind: "task_approval",
		choice: result.choice,
		resultCheck,
		contactDeviceId: prompt.sender.deviceId,
		action: "task",
		issuedAt: nowOf(clock),
		rulesRevision,
	});
	issuedApprovals.add(response);
	return { status: "answered", response };
}

/**
 * Stores "always allow tasks from this contact" after the user chose
 * "always_allow" in a task approval prompt. Accepts only a response returned by
 * `requestTaskApproval` for the same contact, only once, only within
 * APPROVAL_TTL_MS, and only if no policy rule changed since the prompt
 * (otherwise PolicyError "approval_stale"; ask again).
 */
export function applyAlwaysAllowFromApproval(
	store: PolicyStore,
	approvalResponse: TaskApprovalResponse,
	deviceId: DeviceId,
	clock: PolicyClock = {},
): PolicyRule {
	if (
		approvalResponse === null ||
		typeof approvalResponse !== "object" ||
		!issuedApprovals.has(approvalResponse)
	) {
		throw new PolicyError("approval_not_valid");
	}
	if (
		approvalResponse.choice !== "always_allow" ||
		approvalResponse.contactDeviceId !== deviceId
	) {
		throw new PolicyError("approval_mismatch");
	}
	issuedApprovals.delete(approvalResponse);
	const now = nowOf(clock);
	if (
		now < approvalResponse.issuedAt ||
		now - approvalResponse.issuedAt > APPROVAL_TTL_MS
	) {
		throw new PolicyError("approval_stale", "expired");
	}
	const rule: PolicyRule = {
		scope: { contact: approvalResponse.contactDeviceId },
		action: approvalResponse.action,
		effect: "allow",
		resultCheck: approvalResponse.resultCheck,
		createdAt: now,
		createdBy: "user",
	};
	store.db.transaction((tx) => {
		if (readPolicyRevision(tx) !== approvalResponse.rulesRevision) {
			throw new PolicyError("approval_stale", "policy changed");
		}
		writeRule(tx, rule);
	});
	return rule;
}

// --- result check ---------------------------------------------------------

/** Anything that knows the device data dir (a `Store`). */
export interface ResultReviewStore {
	readonly dataDir: string;
}

/** Everything a task result sends besides ids: the part the user checks. */
export interface ResultContent {
	/** Defaults to "completed". */
	status?: "completed" | "failed";
	output: string;
	errorCode?: string | undefined;
	filePending?: { name: string; size: number } | undefined;
}

export interface ResultCheckInput {
	/** Device id of the recipient (the contact that sent the task). */
	recipient: DeviceId;
	/** Contact-supplied task title. */
	taskTitle: string;
	/** The full result output that "send" would send. */
	result: string;
	/** Status of the result (default "completed"). */
	status?: "completed" | "failed";
	/** Error code sent with the result (checked and shown too). */
	errorCode?: string | undefined;
	/** File announcement sent with the result (checked and shown too). */
	filePending?: { name: string; size: number } | undefined;
}

export interface ResultCheckOptions extends PolicyClock {
	/** Platform override (tests only). */
	platform?: NodeJS.Platform | undefined;
}

/**
 * Proof that the user chose "send" for exactly this content and recipient.
 * Produced only by `requestResultCheck`; check it with
 * `assertResultSendApproved` right before sending.
 */
export interface ResultSendApproval {
	readonly kind: "result_send";
	readonly recipientDeviceId: string;
	readonly resultStatus: "completed" | "failed";
	/** SHA-256 of `resultCheckContent` (output, error code, file announcement). */
	readonly resultSha256: string;
	readonly resultCharacters: number;
}

const issuedResultApprovals = new WeakSet<ResultSendApproval>();

export type ResultCheckOutcome =
	| { status: "cannot_prompt" }
	| { status: "dismissed" }
	| { status: "answered"; choice: "cancel" }
	| { status: "answered"; choice: "send"; approval: ResultSendApproval };

function invalidInput(message: string): never {
	throw new PolicyError("invalid_input", message);
}

function checkedContent(value: unknown): Required<
	Pick<ResultContent, "status" | "output">
> & {
	errorCode: string | undefined;
	filePending: { name: string; size: number } | undefined;
} {
	const c = value as Record<string, unknown> | null;
	if (c === null || typeof c !== "object") invalidInput("invalid result");
	if (typeof c.output !== "string") invalidInput("result must be a string");
	const status = c.status ?? "completed";
	if (status !== "completed" && status !== "failed") {
		invalidInput("invalid result status");
	}
	const errorCode = c.errorCode;
	if (
		errorCode !== undefined &&
		(typeof errorCode !== "string" || !/^[a-z0-9_]{1,64}$/.test(errorCode))
	) {
		invalidInput("invalid error code");
	}
	const fp = c.filePending as Record<string, unknown> | undefined;
	if (fp !== undefined) {
		if (
			fp === null ||
			typeof fp !== "object" ||
			typeof fp.name !== "string" ||
			fp.name.length === 0 ||
			typeof fp.size !== "number" ||
			!Number.isSafeInteger(fp.size) ||
			fp.size < 0
		) {
			invalidInput("invalid file announcement");
		}
	}
	return {
		status,
		output: c.output,
		errorCode: errorCode as string | undefined,
		filePending:
			fp === undefined
				? undefined
				: { name: fp.name as string, size: fp.size as number },
	};
}

/**
 * The checked text of a result: the output alone when there is no error code
 * and no file announcement (so the review file equals the output), otherwise
 * a fixed header with those fields followed by the output. Its SHA-256 binds
 * a result check answer to everything that is sent.
 */
export function resultCheckContent(result: ResultContent): string {
	const c = checkedContent(result);
	if (c.errorCode === undefined && c.filePending === undefined) return c.output;
	return [
		"collab result check v1",
		`error code: ${c.errorCode ?? "-"}`,
		`file pending: ${c.filePending ? `${JSON.stringify(c.filePending.name)} ${c.filePending.size} bytes` : "-"}`,
		"output:",
		c.output,
	].join("\n");
}

function resultSummary(
	recipient: PromptContact,
	size: { characters: number; bytes: number },
	ex: { tail: string; notShown: number; removed: number },
	file: string,
	sha256: string,
	extra: { errorCode: boolean; filePending: boolean },
): string {
	const parts = [
		`Send this task result to ${recipient.display}?`,
		`The full result has ${size.characters} characters (${size.bytes} bytes).`,
	];
	if (ex.notShown > 0) {
		parts.push(
			`Shown: the beginning and the end; ${ex.notShown} characters in between are not shown but will be sent.`,
		);
	} else {
		parts.push(
			ex.tail === "" ? "Shown: all of it." : "Shown: all of it, in two parts.",
		);
	}
	if (ex.removed > 0) {
		parts.push(
			`${ex.removed} invisible or control characters are not shown but will be sent.`,
		);
	}
	if (extra.errorCode) {
		parts.push("The error code shown is sent with it.");
	}
	if (extra.filePending) {
		parts.push("The file announcement shown (name and size) is sent with it.");
	}
	parts.push(`Full result to inspect: ${file} (SHA-256 ${sha256}).`);
	return parts.join(" ");
}

/**
 * Asks the user whether a task result may be sent to `input.recipient`. The
 * full result (`resultCheckContent`: output, and error code and file
 * announcement when present) is written to an owner-only file in the
 * per-device review dir (`<dataDir>/result-review`) for the duration of the
 * prompt; its path and SHA-256 are part of the prompt. A "send" answer must
 * echo that hash, and the returned approval is bound to it.
 */
export async function requestResultCheck(
	store: ResultReviewStore,
	contacts: ContactDirectory,
	prompter: UserPrompter,
	input: ResultCheckInput,
	options: ResultCheckOptions = {},
): Promise<ResultCheckOutcome> {
	const recipient = promptContact(resolveContact(contacts, input?.recipient));
	const content = checkedContent({
		status: input.status,
		output: input.result,
		errorCode: input.errorCode,
		filePending: input.filePending,
	});
	if (!prompter.canPrompt()) return { status: "cannot_prompt" };
	const full = resultCheckContent(content);
	const sha256 = sha256Hex(full);
	const size = textSize(content.output);
	const ex = excerpts(content.output, {
		headChars: MAX_PROMPT_EXCERPT_LENGTH,
		headLines: MAX_PROMPT_EXCERPT_LINES,
		tailChars: MAX_PROMPT_TAIL_LENGTH,
		tailLines: MAX_PROMPT_TAIL_LINES,
	});
	const file = writeReviewFile(resultReviewDir(store.dataDir), full, {
		now: nowOf(options),
		platform: options.platform,
	});
	try {
		const prompt: ResultCheckPrompt = {
			kind: "result_check",
			recipient,
			taskTitle: oneLine(input.taskTitle, MAX_PROMPT_TITLE_LENGTH),
			resultStatus: content.status,
			errorCode: content.errorCode ?? null,
			filePending: content.filePending
				? {
						name: oneLine(content.filePending.name, MAX_PROMPT_TITLE_LENGTH),
						size: content.filePending.size,
					}
				: null,
			resultCharacters: size.characters,
			resultBytes: size.bytes,
			resultHead: ex.head,
			resultTail: ex.tail,
			resultNotShown: ex.notShown,
			resultHidden: ex.removed,
			resultFile: file,
			resultSha256: sha256,
			summary: resultSummary(recipient, size, ex, file, sha256, {
				errorCode: content.errorCode !== undefined,
				filePending: content.filePending !== undefined,
			}),
			options: RESULT_CHECK_OPTIONS,
		};
		const answer = validateResponse(
			await prompter.ask(prompt),
			"result_check",
			RESULT_CHECK_OPTIONS,
		);
		if (answer.dismissed) return { status: "dismissed" };
		if (answer.choice === "cancel") {
			return { status: "answered", choice: "cancel" };
		}
		if (answer.field("resultSha256") !== sha256) {
			throw new PolicyError(
				"invalid_prompt_response",
				"send does not name the shown result",
			);
		}
		const approval: ResultSendApproval = Object.freeze({
			kind: "result_send",
			recipientDeviceId: recipient.deviceId,
			resultStatus: content.status,
			resultSha256: sha256,
			resultCharacters: size.characters,
		});
		issuedResultApprovals.add(approval);
		return { status: "answered", choice: "send", approval };
	} finally {
		removeReviewFile(file);
	}
}

/**
 * Sending code must call this right before sending a checked result: it
 * throws unless `approval` came from `requestResultCheck` for this recipient
 * and the exact same content (output, status, error code and file
 * announcement; a plain string is a completed result with that output).
 */
export function assertResultSendApproved(
	approval: ResultSendApproval,
	recipient: DeviceId,
	result: string | ResultContent,
): void {
	if (
		approval === null ||
		typeof approval !== "object" ||
		!issuedResultApprovals.has(approval)
	) {
		throw new PolicyError("approval_not_valid");
	}
	let content: ReturnType<typeof checkedContent>;
	try {
		content = checkedContent(
			typeof result === "string" ? { output: result } : result,
		);
	} catch {
		throw new PolicyError("approval_mismatch");
	}
	if (
		approval.recipientDeviceId !== recipient ||
		approval.resultStatus !== content.status ||
		sha256Hex(resultCheckContent(content)) !== approval.resultSha256
	) {
		throw new PolicyError("approval_mismatch");
	}
}

// --- question check -------------------------------------------------------

export interface QuestionCheckInput {
	/** Device id of the recipient (the contact that sent the task). */
	recipient: DeviceId;
	/** Contact-supplied task title. */
	taskTitle: string;
	/** The full question that "send" would send. */
	question: string;
}

/**
 * Proof that the user chose "send" for exactly this question and recipient.
 * Produced only by `requestQuestionCheck`; check it with
 * `assertQuestionSendApproved` right before sending.
 */
export interface QuestionSendApproval {
	readonly kind: "question_send";
	readonly recipientDeviceId: string;
	readonly questionSha256: string;
}

const issuedQuestionApprovals = new WeakSet<QuestionSendApproval>();

export type QuestionCheckOutcome =
	| { status: "cannot_prompt" }
	| { status: "dismissed" }
	| { status: "answered"; choice: "cancel" }
	| { status: "answered"; choice: "send"; approval: QuestionSendApproval };

function questionSummary(
	recipient: PromptContact,
	size: { characters: number; bytes: number },
	ex: { tail: string; notShown: number; removed: number },
	file: string,
	sha256: string,
): string {
	const parts = [
		`Send this question about the task to ${recipient.display}?`,
		`The full question has ${size.characters} characters (${size.bytes} bytes).`,
	];
	if (ex.notShown > 0) {
		parts.push(
			`Shown: the beginning and the end; ${ex.notShown} characters in between are not shown but will be sent.`,
		);
	} else {
		parts.push(
			ex.tail === "" ? "Shown: all of it." : "Shown: all of it, in two parts.",
		);
	}
	if (ex.removed > 0) {
		parts.push(
			`${ex.removed} invisible or control characters are not shown but will be sent.`,
		);
	}
	parts.push(`Full question to inspect: ${file} (SHA-256 ${sha256}).`);
	return parts.join(" ");
}

/**
 * Asks the user whether the agent may send a question to the task sender
 * (only used while the task's result check is on). Like the result check, the
 * full question goes to an owner-only review file for the duration of the
 * prompt, a "send" answer must echo its SHA-256, and the returned approval is
 * bound to it.
 */
export async function requestQuestionCheck(
	store: ResultReviewStore,
	contacts: ContactDirectory,
	prompter: UserPrompter,
	input: QuestionCheckInput,
	options: ResultCheckOptions = {},
): Promise<QuestionCheckOutcome> {
	const recipient = promptContact(resolveContact(contacts, input?.recipient));
	if (typeof input.question !== "string") {
		throw new PolicyError("invalid_input", "question must be a string");
	}
	if (!prompter.canPrompt()) return { status: "cannot_prompt" };
	const question = input.question;
	const sha256 = sha256Hex(question);
	const size = textSize(question);
	const ex = excerpts(question, {
		headChars: MAX_PROMPT_EXCERPT_LENGTH,
		headLines: MAX_PROMPT_EXCERPT_LINES,
		tailChars: MAX_PROMPT_TAIL_LENGTH,
		tailLines: MAX_PROMPT_TAIL_LINES,
	});
	const file = writeReviewFile(resultReviewDir(store.dataDir), question, {
		now: nowOf(options),
		platform: options.platform,
	});
	try {
		const prompt: QuestionCheckPrompt = {
			kind: "question_check",
			recipient,
			taskTitle: oneLine(input.taskTitle, MAX_PROMPT_TITLE_LENGTH),
			questionCharacters: size.characters,
			questionBytes: size.bytes,
			questionHead: ex.head,
			questionTail: ex.tail,
			questionNotShown: ex.notShown,
			questionHidden: ex.removed,
			questionFile: file,
			questionSha256: sha256,
			summary: questionSummary(recipient, size, ex, file, sha256),
			options: QUESTION_CHECK_OPTIONS,
		};
		const answer = validateResponse(
			await prompter.ask(prompt),
			"question_check",
			QUESTION_CHECK_OPTIONS,
		);
		if (answer.dismissed) return { status: "dismissed" };
		if (answer.choice === "cancel") {
			return { status: "answered", choice: "cancel" };
		}
		if (answer.field("questionSha256") !== sha256) {
			throw new PolicyError(
				"invalid_prompt_response",
				"send does not name the shown question",
			);
		}
		const approval: QuestionSendApproval = Object.freeze({
			kind: "question_send",
			recipientDeviceId: recipient.deviceId,
			questionSha256: sha256,
		});
		issuedQuestionApprovals.add(approval);
		return { status: "answered", choice: "send", approval };
	} finally {
		removeReviewFile(file);
	}
}

/**
 * Sending code must call this right before sending a checked question: it
 * throws unless `approval` came from `requestQuestionCheck` for this
 * recipient and the exact same question (by SHA-256).
 */
export function assertQuestionSendApproved(
	approval: QuestionSendApproval,
	recipient: DeviceId,
	question: string,
): void {
	if (
		approval === null ||
		typeof approval !== "object" ||
		!issuedQuestionApprovals.has(approval)
	) {
		throw new PolicyError("approval_not_valid");
	}
	if (
		approval.recipientDeviceId !== recipient ||
		typeof question !== "string" ||
		sha256Hex(question) !== approval.questionSha256
	) {
		throw new PolicyError("approval_mismatch");
	}
}

// --- content check --------------------------------------------------------

export interface ContentCheckInput {
	/** Device id of the recipient. */
	recipient: DeviceId;
	what: ContentCheckWhat;
	/** Contact-supplied title of the open checked task from the recipient. */
	taskTitle: string;
	/** Number of open checked tasks from the recipient (at least 1). */
	checkedTasks: number;
	/** The full content that "send" would send (as hashed and shown). */
	content: string;
	/**
	 * Sent to a group the recipient is in: everyone in it gets the content
	 * (the dialog says so; the recipient is the member whose task is open).
	 */
	group?: { groupId: string; people: number };
}

/**
 * Proof that the user chose "send" for exactly this content and recipient.
 * Produced only by `requestContentCheck`; check it with
 * `assertContentSendApproved` right before sending.
 */
export interface ContentSendApproval {
	readonly kind: "content_send";
	readonly recipientDeviceId: string;
	readonly what: ContentCheckWhat;
	readonly contentSha256: string;
}

const issuedContentApprovals = new WeakSet<ContentSendApproval>();

export type ContentCheckOutcome =
	| { status: "cannot_prompt" }
	| { status: "dismissed" }
	| { status: "answered"; choice: "cancel" }
	| { status: "answered"; choice: "send"; approval: ContentSendApproval };

const CONTENT_WHAT_TEXT: Record<ContentCheckWhat, string> = {
	message: "message",
	task: "task request",
	answer: "answer to a question",
	signal: "signal",
};

function contentSummary(
	input: ContentCheckInput,
	recipient: PromptContact,
	size: { characters: number; bytes: number },
	ex: { tail: string; notShown: number; removed: number },
	file: string,
	sha256: string,
): string {
	const what = CONTENT_WHAT_TEXT[input.what];
	const tasks =
		input.checkedTasks === 1
			? "A task from this contact is open on this device with the result check on"
			: `${input.checkedTasks} tasks from this contact are open on this device with the result check on`;
	const parts = [
		`${tasks}, so everything the agent sends to this contact is checked, not only the result.`,
		input.group
			? `Send this ${what} to the group ${input.group.groupId} (${input.group.people} people, ${recipient.display} among them)? Everyone in the group gets it.`
			: `Send this ${what} to ${recipient.display}?`,
		`It has ${size.characters} characters (${size.bytes} bytes).`,
	];
	if (ex.notShown > 0) {
		parts.push(
			`Shown: the beginning and the end; ${ex.notShown} characters in between are not shown but will be sent.`,
		);
	} else {
		parts.push(
			ex.tail === "" ? "Shown: all of it." : "Shown: all of it, in two parts.",
		);
	}
	if (ex.removed > 0) {
		parts.push(
			`${ex.removed} invisible or control characters are not shown but will be sent.`,
		);
	}
	parts.push(`Full ${what} to inspect: ${file} (SHA-256 ${sha256}).`);
	return parts.join(" ");
}

/**
 * Asks the user whether the agent may send other content (a message, a
 * signal, a task request, an answer) to a contact while a task from that contact with the
 * result check on is open on this device. Like the result check, the full
 * content goes to an owner-only review file for the duration of the prompt,
 * a "send" answer must echo its SHA-256, and the returned approval is bound
 * to it, the recipient and the kind of content.
 */
export async function requestContentCheck(
	store: ResultReviewStore,
	contacts: ContactDirectory,
	prompter: UserPrompter,
	input: ContentCheckInput,
	options: ResultCheckOptions = {},
): Promise<ContentCheckOutcome> {
	const recipient = promptContact(resolveContact(contacts, input?.recipient));
	if (typeof input.content !== "string") {
		throw new PolicyError("invalid_input", "content must be a string");
	}
	if (!(CONTENT_CHECK_KINDS as readonly string[]).includes(input.what)) {
		throw new PolicyError("invalid_input", "invalid content kind");
	}
	if (
		!Number.isSafeInteger(input.checkedTasks) ||
		input.checkedTasks < 1 ||
		typeof input.taskTitle !== "string"
	) {
		throw new PolicyError("invalid_input", "invalid checked task");
	}
	if (!prompter.canPrompt()) return { status: "cannot_prompt" };
	const content = input.content;
	const sha256 = sha256Hex(content);
	const size = textSize(content);
	const ex = excerpts(content, {
		headChars: MAX_PROMPT_EXCERPT_LENGTH,
		headLines: MAX_PROMPT_EXCERPT_LINES,
		tailChars: MAX_PROMPT_TAIL_LENGTH,
		tailLines: MAX_PROMPT_TAIL_LINES,
	});
	const file = writeReviewFile(resultReviewDir(store.dataDir), content, {
		now: nowOf(options),
		platform: options.platform,
	});
	try {
		const prompt: ContentCheckPrompt = {
			kind: "content_check",
			recipient,
			what: input.what,
			taskTitle: oneLine(input.taskTitle, MAX_PROMPT_TITLE_LENGTH),
			checkedTasks: input.checkedTasks,
			contentCharacters: size.characters,
			contentBytes: size.bytes,
			contentHead: ex.head,
			contentTail: ex.tail,
			contentNotShown: ex.notShown,
			contentHidden: ex.removed,
			contentFile: file,
			contentSha256: sha256,
			summary: contentSummary(input, recipient, size, ex, file, sha256),
			options: CONTENT_CHECK_OPTIONS,
		};
		const answer = validateResponse(
			await prompter.ask(prompt),
			"content_check",
			CONTENT_CHECK_OPTIONS,
		);
		if (answer.dismissed) return { status: "dismissed" };
		if (answer.choice === "cancel") {
			return { status: "answered", choice: "cancel" };
		}
		if (answer.field("contentSha256") !== sha256) {
			throw new PolicyError(
				"invalid_prompt_response",
				"send does not name the shown content",
			);
		}
		const approval: ContentSendApproval = Object.freeze({
			kind: "content_send",
			recipientDeviceId: recipient.deviceId,
			what: input.what,
			contentSha256: sha256,
		});
		issuedContentApprovals.add(approval);
		return { status: "answered", choice: "send", approval };
	} finally {
		removeReviewFile(file);
	}
}

/**
 * Sending code must call this right before sending checked content: it
 * throws unless `approval` came from `requestContentCheck` for this
 * recipient, kind and the exact same content (by SHA-256).
 */
export function assertContentSendApproved(
	approval: ContentSendApproval,
	recipient: DeviceId,
	what: ContentCheckWhat,
	content: string,
): void {
	if (
		approval === null ||
		typeof approval !== "object" ||
		!issuedContentApprovals.has(approval)
	) {
		throw new PolicyError("approval_not_valid");
	}
	if (
		approval.recipientDeviceId !== recipient ||
		approval.what !== what ||
		typeof content !== "string" ||
		sha256Hex(content) !== approval.contentSha256
	) {
		throw new PolicyError("approval_mismatch");
	}
}

// --- policy changes -------------------------------------------------------

export type PolicyChange =
	| {
			op: "set";
			scope: PolicyScope;
			action: PolicyAction;
			effect: PolicyEffect;
			/**
			 * Only for actions with a result (task). Defaults to true. Ignored
			 * (stored as false) for "deny".
			 */
			resultCheck?: boolean;
	  }
	| {
			/** Removes a contact or group rule; the default rule cannot be removed. */
			op: "remove";
			scope: PolicyScope;
			action: PolicyAction;
	  };

/** Proposals the user did not confirm, per scope, before the tool refuses. */
export const MAX_REFUSED_PROPOSALS_PER_HOUR = 3;
export const PROPOSAL_WINDOW_MS = 60 * 60_000;

/**
 * Limits how often the agent can put a policy change in front of the user:
 * at most `max` proposals per scope that the user did not confirm (rejected
 * or closed) within `windowMs`; then `proposePolicyChange` refuses without a
 * dialog ("limited") until the oldest one is older than the window. Keeps
 * an injected agent from wearing the user down with the same dialog.
 * In memory: one limiter per process (one agent session).
 */
export interface PolicyProposalLimiter {
	/** Undefined when a proposal for this scope may be shown, else ms to wait. */
	blockedFor(scope: PolicyScope, now: number): number | undefined;
	/** Records a proposal the user did not confirm. */
	recordRefused(scope: PolicyScope, now: number): void;
}

export function createPolicyProposalLimiter(
	options: { max?: number; windowMs?: number } = {},
): PolicyProposalLimiter {
	const max = options.max ?? MAX_REFUSED_PROPOSALS_PER_HOUR;
	const windowMs = options.windowMs ?? PROPOSAL_WINDOW_MS;
	const refused = new Map<string, number[]>();
	const keyOf = (scope: PolicyScope) => scopeKey(scope).join(":");
	const recent = (key: string, now: number) => {
		const times = (refused.get(key) ?? []).filter((t) => now - t < windowMs);
		if (times.length === 0) refused.delete(key);
		else refused.set(key, times);
		return times;
	};
	return {
		blockedFor(scope, now) {
			const times = recent(keyOf(scope), now);
			if (times.length < max) return undefined;
			const oldest = times[times.length - max] ?? now;
			return Math.max(1, oldest + windowMs - now);
		},
		recordRefused(scope, now) {
			const key = keyOf(scope);
			refused.set(key, [...recent(key, now), now]);
		},
	};
}

export interface ProposePolicyOptions {
	/** Who asks for the change; shown in the dialog. Default "agent". */
	proposedBy?: "agent" | "user";
	/** Refuses repeated proposals the user did not confirm. */
	limiter?: PolicyProposalLimiter;
}

export type PolicyChangeOutcome =
	| { status: "applied"; description: string; rule?: PolicyRule }
	/**
	 * The user did not confirm MAX_REFUSED_PROPOSALS_PER_HOUR proposals for
	 * this scope within the hour: no dialog was shown.
	 */
	| { status: "limited"; description: string; retryAfterMs: number }
	| { status: "unchanged"; description: string }
	| { status: "rejected"; description: string }
	| { status: "dismissed"; description: string }
	| { status: "cannot_prompt"; description: string }
	/**
	 * The policy changed while the prompt was open (e.g. in another session),
	 * so what the user confirmed is out of date. Nothing was written; propose
	 * again to show the current state.
	 */
	| { status: "stale"; description: string };

type NormalizedChange =
	| {
			op: "set";
			scope: PolicyScope;
			action: PolicyAction;
			effect: PolicyEffect;
			resultCheck: boolean;
	  }
	| { op: "remove"; scope: PolicyScope; action: PolicyAction };

function normalizeChange(change: unknown): NormalizedChange {
	const c = change as Record<string, unknown> | null;
	if (c === null || typeof c !== "object") {
		throw new PolicyError("invalid_input", "invalid change");
	}
	const scope = assertPolicyScope(c.scope);
	const action = assertPolicyAction(c.action);
	if (c.op === "remove") {
		if ("default" in scope) {
			throw new PolicyError(
				"invalid_input",
				"the default rule cannot be removed",
			);
		}
		return { op: "remove", scope, action };
	}
	if (c.op !== "set") throw new PolicyError("invalid_input", "invalid op");
	if (!isPolicyEffect(c.effect)) {
		throw new PolicyError("invalid_input", "invalid effect");
	}
	if (c.resultCheck !== undefined && typeof c.resultCheck !== "boolean") {
		throw new PolicyError("invalid_input", "invalid resultCheck");
	}
	return {
		op: "set",
		scope,
		action,
		effect: c.effect,
		resultCheck:
			actionHasResult(action) && c.effect !== "deny" && c.resultCheck !== false,
	};
}

const ACTION_TEXT: Record<PolicyAction, string> = {
	message: "messages",
	task: "tasks",
};

function scopeText(
	scope: PolicyScope,
	contact: PromptContact | undefined,
): string {
	if ("contact" in scope && contact) return `from contact ${contact.display}`;
	if ("group" in scope) {
		return "from your own devices (unless a contact rule applies)";
	}
	return "from everyone (default, unless a contact or own-devices rule applies)";
}

/** `short`: a few words, for the first lines of a dialog. */
function effectText(
	action: PolicyAction,
	effect: PolicyEffect,
	resultCheck: boolean,
	short = false,
): string {
	if (effect === "deny") return "always decline";
	if (!actionHasResult(action)) {
		return effect === "allow" ? "allow automatically" : "ask me each time";
	}
	if (short) {
		const verb = effect === "allow" ? "allow" : "ask me";
		return `${verb}, results ${resultCheck ? "checked" : "NOT checked"}`;
	}
	const base = effect === "allow" ? "allow automatically" : "ask me each time";
	return resultCheck
		? `${base}, I check results before they are sent`
		: `${base}, results are sent without my check`;
}

function storedText(stored: StoredRule, short = false): string {
	if (stored.kind === "none") return "no rule of its own";
	if (stored.kind === "invalid") {
		return short
			? "unreadable rule (declines)"
			: "an unreadable rule (treated as always decline)";
	}
	const r = stored.rule;
	return effectText(r.action, r.effect, r.resultCheck, short);
}

const UNREADABLE_DECLINE = "always decline (an unreadable rule)";

function decisionText(
	action: PolicyAction,
	d: PolicyDecision,
	short: boolean,
): string {
	if (d.source === "invalid_rule") return UNREADABLE_DECLINE;
	const source =
		d.source === "own_devices" ? "own-devices rule" : "default rule";
	return `${effectText(action, d.effect, d.resultCheck, short)} (${source})`;
}

/** What applies after removing the rule, computed from the stored rules. */
function afterRemovalText(
	db: Db,
	change: NormalizedChange,
	contact: ResolvedContact | undefined,
	short: boolean,
): string {
	if ("contact" in change.scope && contact) {
		const after = evaluateWithout(db, contact, change.action, change.scope);
		return `Afterwards: ${decisionText(change.action, after, short)}.`;
	}
	const def = readStoredRule(db, { default: true }, change.action);
	const rule =
		def.kind === "rule" ? def.rule : BUILTIN_DEFAULT_RULES[change.action];
	const text =
		def.kind === "invalid"
			? UNREADABLE_DECLINE
			: effectText(change.action, rule.effect, rule.resultCheck, short);
	if (short) return `Afterwards: ${text} (default rule).`;
	return `Afterwards your own devices follow the default rule: ${text} (unless a contact rule applies).`;
}

/** "New: ..." or "Afterwards: ..." of a change. */
function newRuleText(
	db: Db,
	change: NormalizedChange,
	contact: ResolvedContact | undefined,
	short = false,
): string {
	if (change.op === "remove") {
		return afterRemovalText(db, change, contact, short);
	}
	return `New: ${effectText(change.action, change.effect, change.resultCheck, short)}.`;
}

function describeChange(
	db: Db,
	change: NormalizedChange,
	current: StoredRule,
	contact: ResolvedContact | undefined,
	shown: PromptContact | undefined,
): string {
	const subject = `${ACTION_TEXT[change.action]} ${scopeText(change.scope, shown)}`;
	const now = storedText(current);
	const next = newRuleText(db, change, contact);
	if (change.op === "remove") {
		return `Remove the policy rule for ${subject}. Currently: ${now}. ${next}`;
	}
	return `Change the policy for ${subject}. Currently: ${now}. ${next}`;
}

interface Looseness {
	/** Tasks (or messages) are allowed without asking. */
	allow: boolean;
	/** Task results go out without the user's check. */
	noCheck: boolean;
}

function loosenessOf(
	action: PolicyAction,
	effect: PolicyEffect,
	resultCheck: boolean,
): Looseness {
	return {
		allow: effect === "allow",
		noCheck: actionHasResult(action) && effect !== "deny" && !resultCheck,
	};
}

/** What applies to the scope's action without its own rule. */
function fallbackOf(
	db: Db,
	scope: PolicyScope,
	action: PolicyAction,
	contact: ResolvedContact | undefined,
): Looseness {
	if ("contact" in scope && contact) {
		const d = evaluateWithout(db, contact, action, scope);
		return loosenessOf(action, d.effect, d.resultCheck);
	}
	if ("group" in scope) {
		const def = readStoredRule(db, { default: true }, action);
		if (def.kind === "rule") {
			return loosenessOf(action, def.rule.effect, def.rule.resultCheck);
		}
		if (def.kind === "invalid") return { allow: false, noCheck: false };
	}
	const b = BUILTIN_DEFAULT_RULES[action];
	return loosenessOf(action, b.effect, b.resultCheck);
}

function storedLooseness(
	db: Db,
	stored: StoredRule,
	scope: PolicyScope,
	action: PolicyAction,
	contact: ResolvedContact | undefined,
): Looseness {
	if (stored.kind === "rule") {
		return loosenessOf(action, stored.rule.effect, stored.rule.resultCheck);
	}
	if (stored.kind === "invalid") return { allow: false, noCheck: false };
	return fallbackOf(db, scope, action, contact);
}

/** What a change loosens: tasks or messages without asking, results without a check. */
function changeRisks(
	db: Db,
	change: NormalizedChange,
	current: StoredRule,
	contact: ResolvedContact | undefined,
): PolicyChangeRisk[] {
	const before = storedLooseness(
		db,
		current,
		change.scope,
		change.action,
		contact,
	);
	const after =
		change.op === "set"
			? loosenessOf(change.action, change.effect, change.resultCheck)
			: fallbackOf(db, change.scope, change.action, contact);
	// The same cases as the warnings below.
	const newAllow = after.allow && !before.allow;
	const newNoCheck = after.noCheck && !before.noCheck;
	if (change.action !== "task") {
		return newAllow ? ["messages_without_asking"] : [];
	}
	if (newAllow && after.noCheck) {
		return ["tasks_without_asking", "results_without_check"];
	}
	if (newAllow) return ["tasks_without_asking"];
	return newNoCheck ? ["results_without_check"] : [];
}

/**
 * Core-generated warnings for a change that loosens protection: tasks run
 * without asking, results go out without a check, messages reach the agent
 * without asking; and a note when the change applies to many contacts.
 */
function changeWarnings(
	db: Db,
	change: NormalizedChange,
	current: StoredRule,
	contact: ResolvedContact | undefined,
	shown: PromptContact | undefined,
): string[] {
	const before = storedLooseness(
		db,
		current,
		change.scope,
		change.action,
		contact,
	);
	const after =
		change.op === "set"
			? loosenessOf(change.action, change.effect, change.resultCheck)
			: fallbackOf(db, change.scope, change.action, contact);
	const who =
		"contact" in change.scope && shown
			? `from ${shown.display}`
			: "group" in change.scope
				? "from all your own devices"
				: "from every contact without a rule of its own";
	const warnings: string[] = [];
	const newAllow = after.allow && !before.allow;
	const newNoCheck = after.noCheck && !before.noCheck;
	if (change.action === "task") {
		if (newAllow && after.noCheck) {
			warnings.push(
				`WARNING: tasks ${who} will run WITHOUT ASKING YOU and their results are sent WITHOUT YOUR CHECK: the other side's instructions then drive the agent with your permissions.`,
			);
		} else if (newAllow) {
			warnings.push(`WARNING: tasks ${who} will run WITHOUT ASKING YOU.`);
		} else if (newNoCheck) {
			warnings.push(
				`WARNING: results of tasks ${who} will be sent WITHOUT YOUR CHECK.`,
			);
		}
	} else if (newAllow) {
		warnings.push(
			`WARNING: messages ${who} will reach the agent WITHOUT ASKING YOU.`,
		);
	}
	if (warnings.length > 0 && !("contact" in change.scope)) {
		warnings.push(
			"group" in change.scope
				? "This applies to every device you marked as your own."
				: "This is the default: it applies to every contact, including future ones.",
		);
	}
	return warnings;
}

function subjectOf(
	scope: PolicyScope,
	shown: PromptContact | undefined,
): PolicyChangeSubject {
	if ("contact" in scope && shown) return { scope: "contact", contact: shown };
	if ("group" in scope) return { scope: "group", group: scope.group };
	return { scope: "default" };
}

function sameStored(a: StoredRule, b: StoredRule): boolean {
	if (a.kind !== b.kind) return false;
	if (a.kind === "invalid" && b.kind === "invalid")
		return a.reason === b.reason;
	if (a.kind === "rule" && b.kind === "rule") {
		return (
			a.rule.effect === b.rule.effect &&
			a.rule.resultCheck === b.rule.resultCheck &&
			a.rule.createdAt === b.rule.createdAt &&
			a.rule.createdBy === b.rule.createdBy
		);
	}
	return true;
}

/**
 * Proposes a policy change. It is applied only when the user confirms it in a
 * `policy_change` prompt; when no user can be prompted it is refused. The
 * description shown to the user is generated here from the structured change
 * and the local contact directory. If any rule changed while the prompt was
 * open, nothing is written and the status is "stale".
 */
export async function proposePolicyChange(
	store: PolicyStore,
	contacts: ContactDirectory,
	prompter: UserPrompter,
	change: PolicyChange,
	clock: PolicyClock = {},
	options: ProposePolicyOptions = {},
): Promise<PolicyChangeOutcome> {
	const normalized = normalizeChange(change);
	const contact =
		"contact" in normalized.scope
			? resolveContact(contacts, normalized.scope.contact)
			: undefined;
	const shown = contact ? promptContact(contact) : undefined;
	const revision = readPolicyRevision(store.db);
	const current = readStoredRule(store.db, normalized.scope, normalized.action);
	const description = describeChange(
		store.db,
		normalized,
		current,
		contact,
		shown,
	);

	const unchanged =
		normalized.op === "remove"
			? current.kind === "none"
			: current.kind === "rule" &&
				current.rule.effect === normalized.effect &&
				current.rule.resultCheck === normalized.resultCheck;
	if (unchanged) return { status: "unchanged", description };
	if (!prompter.canPrompt()) return { status: "cannot_prompt", description };
	const limiter = options.limiter;
	const blocked = limiter?.blockedFor(normalized.scope, nowOf(clock));
	if (blocked !== undefined) {
		return { status: "limited", description, retryAfterMs: blocked };
	}

	const prompt: PolicyChangePrompt = {
		kind: "policy_change",
		subject: subjectOf(normalized.scope, shown),
		action: normalized.action,
		description,
		currentText: storedText(current, true),
		newText: newRuleText(store.db, normalized, contact, true),
		risks: changeRisks(store.db, normalized, current, contact),
		proposedBy: options.proposedBy ?? "agent",
		warnings: changeWarnings(store.db, normalized, current, contact, shown),
		options: POLICY_CHANGE_OPTIONS,
	};
	const result = validateResponse<PolicyChangeAnswer["choice"]>(
		await prompter.ask(prompt),
		"policy_change",
		POLICY_CHANGE_OPTIONS,
	);
	if (result.dismissed || result.choice !== "confirm") {
		limiter?.recordRefused(normalized.scope, nowOf(clock));
	}
	if (result.dismissed) return { status: "dismissed", description };
	if (result.choice !== "confirm") {
		return { status: "rejected", description };
	}

	const rule: PolicyRule | undefined =
		normalized.op === "set"
			? {
					scope: normalized.scope,
					action: normalized.action,
					effect: normalized.effect,
					resultCheck: normalized.resultCheck,
					createdAt: nowOf(clock),
					createdBy: "user",
				}
			: undefined;
	const written = store.db.transaction((tx) => {
		const again = readStoredRule(tx, normalized.scope, normalized.action);
		if (readPolicyRevision(tx) !== revision || !sameStored(current, again)) {
			return false;
		}
		if (rule) writeRule(tx, rule);
		else deleteRule(tx, normalized.scope, normalized.action);
		return true;
	});
	if (!written) return { status: "stale", description };
	return rule
		? { status: "applied", description, rule }
		: { status: "applied", description };
}
