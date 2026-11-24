import {
	DeviceId,
	InstanceId,
	ItemId,
	longText,
	SINGLE_LINE_PATTERN,
	singleLine,
	TaskHints,
	ThreadId,
} from "@collab-mcp/protocol";
import type { Db } from "../store/db.ts";
import { nameTaken } from "./repo.ts";
import { deriveNeedsDialog } from "./rules.ts";
import {
	DispatchError,
	type IncomingItem,
	type InstanceRegistration,
	ITEM_KINDS,
	type ItemKind,
	type ReceivePolicy,
	type ThreadRef,
	type Workspace,
} from "./types.ts";
import { folderName, normalizeFolder } from "./workspace.ts";

export const MAX_NAME_LENGTH = 64;
export const MAX_FOLDERS = 32;
export const MAX_GIT_REMOTES = 32;
export const MAX_NOTE_BYTES = 4096;
export const MAX_THREADS_PER_MOVE = 500;
export const MAX_HARNESS_SESSION_BYTES = 256;

const Remote = singleLine(1, 2048);
const Harness = singleLine(0, 64);
const HarnessSession = singleLine(1, MAX_HARNESS_SESSION_BYTES);
const Note = longText(1, MAX_NOTE_BYTES);

export interface ValidItem {
	itemId: string;
	threadId: string;
	kind: ItemKind;
	senderDeviceId: string;
	needsDialog: boolean;
	hints: TaskHints;
}

/**
 * Validates an arriving item and derives `needsDialog` from the policy
 * decision. A `deny` decision (or anything malformed) is `invalid_item`.
 */
export function validateItem(
	item: IncomingItem,
	policy: ReceivePolicy,
): ValidItem {
	const fail = (what: string): never => {
		throw new DispatchError("invalid_item", what);
	};
	if (!item || typeof item !== "object") fail("not an object");
	if (!ItemId.safeParse(item.itemId).success) fail("itemId");
	if (!ThreadId.safeParse(item.threadId).success) fail("threadId");
	if (!DeviceId.safeParse(item.senderDeviceId).success) fail("senderDeviceId");
	if (!(ITEM_KINDS as readonly unknown[]).includes(item.kind)) fail("kind");
	if (!policy || typeof policy !== "object") fail("policy");
	if (policy.effect !== "allow" && policy.effect !== "ask") {
		fail("policy effect must be allow or ask");
	}
	if (typeof policy.resultCheck !== "boolean") fail("policy resultCheck");
	const hints = TaskHints.safeParse(item.hints ?? {});
	if (!hints.success) fail("hints");
	return {
		itemId: item.itemId,
		threadId: item.threadId,
		kind: item.kind,
		senderDeviceId: item.senderDeviceId,
		needsDialog: deriveNeedsDialog(policy),
		hints: hints.data ?? {},
	};
}

export function validateInstanceId(instanceId: string): string {
	if (!InstanceId.safeParse(instanceId).success) {
		throw new DispatchError("invalid_profile", "instanceId");
	}
	return instanceId;
}

export function validateThreadRef(thread: ThreadRef): ThreadRef {
	if (
		!thread ||
		typeof thread !== "object" ||
		!DeviceId.safeParse(thread.senderDeviceId).success ||
		!ThreadId.safeParse(thread.threadId).success
	) {
		throw new DispatchError("invalid_target", "thread");
	}
	return { senderDeviceId: thread.senderDeviceId, threadId: thread.threadId };
}

/** Validates and deduplicates thread keys (at most `MAX_THREADS_PER_MOVE`). */
export function validateThreadRefs(threads: readonly ThreadRef[]): ThreadRef[] {
	if (!Array.isArray(threads) || threads.length > MAX_THREADS_PER_MOVE) {
		throw new DispatchError("invalid_target", "threads");
	}
	const seen = new Set<string>();
	const out: ThreadRef[] = [];
	for (const t of threads) {
		const ref = validateThreadRef(t);
		const key = `${ref.senderDeviceId}/${ref.threadId}`;
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(ref);
	}
	return out;
}

export function validateNote(note: string | undefined): string | null {
	if (note === undefined || note === "") return null;
	if (!Note.safeParse(note).success) {
		throw new DispatchError("invalid_target", "note");
	}
	return note;
}

/** Validates a user-chosen friendly name (1..64 chars, single line). */
export function validateName(name: string): string {
	const n = typeof name === "string" ? name.trim() : "";
	if (
		n.length === 0 ||
		[...n].length > MAX_NAME_LENGTH ||
		!SINGLE_LINE_PATTERN.test(n)
	) {
		throw new DispatchError("invalid_name");
	}
	return n;
}

