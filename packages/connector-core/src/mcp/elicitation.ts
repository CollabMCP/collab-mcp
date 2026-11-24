// Elicitation bridge: the client core's user prompts (policy UserPrompter,
// connect ConnectPrompter) shown as MCP form elicitations, and the login URL
// as a URL elicitation.
//
// Rendering contract (client-core policy README): core-generated text first,
// contact- or agent-supplied text after it inside one delimited untrusted
// block. Options are enums, the result-check toggle a boolean, local names
// and labels strings. Cancel and decline of the dialog map to "dismissed".
//
// Dialogs only run inside tool calls and end with them: every dialog is
// bound to the abort signal of the tool call it runs in (an interrupted call
// closes its dialog, and an answer that arrives after that is "dismissed").
// A connect prompt raised while no tool call can show it (the other device
// used our code in the background, or another dialog is open) is held until
// a `connect` call serves it (or it expires).
//
// Security dialogs (approvals, checks, policy changes, connect, contact
// rename / removal, held messages): an accept faster than FAST_ACCEPT_MS
// cannot come from a person reading the dialog (an auto-answering hook), so
// it is treated as dismissed and reported.
//
// Headless detection: a harness may declare elicitation in non-interactive
// runs too and cancel every request at once. Unless the environment says the session
// is interactive, an instant cancel or failure of the first dialog marks the
// session as headless: it is registered with canPrompt false (dialog items go
// to other sessions). A dialog answered later at human speed shows it is
// interactive after all and re-registers it.

import { AsyncLocalStorage } from "node:async_hooks";
import { homedir } from "node:os";
import {
	type ConnectPrompter,
	type ConnectPromptRequest,
	type ConnectPromptResponse,
	type PolicyChangePrompt,
	type PromptContact,
	removeReviewFile,
	resultReviewDir,
	type UserPrompter,
	type UserPromptRequest,
	type UserPromptResponse,
	writeReviewFile,
} from "@collab-mcp/client-core";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type {
	ElicitRequestFormParams,
	ElicitResult,
} from "@modelcontextprotocol/sdk/types.js";
import { untrusted } from "./format.ts";

/** Budget of the untrusted block inside a dialog message. */
export const DIALOG_UNTRUSTED_CHARS = 4000;
/** A cancel (or failure) faster than this on the first dialog means nobody saw it. */
export const FAST_CANCEL_MS = 250;
/** An accept of a security dialog faster than this is not a person's answer. */
export const FAST_ACCEPT_MS = 400;
/** How long a held connect prompt waits for a `connect` call. */
export const HELD_PROMPT_TTL_MS = 5 * 60_000;

const TIMEOUTS: Record<string, number> = {
	task_approval: 30 * 60_000,
	result_check: 30 * 60_000,
	question_check: 30 * 60_000,
	content_check: 30 * 60_000,
	policy_change: 10 * 60_000,
	confirm: 10 * 60_000,
	message_content: 10 * 60_000,
	connect_confirm: 5 * 60_000,
	connect_own_device: 5 * 60_000,
	connect_code: 10 * 60_000,
	connect_code_entry: 5 * 60_000,
	server_entry: 10 * 60_000,
	url: 10 * 60_000,
};

/** Dialog kinds whose "accept" decides something on the user's behalf. */
const SECURITY_KINDS: ReadonlySet<string> = new Set([
	"task_approval",
	"result_check",
	"question_check",
	"content_check",
	"policy_change",
	"confirm",
	"message_content",
	"connect_confirm",
	"connect_own_device",
]);

export type FormRequest = Omit<ElicitRequestFormParams, "mode"> & {
	mode: "form";
};

type Answer = Record<string, unknown>;

/** Counts the dialogs opened inside a scope (see `ElicitationBridge.track`). */
export interface DialogTracker {
	open: number;
	settled: number;
	onChange?: () => void;
}

export interface FastAccept {
	kind: string;
	at: number;
	elapsedMs: number;
}

export interface ElicitationBridge extends UserPrompter, ConnectPrompter {
	/**
	 * True when the client supports form dialogs and the environment does not
	 * say the run is headless. Tools try dialogs only then.
	 */
	canPrompt(): boolean;
	/** True when the client supports URL-mode elicitation and can prompt. */
	canOpenUrl(): boolean;
	/** What the instance registers: canPrompt() and not detected as headless. */
	registeredInteractive(): boolean;
	readonly headless: boolean;
	/**
	 * Turns all dialogs off (reason) or back on (undefined), e.g. while the
	 * data the dialogs protect is not protected from the agent. Re-registers
	 * the instance through onInteractiveChange when that changes.
	 */
	setBlocked(reason: string | undefined): void;
	/** Why dialogs are blocked, if they are. */
	readonly blocked: string | undefined;
	/** One line for `account status`. */
	dialogStatus(): string;
	/** Security dialogs accepted too fast (treated as dismissed), newest last. */
	fastAccepts(): readonly FastAccept[];
	/**
	 * A yes/no confirmation dialog with core-generated text first and optional
	 * untrusted text in a framed block. False for "no", cancel, decline, a too
	 * fast accept and when no dialog can be shown.
	 */
	confirm(input: {
		message: string;
		yes: string;
		no: string;
		untrusted?: { text: string; origin: string };
	}): Promise<boolean>;
	/**
	 * Any other form dialog; undefined for cancel, decline, failure and (for
	 * `security`) a too fast accept.
	 */
	form(input: {
		kind: string;
		request: FormRequest;
		security: boolean;
	}): Promise<Answer | undefined>;
	/** Shows a URL to open (login). "unsupported" when the client cannot. */
	openUrl(input: {
		message: string;
		url: string;
		elicitationId: string;
	}): Promise<"accept" | "decline" | "cancel" | "unsupported">;
	/** Tells the client a URL elicitation finished (best effort). */
	completeUrl(elicitationId: string): Promise<void>;
	/**
	 * Runs a tool call: dialogs opened inside (also by the core) are bound to
	 * `signal` and count as running inside a call.
	 */
	inCall<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T>;
	/** Runs `run` with a tracker counting the dialogs it opens. */
	track<T>(tracker: DialogTracker, run: () => T): T;
	/** Connect prompts waiting for a `connect` call. */
	heldCount(): number;
	/** Shows held connect prompts now (inside a connect call). */
	serveHeld(): Promise<number>;
	/** Called when a connect prompt is held (for `connect wait`). */
	onHeld(listener: () => void): () => void;
}

