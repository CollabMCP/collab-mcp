import type { Db } from "../store/db.ts";
import { DEFAULT_RULE_ORDER, RULE_NAMES } from "./rules.ts";
import { DISPATCH_MODES, DispatchError, type DispatchMode } from "./types.ts";

/** Default time after which an assigned, untouched item moves on. */
export const DEFAULT_IGNORE_TIMEOUT_MS = 10 * 60 * 1000;
/** Default time without a heartbeat after which an instance counts as gone. */
export const DEFAULT_STALE_AFTER_MS = 30 * 1000;
/** Dispatch events older than this are pruned from the shared log. */
export const EVENT_RETENTION_MS = 24 * 60 * 60 * 1000;
/** Items in state `done` are pruned this long after they were finished. */
export const ITEM_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
/** Thread history rows older than this are pruned. */
export const HISTORY_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
/**
 * How long an instance that stopped responding keeps its name, instance pins
 * and acknowledged items (measured while some other process of the device was
 * demonstrably awake) before it is removed.
 */
export const GONE_GRACE_MS = 10 * 60 * 1000;

/**
 * Heartbeat interval connectors should use (heartbeat and `tick` at least
 * this often): a third of the stale period. A process that sees more than
 * two intervals pass between two of its own calls treats it as a clock jump
 * (suspend) and does not expire other instances in that call.
 */
export function heartbeatIntervalMs(staleAfterMs: number): number {
	return Math.floor(staleAfterMs / 3);
}

const MIN_DURATION_MS = 1000;
const MAX_DURATION_MS = 7 * 24 * 60 * 60 * 1000;

/** Per-device overrides stored in `dispatch_settings`. Unset keys use defaults. */
export interface DispatchSettings {
	mode?: DispatchMode;
	/** Rule names in order; `needs_dialog` always runs first. Omitted rules are off. */
	ruleOrder?: string[];
	ignoreTimeoutMs?: number;
	staleAfterMs?: number;
}

/** A settings change; `null` clears a stored override. */
export type DispatchSettingsPatch = {
	[K in keyof DispatchSettings]?: DispatchSettings[K] | null;
};

const KEYS = {
	mode: "mode",
	ruleOrder: "rule_order",
	ignoreTimeoutMs: "ignore_timeout_ms",
	staleAfterMs: "stale_after_ms",
} as const;

function isMode(v: unknown): v is DispatchMode {
	return (DISPATCH_MODES as readonly unknown[]).includes(v);
}

function isDuration(v: unknown): v is number {
	return (
		typeof v === "number" &&
		Number.isInteger(v) &&
		v >= MIN_DURATION_MS &&
		v <= MAX_DURATION_MS
	);
}

function parseJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

/**
 * Reads the stored overrides. Values that do not parse are ignored (the
 * default applies), and unknown rule names are dropped, so an older client
 * reading a newer client's settings keeps working.
 */
export function readDispatchSettings(db: Db): DispatchSettings {
	const rows = db.prepare("SELECT key, value FROM dispatch_settings").all();
	const raw = new Map(rows.map((r) => [String(r.key), String(r.value)]));
	const out: DispatchSettings = {};
	const mode = parseJson(raw.get(KEYS.mode) ?? "null");
	if (isMode(mode)) out.mode = mode;
	const order = parseJson(raw.get(KEYS.ruleOrder) ?? "null");
	if (Array.isArray(order)) {
		out.ruleOrder = order.filter(
			(n): n is string => typeof n === "string" && RULE_NAMES.includes(n),
		);
	}
	const ignore = parseJson(raw.get(KEYS.ignoreTimeoutMs) ?? "null");
	if (isDuration(ignore)) out.ignoreTimeoutMs = ignore;
	const stale = parseJson(raw.get(KEYS.staleAfterMs) ?? "null");
	if (isDuration(stale)) out.staleAfterMs = stale;
	return out;
}

/** Validates and stores overrides (throws `invalid_settings`). */
export function writeDispatchSettings(
	db: Db,
	patch: DispatchSettingsPatch,
): DispatchSettings {
	const writes: [string, string | null][] = [];
	if (patch.mode !== undefined) {
		if (patch.mode !== null && !isMode(patch.mode)) {
			throw new DispatchError("invalid_settings", "unknown mode");
		}
		writes.push([
			KEYS.mode,
			patch.mode === null ? null : JSON.stringify(patch.mode),
		]);
	}
	if (patch.ruleOrder !== undefined) {
		if (patch.ruleOrder !== null) {
			const order = patch.ruleOrder;
			if (
				!Array.isArray(order) ||
				order.some((n) => typeof n !== "string" || !RULE_NAMES.includes(n)) ||
				new Set(order).size !== order.length
			) {
				throw new DispatchError(
					"invalid_settings",
					`rule order must list distinct rules from: ${RULE_NAMES.join(", ")}`,
				);
			}
		}
		writes.push([
			KEYS.ruleOrder,
			patch.ruleOrder === null ? null : JSON.stringify(patch.ruleOrder),
		]);
	}
	for (const key of ["ignoreTimeoutMs", "staleAfterMs"] as const) {
		const v = patch[key];
		if (v === undefined) continue;
		if (v !== null && !isDuration(v)) {
			throw new DispatchError(
				"invalid_settings",
				`${key} must be an integer between ${MIN_DURATION_MS} and ${MAX_DURATION_MS}`,
			);
		}
		writes.push([KEYS[key], v === null ? null : JSON.stringify(v)]);
	}
	const apply = (tx: Db) => {
		for (const [key, value] of writes) {
			if (value === null) {
				tx.prepare("DELETE FROM dispatch_settings WHERE key = ?").run(key);
			} else {
				tx.prepare(
					"INSERT INTO dispatch_settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
				).run(key, value);
			}
		}
		return readDispatchSettings(tx);
	};
	return db.inTransaction ? apply(db) : db.transaction(apply);
}

/** Effective configuration: stored override, then caller default, then code default. */
export interface EffectiveSettings {
	ruleOrder: readonly string[];
	ignoreTimeoutMs: number;
	staleAfterMs: number;
}

export interface SettingsDefaults {
	ruleOrder?: readonly string[];
	ignoreTimeoutMs?: number;
	staleAfterMs?: number;
}

export function effectiveSettings(
	db: Db,
	defaults: SettingsDefaults = {},
): EffectiveSettings {
	const stored = readDispatchSettings(db);
	return {
		ruleOrder: stored.ruleOrder ?? defaults.ruleOrder ?? DEFAULT_RULE_ORDER,
		ignoreTimeoutMs:
			stored.ignoreTimeoutMs ??
			defaults.ignoreTimeoutMs ??
			DEFAULT_IGNORE_TIMEOUT_MS,
		staleAfterMs:
			stored.staleAfterMs ?? defaults.staleAfterMs ?? DEFAULT_STALE_AFTER_MS,
	};
}

/** The device's dispatch mode: stored override, else the connector's default. */
export function resolveDispatchMode(
	db: Db,
	connectorDefault: DispatchMode,
): DispatchMode {
	return readDispatchSettings(db).mode ?? connectorDefault;
}
