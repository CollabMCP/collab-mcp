// Session focus (spec/topics.md): what a session works on, one line set by its
// agent or by the user, compared with the topics of incoming threads by the
// `topic` rule. Stored per instance in `dispatch_focus` (schema version 13),
// with the session's exposure to contact content, which decides whether the
// agent may change the focus without the user's confirmation.
//
// The dispatcher enforces the parts that do not need a dialog: a locked focus
// is only changed by the user, and an agent changes it at most
// MAX_AGENT_FOCUS_CHANGES times per FOCUS_WINDOW_MS. Asking the user before an
// exposed session's agent changes its focus is the connector's job (it needs a
// dialog); the dispatcher reports the exposure.

import { singleLine } from "@collabmcp/protocol";
import type { Db } from "../store/db.ts";
import type { Core } from "./core.ts";
import { getInstance } from "./repo.ts";
import { quote } from "./rules.ts";
import { DispatchError } from "./types.ts";
import { validateInstanceId } from "./validate.ts";

export const MAX_FOCUS_BYTES = 200;
export const MAX_AGENT_FOCUS_CHANGES = 10;
export const FOCUS_WINDOW_MS = 60 * 60 * 1000;

export const FocusText = singleLine(1, MAX_FOCUS_BYTES);

export type FocusSetter = "agent" | "user";

/** The focus of one instance (all null / false when nothing was ever set). */
export interface SessionFocus {
	text: string | null;
	/** Set by the user with lock: the agent cannot change it. */
	locked: boolean;
	setAt: number | null;
	setBy: FocusSetter | null;
	/**
	 * When the session was first shown content from a contact (an item it
	 * acknowledged, or inbox text a connector reported), or null.
	 */
	exposedAt: number | null;
}

export interface FocusChange {
	/** New text, or null to clear it. */
	text: string | null;
	by: FocusSetter;
	/** User only: true locks, false unlocks, undefined keeps the lock as it is. */
	lock?: boolean | undefined;
}

const EMPTY: SessionFocus = {
	text: null,
	locked: false,
	setAt: null,
	setBy: null,
	exposedAt: null,
};

interface FocusRow extends SessionFocus {
	windowStart: number | null;
	windowCount: number;
}

function n(v: unknown): number | null {
	if (v === null || v === undefined) return null;
	return typeof v === "bigint" ? Number(v) : Number(v);
}

function readRow(db: Db, instanceId: string): FocusRow | undefined {
	const r = db
		.prepare("SELECT * FROM dispatch_focus WHERE instance_id = ?")
		.get(instanceId);
	if (!r) return undefined;
	const by = r.set_by === "agent" || r.set_by === "user" ? r.set_by : null;
	return {
		text: typeof r.focus === "string" ? r.focus : null,
		locked: n(r.locked) === 1,
		setAt: n(r.set_at),
		setBy: by,
		exposedAt: n(r.exposed_at),
		windowStart: n(r.window_start),
		windowCount: n(r.window_count) ?? 0,
	};
}

function writeRow(db: Db, instanceId: string, row: FocusRow): void {
	db.prepare(
		`INSERT INTO dispatch_focus (instance_id, focus, locked, set_at, set_by, exposed_at, window_start, window_count)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT (instance_id) DO UPDATE SET focus = excluded.focus, locked = excluded.locked,
				set_at = excluded.set_at, set_by = excluded.set_by, exposed_at = excluded.exposed_at,
				window_start = excluded.window_start, window_count = excluded.window_count`,
	).run(
		instanceId,
		row.text,
		row.locked ? 1 : 0,
		row.setAt,
		row.setBy,
		row.exposedAt,
		row.windowStart,
		row.windowCount,
	);
}

/** The focus of an instance (empty when none was set). */
export function readFocus(db: Db, instanceId: string): SessionFocus {
	const row = readRow(db, instanceId);
	if (!row) return { ...EMPTY };
	const { windowStart: _s, windowCount: _c, ...focus } = row;
	return focus;
}

/** Focus texts of every instance that has one. */
export function allFocusTexts(db: Db): Map<string, string> {
	const out = new Map<string, string>();
	for (const r of db
		.prepare(
			"SELECT instance_id, focus FROM dispatch_focus WHERE focus IS NOT NULL",
		)
		.all()) {
		if (typeof r.focus === "string") out.set(String(r.instance_id), r.focus);
	}
	return out;
}

/** Validates focus text: one line, 1 to MAX_FOCUS_BYTES bytes, or null. */
export function validateFocusText(text: unknown): string | null {
	if (text === null) return null;
	if (typeof text !== "string") throw new DispatchError("invalid_focus");
	const trimmed = text.trim();
	const parsed = FocusText.safeParse(trimmed);
	if (!parsed.success) throw new DispatchError("invalid_focus");
	return parsed.data;
}

/**
 * Applies a focus change (call in a write transaction). Returns the new focus
 * and whether anything changed. Throws `focus_locked` when the agent tries to
 * change a locked focus or to lock or unlock, `focus_rate_limited` when the
 * agent changed it too often, `invalid_focus` for bad text.
 */