export interface ElicitationBridgeOptions {
	server: Server;
	/** From the environment: true / false, or undefined when unknown. */
	interactive: boolean | undefined;
	/** Why dialogs are off when the environment said headless (status text). */
	headlessReason?: string;
	/**
	 * Treat a decline of the first dialog that comes back at once like an
	 * instant cancel (a client that declines by policy, without a person).
	 */
	instantDeclineIsHeadless?: boolean;
	/** What the user should check when dialogs are accepted too fast. */
	fastAcceptAdvice?: string;
	/** Called when detection flips the registered "can prompt" value. */
	onInteractiveChange?: (interactive: boolean) => void;
	/** Called for each security dialog accepted too fast. */
	onFastAccept?: (entry: FastAccept) => void;
	now?: () => number;
	timeouts?: Partial<Record<string, number>>;
	/** Tests only; default FAST_ACCEPT_MS. */
	fastAcceptMs?: number;
	/** Tests only; default HELD_PROMPT_TTL_MS. */
	heldTtlMs?: number;
	/** Trust and handle of a contact, for the head lines of dialogs. */
	contactInfo?: DialogContactLookup;
	/**
	 * The device data dir, where connect dialogs save a review file (as the
	 * core does for approvals and checks). Undefined: no file.
	 */
	dataDir?: () => string | undefined;
}

interface Held {
	request: ConnectPromptRequest;
	signal: AbortSignal | undefined;
	resolve: (r: ConnectPromptResponse) => void;
	timer: ReturnType<typeof setTimeout>;
}

interface Scope {
	signal?: AbortSignal;
	tracker?: DialogTracker;
	inCall: boolean;
}

type Outcome = "accept" | "decline" | "cancel" | "error";