export interface ValidRegistration {
	instanceId: string;
	displayName: string | undefined;
	workspace: Workspace;
	canPrompt: boolean;
	acceptsUnattendedTasks: boolean;
	harness: string;
	harnessSessionId: string | null;
	harnessPid: number | null;
	lastUserActivityAt: number | null;
}

/** A harness session id (single line, 1..256 bytes) or a DispatchError. */
export function validateHarnessSessionId(harnessSessionId: unknown): string {
	if (
		typeof harnessSessionId !== "string" ||
		!HarnessSession.safeParse(harnessSessionId).success
	) {
		throw new DispatchError("invalid_profile", "harnessSessionId");
	}
	return harnessSessionId;
}

export function validateRegistration(
	reg: InstanceRegistration,
): ValidRegistration {
	const fail = (what: string): never => {
		throw new DispatchError("invalid_profile", what);
	};
	if (!reg || typeof reg !== "object") fail("not an object");
	validateInstanceId(reg.instanceId);
	const folders: string[] = [];
	const rawFolders = reg.workspace?.folders ?? [];
	if (!Array.isArray(rawFolders) || rawFolders.length > MAX_FOLDERS) {
		fail("folders");
	}
	for (const f of rawFolders) {
		if (typeof f !== "string" || f.length > 4096) fail("folder");
		const n = normalizeFolder(f);
		if (n === null) fail("folders must be absolute paths");
		if (n !== null && !folders.includes(n)) folders.push(n);
	}
	const gitRemotes: string[] = [];
	const rawRemotes = reg.workspace?.gitRemotes ?? [];
	if (!Array.isArray(rawRemotes) || rawRemotes.length > MAX_GIT_REMOTES) {
		fail("gitRemotes");
	}
	for (const r of rawRemotes) {
		if (!Remote.safeParse(r).success) fail("gitRemote");
		if (!gitRemotes.includes(r)) gitRemotes.push(r);
	}
	if (reg.canPrompt !== undefined && typeof reg.canPrompt !== "boolean") {
		fail("canPrompt");
	}
	if (
		reg.acceptsUnattendedTasks !== undefined &&
		typeof reg.acceptsUnattendedTasks !== "boolean"
	) {
		fail("acceptsUnattendedTasks");
	}
	const harness = reg.harness ?? "";
	if (!Harness.safeParse(harness).success) fail("harness");
	const harnessSessionId = reg.harnessSessionId ?? null;
	if (
		harnessSessionId !== null &&
		!HarnessSession.safeParse(harnessSessionId).success
	) {
		fail("harnessSessionId");
	}
	const harnessPid = reg.harnessPid ?? null;
	if (
		harnessPid !== null &&
		!(
			Number.isInteger(harnessPid) &&
			harnessPid > 0 &&
			harnessPid <= 2 ** 31 - 1
		)
	) {
		fail("harnessPid");
	}
	const activity = reg.lastUserActivityAt ?? null;
	if (activity !== null && !Number.isFinite(activity)) {
		fail("lastUserActivityAt");
	}
	const displayName =
		reg.displayName === undefined ? undefined : validateName(reg.displayName);
	return {
		instanceId: reg.instanceId,
		displayName,
		workspace: { folders, gitRemotes },
		canPrompt: reg.canPrompt ?? false,
		acceptsUnattendedTasks: reg.acceptsUnattendedTasks ?? false,
		harness,
		harnessSessionId,
		harnessPid,
		lastUserActivityAt: activity,
	};
}

/** Makes a folder name usable as a friendly name. */
function sanitizeName(raw: string): string {
	const cleaned = [...raw]
		.filter((ch) => SINGLE_LINE_PATTERN.test(ch))
		.join("")
		.trim();
	return [...cleaned].slice(0, MAX_NAME_LENGTH - 4).join("");
}

/** Default friendly name: requested name, else first folder name, else harness. */
export function baseName(reg: ValidRegistration): string {
	if (reg.displayName) return reg.displayName;
	const first = reg.workspace.folders[0];
	const candidates = [first ? folderName(first) : "", reg.harness, "instance"];
	for (const c of candidates) {
		const s = sanitizeName(c);
		if (s.length > 0) return s;
	}
	return "instance";
}

/**
 * `base`, else `base-2`, `base-3`, ... (case-insensitive clash check). The
 * base is shortened so the suffixed name stays within `MAX_NAME_LENGTH`.
 */
export function uniqueName(db: Db, base: string, selfId?: string): string {
	if (!nameTaken(db, base, selfId)) return base;
	const chars = [...base];
	for (let i = 2; ; i++) {
		const suffix = `-${i}`;
		const name = `${chars
			.slice(0, MAX_NAME_LENGTH - suffix.length)
			.join("")
			.trimEnd()}${suffix}`;
		if (!nameTaken(db, name, selfId)) return name;
	}
}