export function applyFocusChange(
	db: Db,
	instanceId: string,
	change: FocusChange,
	t: number,
): { focus: SessionFocus; changed: boolean } {
	const text = validateFocusText(change.text);
	if (change.by !== "agent" && change.by !== "user") {
		throw new DispatchError("invalid_focus", "setter");
	}
	if (change.lock !== undefined && typeof change.lock !== "boolean") {
		throw new DispatchError("invalid_focus", "lock");
	}
	const row: FocusRow = readRow(db, instanceId) ?? {
		...EMPTY,
		windowStart: null,
		windowCount: 0,
	};
	if (change.by === "agent") {
		if (change.lock !== undefined) {
			throw new DispatchError("focus_locked", "only the user locks a focus");
		}
		if (row.locked && (text !== row.text || change.lock !== undefined)) {
			throw new DispatchError(
				"focus_locked",
				"the user locked this session's focus",
			);
		}
	}
	const lock = change.by === "user" ? (change.lock ?? row.locked) : row.locked;
	if (text === row.text && lock === row.locked) {
		return { focus: readFocus(db, instanceId), changed: false };
	}
	if (change.by === "agent") {
		// A fixed window from the first change in it (so at most twice the
		// limit across a window boundary); a clock that went back restarts it.
		const fresh =
			row.windowStart === null ||
			t < row.windowStart ||
			t - row.windowStart >= FOCUS_WINDOW_MS;
		const count = fresh ? 0 : row.windowCount;
		if (count >= MAX_AGENT_FOCUS_CHANGES) {
			throw new DispatchError(
				"focus_rate_limited",
				`at most ${MAX_AGENT_FOCUS_CHANGES} changes per hour`,
			);
		}
		row.windowStart = fresh ? t : row.windowStart;
		row.windowCount = count + 1;
	}
	row.text = text;
	row.locked = lock;
	row.setAt = t;
	row.setBy = change.by;
	writeRow(db, instanceId, row);
	return { focus: readFocus(db, instanceId), changed: true };
}

/**
 * Whether the agent may change the focus now: not locked and within the rate
 * limit (checked before asking the user, so a confirmed change is not
 * refused afterwards).
 */
export function agentMayChangeFocus(
	db: Db,
	instanceId: string,
	t: number,
): boolean {
	const row = readRow(db, instanceId);
	if (!row) return true;
	if (row.locked) return false;
	const fresh =
		row.windowStart === null ||
		t < row.windowStart ||
		t - row.windowStart >= FOCUS_WINDOW_MS;
	return fresh || row.windowCount < MAX_AGENT_FOCUS_CHANGES;
}

/** Records that the instance was shown contact content (first time only). */
export function markExposedRow(db: Db, instanceId: string, t: number): void {
	const row = readRow(db, instanceId);
	if (row?.exposedAt != null) return;
	writeRow(
		db,
		instanceId,
		row
			? { ...row, exposedAt: t }
			: { ...EMPTY, exposedAt: t, windowStart: null, windowCount: 0 },
	);
}

/**
 * A newer instance of the same harness session takes over the focus, lock and
 * exposure of the previous one (they belong to the session, not to one
 * process of it), unless it has its own.
 */
export function inheritFocus(db: Db, fromId: string, toId: string): void {
	const from = readRow(db, fromId);
	if (!from) return;
	const to = readRow(db, toId);
	if (!to) {
		writeRow(db, toId, from);
		return;
	}
	// Both have a row: the stricter state wins (earliest exposure, a lock,
	// the fuller rate limit window); the newer text stays.
	const exposed = [from.exposedAt, to.exposedAt].filter(
		(x): x is number => x !== null,
	);
	const newer = (to.setAt ?? 0) >= (from.setAt ?? 0) ? to : from;
	writeRow(db, toId, {
		...newer,
		locked: from.locked || to.locked,
		exposedAt: exposed.length > 0 ? Math.min(...exposed) : null,
		windowStart:
			from.windowCount >= to.windowCount ? from.windowStart : to.windowStart,
		windowCount: Math.max(from.windowCount, to.windowCount),
	});
}

/** The focus operations both dispatcher modes share. */
export interface FocusOps {
	setInstanceFocus(instanceId: string, change: FocusChange): SessionFocus;
	focusOf(instanceId: string): SessionFocus;
	agentMayChangeFocus(instanceId: string): boolean;
	markExposed(instanceId: string): void;
}

export function createFocusOps(core: Core): FocusOps {
	const requireInstance = (tx: Db, instanceId: string) => {
		validateInstanceId(instanceId);
		if (!getInstance(tx, instanceId)) {
			throw new DispatchError("unknown_instance", instanceId);
		}
	};
	return {
		setInstanceFocus(instanceId, change) {
			return core.write((tx, emit) => {
				requireInstance(tx, instanceId);
				const t = core.now();
				const { focus, changed } = applyFocusChange(tx, instanceId, change, t);
				if (changed) {
					const what =
						focus.text === null ? "cleared" : `set to ${quote(focus.text)}`;
					emit({
						type: "focus_set",
						at: t,
						itemId: null,
						senderDeviceId: null,
						threadId: null,
						instanceId,
						previousInstanceId: null,
						rule: null,
						explanation: `focus ${what} by the ${change.by}${focus.locked ? " (locked)" : ""}`,
						reason: null,
						note: null,
					});
				}
				return focus;
			});
		},
		focusOf(instanceId) {
			validateInstanceId(instanceId);
			return readFocus(core.db, instanceId);
		},
		agentMayChangeFocus(instanceId) {
			validateInstanceId(instanceId);
			return agentMayChangeFocus(core.db, instanceId, core.now());
		},
		markExposed(instanceId) {
			core.write((tx) => {
				requireInstance(tx, instanceId);
				markExposedRow(tx, instanceId, core.now());
			});
		},
	};
}