export function createElicitationBridge(
	options: ElicitationBridgeOptions,
): ElicitationBridge {
	const { server } = options;
	const now = options.now ?? Date.now;
	const timeouts = { ...TIMEOUTS, ...options.timeouts };
	const fastAcceptMs = options.fastAcceptMs ?? FAST_ACCEPT_MS;
	const heldTtlMs = options.heldTtlMs ?? HELD_PROMPT_TTL_MS;
	const scopes = new AsyncLocalStorage<Scope>();
	/** Why the session was detected as headless (undefined: not detected). */
	let detected: string | undefined;
	/** Why dialogs are blocked (undefined: not blocked). */
	let blocked: string | undefined;
	let firstDone = false;
	let activeCalls = 0;
	let openDialogs = 0;
	const held: Held[] = [];
	const heldListeners = new Set<() => void>();
	const fast: FastAccept[] = [];

	const caps = () => server.getClientCapabilities()?.elicitation;
	/** Per the MCP spec an empty `elicitation: {}` means form support. */
	const formSupported = () => {
		const c = caps();
		if (!c) return false;
		return c.form !== undefined || c.url === undefined;
	};
	const canPrompt = () =>
		options.interactive !== false && formSupported() && blocked === undefined;
	const registeredInteractive = () => canPrompt() && detected === undefined;

	const change = (apply: () => void) => {
		const before = registeredInteractive();
		apply();
		const after = registeredInteractive();
		if (before === after) return;
		try {
			options.onInteractiveChange?.(after);
		} catch {
			// re-registration problems surface in status
		}
	};

	const setDetected = (reason: string | undefined) => {
		const before = registeredInteractive();
		detected = reason;
		const after = registeredInteractive();
		if (before === after) return;
		try {
			options.onInteractiveChange?.(after);
		} catch {
			// re-registration problems surface in status
		}
	};

	/** Headless detection and recovery from one dialog's outcome. */
	const observe = (outcome: Outcome, elapsed: number) => {
		const first = !firstDone;
		firstDone = true;
		if (options.interactive === true) return;
		if (
			first &&
			(outcome === "cancel" ||
				outcome === "error" ||
				(outcome === "decline" && options.instantDeclineIsHeadless === true)) &&
			elapsed < FAST_CANCEL_MS
		) {
			setDetected(
				outcome === "cancel"
					? "the first dialog was cancelled at once"
					: outcome === "decline"
						? "the first dialog was declined at once"
						: "the first dialog failed at once",
			);
			return;
		}
		const human =
			outcome !== "error" &&
			elapsed >= (outcome === "accept" ? fastAcceptMs : FAST_CANCEL_MS);
		if (detected !== undefined && human) setDetected(undefined);
	};

	const signalOf = (extra?: AbortSignal): AbortSignal | undefined => {
		const scoped = scopes.getStore()?.signal;
		if (scoped && extra && scoped !== extra) {
			return AbortSignal.any([scoped, extra]);
		}
		return scoped ?? extra;
	};

	/** One elicitation with bookkeeping; undefined when it did not complete. */
	const request = async (
		kind: string,
		params: Parameters<Server["elicitInput"]>[0],
		extraSignal?: AbortSignal,
	): Promise<{ result: ElicitResult; elapsed: number } | undefined> => {
		const signal = signalOf(extraSignal);
		if (signal?.aborted) return undefined;
		// Some clients accept a form without fields on their own (full access
		// modes): a form must ask for at least one required answer.
		if (params.mode !== "url") {
			const schema = (
				params as {
					requestedSchema?: { properties?: object; required?: unknown };
				}
			).requestedSchema;
			const required = schema?.required;
			if (
				Object.keys(schema?.properties ?? {}).length === 0 ||
				!Array.isArray(required) ||
				required.length === 0
			) {
				return undefined;
			}
		}
		const tracker = scopes.getStore()?.tracker;
		const change = () => {
			try {
				tracker?.onChange?.();
			} catch {
				// a tracker listener never breaks a dialog
			}
		};
		openDialogs++;
		if (tracker) {
			tracker.open++;
			change();
		}
		const started = now();
		try {
			const result = await server.elicitInput(params, {
				timeout: timeouts[kind] ?? 10 * 60_000,
				...(signal ? { signal } : {}),
			});
			// An answer after the call ended (interrupted) is not used.
			if (signal?.aborted) return undefined;
			const elapsed = now() - started;
			observe(result.action, elapsed);
			return { result, elapsed };
		} catch {
			// Aborted (call or flow ended), timeout, transport error or an
			// answer that does not match the schema.
			if (!signal?.aborted) observe("error", now() - started);
			return undefined;
		} finally {
			openDialogs--;
			if (tracker) {
				tracker.open--;
				tracker.settled++;
				change();
			}
		}
	};

	/** One form dialog; undefined for cancel / decline / failure / too fast. */
	const elicit = async (
		kind: string,
		params: FormRequest,
		signal?: AbortSignal,
		security = SECURITY_KINDS.has(kind),
	): Promise<Answer | undefined> => {
		if (!canPrompt()) return undefined;
		const r = await request(kind, params, signal);
		if (!r) return undefined;
		const { result, elapsed } = r;
		if (result.action !== "accept" || !result.content) return undefined;
		if (security && elapsed < fastAcceptMs) {
			const entry = { kind, at: now(), elapsedMs: elapsed };
			fast.push(entry);
			if (fast.length > 20) fast.shift();
			try {
				options.onFastAccept?.(entry);
			} catch {
				// reporting is best effort
			}
			return undefined;
		}
		return result.content;
	};

	const askPolicy = async (
		req: UserPromptRequest,
	): Promise<UserPromptResponse> => {
		const dismissed = {
			kind: req.kind,
			dismissed: true,
		} as UserPromptResponse;
		const form = renderPolicyPrompt(req, options.contactInfo);
		if (!form) return dismissed;
		const content = await elicit(req.kind, form);
		if (!content) return dismissed;
		return parsePolicyAnswer(req, content) ?? dismissed;
	};

	const askConnectNow = async (
		req: ConnectPromptRequest,
		signal?: AbortSignal,
	): Promise<ConnectPromptResponse> => {
		const dismissed = { kind: req.kind, dismissed: true } as const;
		const file = writeDialogReview(options.dataDir, connectReviewText(req));
		try {
			const content = await elicit(
				req.kind,
				renderConnectPrompt(req, file),
				signal,
			);
			if (!content) return dismissed;
			return parseConnectAnswer(req, content) ?? dismissed;
		} finally {
			if (file) removeReviewFile(file);
		}
	};

	const bridge: ElicitationBridge = {
		canPrompt,
		canOpenUrl: () => canPrompt() && caps()?.url !== undefined,
		registeredInteractive,
		get headless() {
			return options.interactive === false || detected !== undefined;
		},
		get blocked() {
			return blocked;
		},
		setBlocked(reason) {
			if (reason === blocked) return;
			change(() => {
				blocked = reason;
			});
		},
		dialogStatus() {
			let text: string;
			if (!formSupported()) {
				text = "not available (the client does not support dialogs)";
			} else if (blocked !== undefined) {
				text = `not available (${blocked})`;
			} else if (options.interactive === false) {
				text = `not available (${options.headlessReason ?? "headless run, or COLLAB_INTERACTIVE=0"})`;
			} else if (detected !== undefined) {
				text = `limited: ${detected}, so this session looks headless and items that need a dialog go to other sessions; a dialog answered here restores it`;
			} else {
				text = "available";
			}
			const last = fast.at(-1);
			if (last) {
				text += `. ${fast.length} security dialog(s) were accepted faster than ${fastAcceptMs} ms and treated as closed (last: ${last.kind}); ${options.fastAcceptAdvice ?? "check for an Elicitation hook that answers collab dialogs"}`;
			}
			return text;
		},
		fastAccepts: () => [...fast],
		ask(req) {
			return askPolicy(req) as never;
		},
		askConnect(req, opts) {
			const signal = opts?.signal;
			const scope = scopes.getStore();
			// Shown now only inside a call and when no other dialog is open.
			if ((scope?.inCall || activeCalls > 0) && openDialogs === 0) {
				return askConnectNow(req, signal) as never;
			}
			return new Promise((resolve) => {
				const drop = () => {
					const i = held.indexOf(entry);
					if (i < 0) return;
					held.splice(i, 1);
					clearTimeout(entry.timer);
					signal?.removeEventListener("abort", drop);
					resolve({ kind: req.kind, dismissed: true } as never);
				};
				const entry: Held = {
					request: req,
					signal,
					resolve: resolve as (r: ConnectPromptResponse) => void,
					timer: setTimeout(drop, heldTtlMs),
				};
				(entry.timer as { unref?: () => void }).unref?.();
				signal?.addEventListener("abort", drop, { once: true });
				held.push(entry);
				for (const l of [...heldListeners]) l();
			});
		},
		async confirm(input) {
			const message = input.untrusted
				? renderMessage(
						[input.message],
						input.untrusted.text,
						input.untrusted.origin,
					)
				: input.message;
			const content = await elicit("confirm", {
				mode: "form",
				message,
				requestedSchema: {
					type: "object",
					properties: {
						choice: choiceField("Decision", [
							["yes", input.yes],
							["no", input.no],
						]),
					},
					required: ["choice"],
				},
			});
			return content?.choice === "yes";
		},
		form(input) {
			return elicit(input.kind, input.request, undefined, input.security);
		},
		async openUrl(input) {
			if (!bridge.canOpenUrl()) return "unsupported";
			const r = await request("url", {
				mode: "url",
				message: input.message,
				url: input.url,
				elicitationId: input.elicitationId,
			});
			return r ? r.result.action : "cancel";
		},
		async completeUrl(elicitationId) {
			try {
				if (caps()?.url === undefined) return;
				await server.createElicitationCompletionNotifier(elicitationId)();
			} catch {
				// best effort
			}
		},
		async inCall(signal, run) {
			activeCalls++;
			try {
				return await scopes.run({ signal, inCall: true }, run);
			} finally {
				activeCalls--;
			}
		},
		track(tracker, run) {
			const outer = scopes.getStore();
			return scopes.run(
				{
					...(outer?.signal ? { signal: outer.signal } : {}),
					tracker,
					inCall: outer?.inCall ?? false,
				},
				run,
			);
		},
		heldCount: () => held.length,
		async serveHeld() {
			let served = 0;
			while (held.length > 0) {
				const entry = held.shift();
				if (!entry) break;
				clearTimeout(entry.timer);
				entry.resolve(await askConnectNow(entry.request, entry.signal));
				served++;
			}
			return served;
		},
		onHeld(listener) {
			heldListeners.add(listener);
			return () => heldListeners.delete(listener);
		},
	};
	return bridge;
}

/**
 * Saves `text` to a new owner-only review file in the device's review dir
 * (the one the core uses for result checks). Undefined when there is no
 * data dir or the file cannot be written (the dialog then shows the text
 * only). The caller removes the file once the dialog is answered.
 */
export function writeDialogReview(
	dataDir: (() => string | undefined) | undefined,
	text: string,
): string | undefined {
	try {
		const dir = dataDir?.();
		if (!dir) return undefined;
		return writeReviewFile(resultReviewDir(dir), text);
	} catch {
		return undefined;
	}
}

// ---- rendering ----
//
// The most restrictive client we target shows only the first lines of a
// dialog message (about 3, cut at the terminal width) and hides the rest
// behind "... (+N more lines)" with no way to expand it. So every security dialog puts the
// decision-critical facts, in compact form, into its first DIALOG_HEAD_LINES
// lines of at most about HEAD_LINE_WIDTH columns (who, what, where the full
// content is), and repeats key facts in the field titles and option labels
// (at most about LABEL_WIDTH columns), which are always shown.
//
// Field titles and option labels never contain a double quote: one client
// shows such a label as an escaped JSON string. Contact- or agent-supplied
// text in head lines and labels is clipped to one line and put in single
// quotes, with any quote inside turned into a backtick (it cannot fake a
// line break or a closing quote); the full text follows in the delimited
// untrusted block and in an owner-only review file whose path is on line 3.

/** Lines of a dialog message the strictest client shows before cutting it off. */
export const DIALOG_HEAD_LINES = 3;
/** Columns a head line should fit in. */
export const HEAD_LINE_WIDTH = 100;
/** Columns a field title or option label should fit in. */
export const LABEL_WIDTH = 50;
/** Untrusted text in a head line (title, preview), in columns. */
export const HEAD_TEXT_CHARS = 40;
/** A contact name (local name, self-declared name) in head lines and labels, in columns. */
export const NAME_CHARS = 16;

/** What the connector knows about a contact (from its contact book). */
export interface DialogContactInfo {
	/** "verified", "vouched", ... */
	trust?: string;
	/** `handle@host` reported by the server at connect time. */
	handle?: string;
}

export type DialogContactLookup = (
	deviceId: string,
) => DialogContactInfo | undefined;

function choiceField(
	title: string,
	options: ReadonlyArray<readonly [string, string]>,
) {
	return {
		type: "string" as const,
		title,
		oneOf: options.map(([value, label]) => ({ const: value, title: label })),
	};
}

// East Asian wide and fullwidth characters and emoji take 2 columns.
const WIDE =
	/[\p{Emoji_Presentation}\u1100-\u115f\u2e80-\u303e\u3041-\u33ff\u3400-\u4dbf\u4e00-\u9fff\ua000-\ua4cf\ua960-\ua97f\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6\u{17000}-\u{18cff}\u{1b000}-\u{1b2ff}\u{1f300}-\u{1f64f}\u{1f900}-\u{1f9ff}\u{20000}-\u{3fffd}]/u;

/**
 * Terminal columns of `text`: 2 per wide character, 1 per other code point
 * (combining marks too, which errs on the long side).
 */
export function displayWidth(text: string): number {
	let width = 0;
	for (const c of text) width += WIDE.test(c) ? 2 : 1;
	return width;
}

/** `text` cut to at most `max` columns, then `more` if anything was cut. */
function clipColumns(text: string, max: number, more: string): string {
	if (displayWidth(text) <= max) return text;
	let out = "";
	let width = 0;
	for (const c of text) {
		const w = WIDE.test(c) ? 2 : 1;
		if (width + w > max) break;
		out += c;
		width += w;
	}
	return `${out.trimEnd()}${more}`;
}

// Quotes and the characters that look like them in a terminal.
const QUOTE_LIKE =
	/["'\u00b4\u02b9\u02bb\u02bc\u02bd\u02c8\u02ca\u2018-\u201f\u2032-\u2037\u275b-\u275e\u301d-\u301f\uff02\uff07\p{Pi}\p{Pf}]/gu;

/**
 * One line, at most `max` columns (+ "..."), in single quotes. Quotes and
 * quote lookalikes inside become backticks; control, format and separator
 * characters spaces.
 */
export function clipQuoted(text: string, max: number): string {
	const flat = text
		.replace(/[\s\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ")
		.replace(QUOTE_LIKE, "`")
		.trim();
	return `'${clipColumns(flat, max, "...")}'`;
}

/** `AbCdEfGh..`: the start of a device id. */
export function shortDevice(id: string): string {
	return id.length > 10 ? `${id.slice(0, 8)}..` : id;
}

/** A path for a dialog: the home directory as `~`, so it fits on one line. */
export function shortPath(path: string, home: string = safeHome()): string {
	if (!home) return path;
	const base = home.replace(/[\\/]+$/, "");
	if (path.startsWith(`${base}/`) || path.startsWith(`${base}\\`)) {
		return `~${path.slice(base.length)}`;
	}
	return path;
}

function safeHome(): string {
	try {
		return homedir();
	} catch {
		return "";
	}
}

/** A server-reported handle, clipped for a head line or label. */
function clipHandle(handle: string, max: number): string {
	const flat = handle
		.replace(/[\s\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, "")
		.replace(QUOTE_LIKE, "");
	return clipColumns(flat, max, "..");
}

type HeadContact = Pick<
	PromptContact,
	"deviceId" | "localName" | "hasLocalName" | "ownDevice"
>;

/**
 * The compact identity of a contact for head lines:
 * `'alice' alice@host (device AbCdEfGh.., verified)`, or for an own device
 * `'PC2' (device AbCdEfGh.., verified, own device)`.
 */
export function contactHead(
	contact: HeadContact,
	info: DialogContactInfo | undefined,
	nameMax = NAME_CHARS,
	handleMax = 24,
): string {
	const name = contact.hasLocalName
		? clipQuoted(contact.localName, nameMax)
		: "a device without a local name";
	// An own device has the user's own account: its handle tells nothing.
	const handle =
		info?.handle && !contact.ownDevice
			? ` ${clipHandle(info.handle, handleMax)}`
			: "";
	const tags = [
		`device ${shortDevice(contact.deviceId)}`,
		...(info?.trust ? [info.trust] : []),
		...(contact.ownDevice ? ["own device"] : []),
	];
	return `${name}${handle} (${tags.join(", ")})`;
}

const HEAD_BUDGETS = [
	[NAME_CHARS, 24],
	[NAME_CHARS, 12],
	[10, 12],
	[6, 6],
] as const;

/**
 * `${before}${contactHead}${after}` in HEAD_LINE_WIDTH columns: the name and
 * handle get shorter until it fits; the device and trust are always shown.
 */
function contactLine(
	before: string,
	contact: HeadContact,
	info: DialogContactInfo | undefined,
	after = "",
): string {
	let line = "";
	for (const [name, handle] of HEAD_BUDGETS) {
		line = `${before}${contactHead(contact, info, name, handle)}${after}`;
		if (displayWidth(line) <= HEAD_LINE_WIDTH) break;
	}
	return line;
}

/** Short name of a contact for option labels. */
function labelName(contact: HeadContact): string {
	return contact.hasLocalName
		? clipQuoted(contact.localName, NAME_CHARS)
		: `device ${shortDevice(contact.deviceId)}`;
}

/**
 * A dialog message: exactly DIALOG_HEAD_LINES head lines (core-generated
 * facts, untrusted parts clipped and quoted), then the other core lines,
 * then the untrusted block.
 */
export function renderDialog(
	head: readonly [string, string, string],
	body: string[],
	untrustedText?: string,
	origin?: string,
): string {
	const lines = head.map((l) => l.replace(/[\r\n]+/g, " ") || "-");
	return renderMessage([lines.join("\n"), ...body], untrustedText, origin);
}

export function renderMessage(
	core: string[],
	untrustedText?: string,
	origin?: string,
) {
	const head = core.filter((l) => l.length > 0).join("\n");
	if (untrustedText === undefined) return head;
	const block = untrusted(
		untrustedText,
		DIALOG_UNTRUSTED_CHARS,
		origin ?? "the other side",
	);
	return `${head}\n\n${block}`;
}

function excerpt(head: string, notShown: number, tail: string): string {
	const parts = [head];
	if (notShown > 0) parts.push(`[... ${notShown} characters not shown ...]`);
	if (tail) parts.push(tail);
	return parts.join("\n");
}

function fileLine(what: string, file: string | null | undefined): string {
	return file
		? `${what}: ${shortPath(file)}`
		: `${what}: below (no review file)`;
}

function sendOrCancel(
	options: readonly string[],
	labels: Record<string, string>,
	title: string,
) {
	return {
		type: "object" as const,
		properties: {
			choice: choiceField(
				title,
				options.map((o) => [o, labels[o] ?? o] as const),
			),
		},
		required: ["choice"],
	};
}

const CONTENT_WHAT: Record<string, string> = {
	message: "message",
	task: "task request",
	answer: "answer",
	signal: "signal",
};

const POLICY_LABELS: Record<string, string> = {
	confirm: "Confirm the change",
	reject: "Reject",
};

function safeLookup(
	lookup: DialogContactLookup | undefined,
	deviceId: string,
): DialogContactInfo | undefined {
	try {
		return lookup?.(deviceId);
	} catch {
		return undefined;
	}
}

/**
 * `from 'bob' (device AbCdEfGh..)` (the device only with `device`),
 * `from all your own devices`, ...
 */
function policySubject(request: PolicyChangePrompt, device: boolean): string {
	const s = request.subject;
	if (s.scope === "contact") {
		const c = s.contact;
		if (!c.hasLocalName) return `from device ${shortDevice(c.deviceId)}`;
		const name = clipQuoted(c.localName, NAME_CHARS);
		return device
			? `from ${name} (device ${shortDevice(c.deviceId)})`
			: `from ${name}`;
	}
	if (s.scope === "group") return "from all your own devices";
	return "from every contact (the default)";
}

function policyWarning(
	request: PolicyChangePrompt,
	risks: readonly string[],
): string | undefined {
	const who = policySubject(request, true);
	const has = (r: string) => risks.includes(r);
	if (has("tasks_without_asking") && has("results_without_check")) {
		return `WARNING: tasks ${who} run WITHOUT ASKING, NO RESULT CHECK`;
	}
	if (has("tasks_without_asking")) {
		return `WARNING: tasks ${who} will run WITHOUT ASKING YOU`;
	}
	if (has("results_without_check")) {
		return `WARNING: results of tasks ${who} go out WITHOUT YOUR CHECK`;
	}
	if (has("messages_without_asking")) {
		return `WARNING: messages ${who} reach the agent WITHOUT ASKING YOU`;
	}
	return undefined;
}

/** The form for a policy prompt, or undefined for a kind this connector does not know. */
export function renderPolicyPrompt(
	request: UserPromptRequest,
	lookup?: DialogContactLookup,
): FormRequest | undefined {
	switch (request.kind) {
		case "task_approval": {
			const sender = request.sender;
			const first = contactLine(
				"collab: task from ",
				sender,
				safeLookup(lookup, sender.deviceId),
			);
			const name = labelName(sender);
			const labels: Record<string, string> = {
				allow_once: "Allow this task once",
				always_allow: `Always allow tasks from ${name}`,
				decline: "Decline this task",
			};
			return {
				mode: "form",
				message: renderDialog(
					[
						first,
						`Title: ${clipQuoted(request.title, HEAD_TEXT_CHARS)}`,
						fileLine("Full request", request.requestFile),
					],
					[
						"Approve this task request?",
						request.notice,
						`From: ${sender.display}`,
					],
					`Title: ${request.title}\n\n${request.instructionsExcerpt}`,
					`the task request of ${sender.display}`,
				),
				requestedSchema: {
					type: "object",
					properties: {
						choice: choiceField(
							`Task from ${name}`,
							request.options.map((o) => [o, labels[o] ?? o]),
						),
						resultCheck: {
							type: "boolean",
							title: "Check the result before it is sent",
							default: request.resultCheckDefault,
						},
					},
					required: ["choice"],
				},
			};
		}
		case "result_check": {
			const extra: string[] = [];
			if (request.errorCode) extra.push(`Error code: ${request.errorCode}`);
			if (request.filePending) {
				extra.push(
					`File announced: ${request.filePending.name} (${request.filePending.size} bytes)`,
				);
			}
			const to = request.recipient;
			const info = safeLookup(lookup, to.deviceId);
			const name = labelName(to);
			const size = `${request.resultCharacters} chars`;
			return {
				mode: "form",
				message: renderDialog(
					[
						contactLine("collab: send a task result to ", to, info, "?"),
						`Task: ${clipQuoted(request.taskTitle, HEAD_TEXT_CHARS)} (${request.resultStatus}, ${size})`,
						fileLine("Full result", request.resultFile),
					],
					[request.summary, `To: ${to.display}`],
					[
						`Task: ${request.taskTitle}`,
						...extra,
						"",
						excerpt(
							request.resultHead,
							request.resultNotShown,
							request.resultTail,
						),
					].join("\n"),
					"the agent working on the task",
				),
				requestedSchema: sendOrCancel(
					request.options,
					{ send: `Send the result to ${name}`, cancel: "Do not send" },
					`Result (${size}) for ${name}`,
				),
			};
		}
		case "question_check": {
			const to = request.recipient;
			const info = safeLookup(lookup, to.deviceId);
			const name = labelName(to);
			const size = `${request.questionCharacters} chars`;
			return {
				mode: "form",
				message: renderDialog(
					[
						contactLine("collab: send a question to ", to, info, "?"),
						`Task: ${clipQuoted(request.taskTitle, HEAD_TEXT_CHARS)} (${size})`,
						fileLine("Full question", request.questionFile),
					],
					[request.summary, `To: ${to.display}`],
					`Task: ${request.taskTitle}\n\n${excerpt(
						request.questionHead,
						request.questionNotShown,
						request.questionTail,
					)}`,
					"the agent working on the task",
				),
				requestedSchema: sendOrCancel(
					request.options,
					{ send: `Send the question to ${name}`, cancel: "Do not send" },
					`Question (${size}) for ${name}`,
				),
			};
		}
		case "content_check": {
			const to = request.recipient;
			const info = safeLookup(lookup, to.deviceId);
			const name = labelName(to);
			const what = CONTENT_WHAT[request.what] ?? "message";
			const size = `${request.contentCharacters} chars`;
			const open =
				request.checkedTasks > 1
					? `Checked: their task ${clipQuoted(request.taskTitle, 20)} and ${request.checkedTasks - 1} more have the result check on`
					: `Checked: their task ${clipQuoted(request.taskTitle, 32)} has the result check on`;
			return {
				mode: "form",
				message: renderDialog(
					[
						contactLine(
							`collab: send ${what === "answer" ? "an" : "a"} ${what} to `,
							to,
							info,
							"?",
						),
						`${open} (${size})`,
						fileLine(`Full ${what}`, request.contentFile),
					],
					[request.summary, `To: ${to.display}`],
					excerpt(
						request.contentHead,
						request.contentNotShown,
						request.contentTail,
					),
					`the agent (a ${what} it wants to send)`,
				),
				requestedSchema: sendOrCancel(
					request.options,
					{ send: `Send the ${what} to ${name}`, cancel: "Do not send" },
					`${what[0]?.toUpperCase()}${what.slice(1)} (${size}) for ${name}`,
				),
			};
		}
		case "policy_change": {
			const warnings = request.warnings ?? [];
			const by =
				request.proposedBy === "user"
					? ""
					: " Proposed by the agent; confirm only if you asked for it.";
			const labels: Record<string, string> = {
				...POLICY_LABELS,
				...(warnings.length > 0
					? { confirm: "Confirm the change despite the warning" }
					: {}),
			};
			const first = `collab: change a permission?${by}`;
			let message: string;
			if (request.risks && request.newText !== undefined) {
				// Head: who asks, the compact warning (or what changes), the new rule.
				const what = request.action === "task" ? "tasks" : "messages";
				const warning = policyWarning(request, request.risks);
				const now = request.currentText ? ` Now: ${request.currentText}.` : "";
				message = renderDialog(
					[
						first,
						warning ?? `Change: ${what} ${policySubject(request, true)}`,
						`${request.newText}${now}`,
					],
					[...warnings, request.description],
				);
			} else {
				message =
					warnings.length > 0
						? renderDialog(
								[first, warnings[0] ?? "", request.description],
								warnings.slice(1),
							)
						: renderMessage([first, request.description]);
			}
			return {
				mode: "form",
				message,
				requestedSchema: {
					type: "object",
					properties: {
						choice: choiceField(
							warnings.length > 0 ? "Decision (read the warning)" : "Decision",
							request.options.map((o) => [o, labels[o] ?? o]),
						),
					},
					required: ["choice"],
				},
			};
		}
		default:
			return undefined;
	}
}

function pick(
	content: Answer,
	key: string,
	allowed: readonly string[],
): string | undefined {
	const v = content[key];
	return typeof v === "string" && allowed.includes(v) ? v : undefined;
}

export function parsePolicyAnswer(
	request: UserPromptRequest,
	content: Answer,
): UserPromptResponse | undefined {
	switch (request.kind) {
		case "task_approval": {
			const choice = pick(content, "choice", request.options);
			if (!choice) return undefined;
			const rc = content.resultCheck;
			return {
				kind: "task_approval",
				choice: choice as (typeof request.options)[number],
				resultCheck: typeof rc === "boolean" ? rc : request.resultCheckDefault,
			};
		}
		case "result_check": {
			const choice = pick(content, "choice", request.options);
			if (!choice) return undefined;
			return choice === "send"
				? {
						kind: "result_check",
						choice: "send",
						resultSha256: request.resultSha256,
					}
				: { kind: "result_check", choice: "cancel" };
		}
		case "question_check": {
			const choice = pick(content, "choice", request.options);
			if (!choice) return undefined;
			return choice === "send"
				? {
						kind: "question_check",
						choice: "send",
						questionSha256: request.questionSha256,
					}
				: { kind: "question_check", choice: "cancel" };
		}
		case "content_check": {
			const choice = pick(content, "choice", request.options);
			if (!choice) return undefined;
			return choice === "send"
				? {
						kind: "content_check",
						choice: "send",
						contentSha256: request.contentSha256,
					}
				: { kind: "content_check", choice: "cancel" };
		}
		case "policy_change": {
			const choice = pick(content, "choice", request.options);
			if (!choice) return undefined;
			return {
				kind: "policy_change",
				choice: choice as (typeof request.options)[number],
			};
		}
		default:
			return undefined;
	}
}

const CONNECT_LABELS: Record<string, string> = {
	accept: "Accept this device",
	reject: "Reject",
	own_device: "Yes, it is my own device",
	not_own_device: "No",
};

/** The text of a connect prompt's review file (all of it core or quoted). */
export function connectReviewText(request: ConnectPromptRequest): string {
	const peer = request.peer;
	return [
		`collab ${request.kind === "connect_confirm" ? "connect confirmation" : "own device question"}`,
		`device id: ${peer.deviceId} (keys verified with the code)`,
		...(request.kind === "connect_confirm" && request.codeFrom === "agent"
			? ["code: supplied by the agent, not typed by you in a dialog"]
			: []),
		`name the device gave itself: ${JSON.stringify(peer.displayName)}`,
		`account reported by the server: ${peer.serverAttestedHandle ?? "-"}`,
		`server: ${peer.serverHost}`,
		"",
		request.summary,
	].join("\n");
}

/**
 * The form for a connect prompt. Head lines: identity (device id, keys
 * verified, who supplied the code), the server-reported account and the
 * self-declared name (quoted), the server host. `reviewFile`: where the
 * same facts are saved, if any.
 */
export function renderConnectPrompt(
	request: ConnectPromptRequest,
	reviewFile?: string,
): FormRequest {
	const peer = request.peer;
	const fromAgent =
		request.kind === "connect_confirm" && request.codeFrom === "agent";
	const account = peer.serverAttestedHandle
		? clipHandle(peer.serverAttestedHandle, 40)
		: "not reported";
	const head: [string, string, string] = [
		request.kind === "connect_confirm"
			? fromAgent
				? `collab: the AGENT supplied this code. Connect with device ${peer.deviceId} (keys verified)?`
				: `collab: connect with device ${peer.deviceId} (keys verified with the code)?`
			: `collab: is device ${peer.deviceId} one of your own devices?`,
		`Account (per server): ${account}. Own name: ${clipQuoted(peer.displayName, NAME_CHARS)}`,
		`Server: ${peer.serverHost}`,
	];
	const claims = [
		`Name the device gave itself: ${peer.displayName}`,
		...(peer.serverAttestedHandle
			? [`Account handle reported by the server: ${peer.serverAttestedHandle}`]
			: []),
	].join("\n");
	const body = [
		request.summary,
		...(reviewFile ? [`Details: ${shortPath(reviewFile)}`] : []),
	];
	const message = renderDialog(head, body, claims, `device ${peer.deviceId}`);
	const short = shortDevice(peer.deviceId);
	if (request.kind === "connect_confirm") {
		const handle = peer.serverAttestedHandle
			? ` (${clipHandle(peer.serverAttestedHandle, 20)})`
			: "";
		const labels: Record<string, string> = {
			accept: `Accept device ${short}${handle}`,
			reject: "Reject",
		};
		return {
			mode: "form",
			message,
			requestedSchema: {
				type: "object",
				properties: {
					choice: choiceField(
						fromAgent
							? `Connect device ${short}? (code from the agent)`
							: `Connect with device ${short}?`,
						request.options.map((o) => [
							o,
							labels[o] ?? CONNECT_LABELS[o] ?? o,
						]),
					),
					localName: {
						type: "string",
						title: "Your name for this contact (this device only)",
						description:
							"Type a name you will recognize, or leave it empty. It is never filled in from what the other device or the server says.",
						maxLength: 64,
					},
				},
				required: ["choice"],
			},
		};
	}
	return {
		mode: "form",
		message,
		requestedSchema: {
			type: "object",
			properties: {
				choice: choiceField(
					`Is device ${short} your own device?`,
					request.options.map((o) => [o, CONNECT_LABELS[o] ?? o]),
				),
				label: {
					type: "string",
					title: "Label for your device",
					description: `For example: ${request.suggestedLabels.join(", ")}`,
					maxLength: 64,
				},
			},
			required: ["choice"],
		},
	};
}

export function parseConnectAnswer(
	request: ConnectPromptRequest,
	content: Answer,
): ConnectPromptResponse | undefined {
	const choice = pick(content, "choice", request.options);
	if (!choice) return undefined;
	if (request.kind === "connect_confirm") {
		const name = content.localName;
		return {
			kind: "connect_confirm",
			choice: choice as "accept" | "reject",
			...(choice === "accept" && typeof name === "string" && name.trim()
				? { localName: name.trim() }
				: {}),
		};
	}
	const label = content.label;
	return {
		kind: "connect_own_device",
		choice: choice as "own_device" | "not_own_device",
		...(choice === "own_device" && typeof label === "string" && label.trim()
			? { label: label.trim() }
			: {}),
	};
}

/** Every field title and option label of a form (for checks and tests). */
export function formLabels(form: FormRequest): string[] {
	const out: string[] = [];
	const props = (form.requestedSchema.properties ?? {}) as Record<
		string,
		{ title?: unknown; oneOf?: Array<{ title?: unknown }> }
	>;
	for (const p of Object.values(props)) {
		if (typeof p.title === "string") out.push(p.title);
		for (const o of p.oneOf ?? []) {
			if (typeof o.title === "string") out.push(o.title);
		}
	}
	return out;
}
