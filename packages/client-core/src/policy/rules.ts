import type { DeviceId } from "@collab-mcp/protocol";
import type { Db, Row } from "../store/db.ts";
import {
	type ContactDirectory,
	isDeviceId,
	type ResolvedContact,
	resolveContact,
} from "./contacts.ts";
import { PolicyError } from "./errors.ts";
import {
	actionHasResult,
	POLICY_ACTIONS,
	POLICY_EFFECTS,
	POLICY_GROUPS,
	type PolicyAction,
	type PolicyDecision,
	type PolicyEffect,
	type PolicyGroup,
	type PolicyRequest,
	type PolicyRule,
	type PolicyScope,
} from "./types.ts";

/** Anything holding the device database (a `Store`). */
export interface PolicyStore {
	readonly db: Db;
}

/**
 * Used when the default rule for an action is missing from the store (e.g. an
 * action added after the store was seeded). Same values the migration seeds.
 */
export const BUILTIN_DEFAULT_RULES: Readonly<
	Record<PolicyAction, Readonly<PolicyRule>>
> = Object.freeze({
	message: builtinDefault("message", "allow", false),
	task: builtinDefault("task", "ask", true),
});

function builtinDefault(
	action: PolicyAction,
	effect: PolicyEffect,
	resultCheck: boolean,
): Readonly<PolicyRule> {
	return Object.freeze({
		scope: Object.freeze({ default: true as const }),
		action,
		effect,
		resultCheck,
		createdAt: 0,
		createdBy: "default" as const,
	});
}

export function isPolicyAction(value: unknown): value is PolicyAction {
	return (
		typeof value === "string" &&
		(POLICY_ACTIONS as readonly string[]).includes(value)
	);
}

export function isPolicyEffect(value: unknown): value is PolicyEffect {
	return (
		typeof value === "string" &&
		(POLICY_EFFECTS as readonly string[]).includes(value)
	);
}

export function assertPolicyAction(value: unknown): PolicyAction {
	if (!isPolicyAction(value)) {
		throw new PolicyError("invalid_input", "unknown action");
	}
	return value;
}

/** Validates a scope and returns a fresh copy (never trusts extra fields). */
export function assertPolicyScope(value: unknown): PolicyScope {
	if (value !== null && typeof value === "object") {
		const keys = Object.keys(value);
		const v = value as Record<string, unknown>;
		if (keys.length === 1) {
			if (keys[0] === "contact" && isDeviceId(v.contact)) {
				return { contact: v.contact };
			}
			if (
				keys[0] === "group" &&
				(POLICY_GROUPS as readonly unknown[]).includes(v.group)
			) {
				return { group: v.group as PolicyGroup };
			}
			if (keys[0] === "default" && v.default === true) {
				return { default: true };
			}
		}
	}
	throw new PolicyError("invalid_input", "invalid scope");
}

/** Storage key of a scope: [scope_kind, scope_value]. */
export function scopeKey(
	scope: PolicyScope,
): ["contact" | "group" | "default", string] {
	if ("contact" in scope) return ["contact", scope.contact];
	if ("group" in scope) return ["group", scope.group];
	return ["default", ""];
}

export function sameScope(a: PolicyScope, b: PolicyScope): boolean {
	const [ka, va] = scopeKey(a);
	const [kb, vb] = scopeKey(b);
	return ka === kb && va === vb;
}

/** Group names have this format; unknown groups (from newer clients) are skipped. */
const GROUP_NAME = /^[a-z][a-z0-9_]{0,63}$/;

type ParsedRow =
	| { kind: "rule"; rule: PolicyRule }
	| { kind: "skip" }
	| { kind: "invalid"; action: PolicyAction; reason: string };

function storedInteger(value: unknown): number | undefined {
	const n = typeof value === "bigint" ? Number(value) : value;
	return typeof n === "number" && Number.isSafeInteger(n) ? n : undefined;
}

/**
 * Parses a stored row. Rows with an unknown action or an unknown group (from
 * a newer client) are skipped; any other unreadable row with a known action
 * is "invalid" and makes evaluation of that action fail closed.
 */
function parseRow(row: Row): ParsedRow {
	const { scope_kind, scope_value, action, effect } = row;
	if (!isPolicyAction(action)) return { kind: "skip" };
	const invalid = (reason: string): ParsedRow => ({
		kind: "invalid",
		action,
		reason,
	});
	let scope: PolicyScope;
	if (scope_kind === "contact" && isDeviceId(scope_value)) {
		scope = { contact: scope_value };
	} else if (scope_kind === "group" && typeof scope_value === "string") {
		if (!(POLICY_GROUPS as readonly string[]).includes(scope_value)) {
			return GROUP_NAME.test(scope_value)
				? { kind: "skip" }
				: invalid("bad group");
		}
		scope = { group: scope_value as PolicyGroup };
	} else if (scope_kind === "default" && scope_value === "") {
		scope = { default: true };
	} else {
		return invalid("bad scope");
	}
	if (!isPolicyEffect(effect)) return invalid("bad effect");
	const resultCheck = storedInteger(row.result_check);
	if (resultCheck !== 0 && resultCheck !== 1) {
		return invalid("bad result_check");
	}
	const createdAt = storedInteger(row.created_at);
	if (createdAt === undefined || createdAt < 0) {
		return invalid("bad created_at");
	}
	const createdBy = row.created_by;
	if (createdBy !== "user" && createdBy !== "default") {
		return invalid("bad created_by");
	}
	return {
		kind: "rule",
		rule: {
			scope,
			action,
			effect,
			resultCheck:
				actionHasResult(action) && effect !== "deny" && resultCheck === 1,
			createdAt,
			createdBy,
		},
	};
}

function invalidRuleError(action: PolicyAction, reason: string): PolicyError {
	return new PolicyError("invalid_rule", `${action}: ${reason}`);
}

const SELECT_COLUMNS =
	"scope_kind, scope_value, action, effect, result_check, created_at, created_by";

/** Parsed rules plus, per action, the first unreadable row found. */
interface RuleSnapshot {
	rules: PolicyRule[];
	invalid: Map<PolicyAction, string>;
}

function snapshot(rows: Row[]): RuleSnapshot {
	const rules: PolicyRule[] = [];
	const invalid = new Map<PolicyAction, string>();
	for (const row of rows) {
		const parsed = parseRow(row);
		if (parsed.kind === "rule") rules.push(parsed.rule);
		else if (parsed.kind === "invalid" && !invalid.has(parsed.action)) {
			invalid.set(parsed.action, parsed.reason);
		}
	}
	return { rules, invalid };
}

/**
 * All stored rules this client understands, ordered default, groups, contacts.
 * Rows with unknown actions or groups (written by a newer client) are skipped.
 * Throws PolicyError "invalid_rule" when a row with a known action is
 * unreadable (it can be replaced or removed with `proposePolicyChange`).
 */
export function listPolicyRules(store: PolicyStore): PolicyRule[] {
	const snap = snapshot(
		store.db
			.prepare(
				`SELECT ${SELECT_COLUMNS} FROM policy_rules ORDER BY CASE scope_kind WHEN 'default' THEN 0 WHEN 'group' THEN 1 ELSE 2 END, scope_value, action`,
			)
			.all(),
	);
	for (const [action, reason] of snap.invalid) {
		throw invalidRuleError(action, reason);
	}
	return snap.rules;
}

/** Stored rule state for one (scope, action): a rule, nothing, or unreadable. */
export type StoredRule =
	| { kind: "rule"; rule: PolicyRule }
	| { kind: "none" }
	| { kind: "invalid"; reason: string };

/** Reads the stored row for exactly this scope and action (internal). */
export function readStoredRule(
	db: Db,
	scope: PolicyScope,
	action: PolicyAction,
): StoredRule {
	const [kind, value] = scopeKey(assertPolicyScope(scope));
	const row = db
		.prepare(
			`SELECT ${SELECT_COLUMNS} FROM policy_rules WHERE scope_kind = ? AND scope_value = ? AND action = ?`,
		)
		.get(kind, value, assertPolicyAction(action));
	if (!row) return { kind: "none" };
	const parsed = parseRow(row);
	if (parsed.kind === "rule") return parsed;
	if (parsed.kind === "invalid") {
		return { kind: "invalid", reason: parsed.reason };
	}
	return { kind: "none" };
}

/**
 * The stored rule for exactly this scope and action, if any. Throws
 * PolicyError "invalid_rule" when that row is unreadable.
 */
export function getPolicyRule(
	store: PolicyStore,
	scope: PolicyScope,
	action: PolicyAction,
): PolicyRule | undefined {
	const stored = readStoredRule(store.db, scope, action);
	if (stored.kind === "invalid") throw invalidRuleError(action, stored.reason);
	return stored.kind === "rule" ? stored.rule : undefined;
}

/**
 * Current policy revision (meta key "policy_revision"). Every rule write
 * increments it, so a value read earlier tells whether any rule changed since.
 */
export function readPolicyRevision(db: Db): number {
	const row = db
		.prepare("SELECT value FROM meta WHERE key = 'policy_revision'")
		.get();
	const value = row?.value;
	if (typeof value !== "string" || !/^(0|[1-9][0-9]{0,14})$/.test(value)) {
		throw new PolicyError("invalid_rule", "missing policy revision");
	}
	return Number(value);
}

/** Increments the policy revision (call inside the write transaction). */
export function bumpPolicyRevision(db: Db): void {
	const next = readPolicyRevision(db) + 1;
	db.prepare("UPDATE meta SET value = ? WHERE key = 'policy_revision'").run(
		String(next),
	);
}

function decide(
	rules: readonly PolicyRule[],
	invalid: ReadonlyMap<PolicyAction, string>,
	contact: ResolvedContact,
	action: PolicyAction,
): PolicyDecision {
	const reason = invalid.get(action);
	if (reason !== undefined) {
		return {
			effect: "deny",
			resultCheck: false,
			source: "invalid_rule",
			error: invalidRuleError(action, reason),
		};
	}
	const forAction = rules.filter((r) => r.action === action);
	const pick = (
		source: "contact" | "own_devices" | "default",
		rule: PolicyRule,
	): PolicyDecision => ({
		effect: rule.effect,
		resultCheck:
			actionHasResult(action) && rule.effect !== "deny" && rule.resultCheck,
		source,
		matchedRule: rule,
	});

	const byContact = forAction.find(
		(r) => "contact" in r.scope && r.scope.contact === contact.deviceId,
	);
	if (byContact) return pick("contact", byContact);
	if (contact.ownDevice) {
		const byGroup = forAction.find(
			(r) => "group" in r.scope && r.scope.group === "own_devices",
		);
		if (byGroup) return pick("own_devices", byGroup);
	}
	const byDefault = forAction.find((r) => "default" in r.scope);
	return pick("default", byDefault ?? BUILTIN_DEFAULT_RULES[action]);
}

/**
 * Pure evaluation over a snapshot of rules. Precedence: a rule for the
 * contact, then the own_devices group rule (only when the contact directory
 * says the user confirmed it as an own device), then the default rule, then
 * the built-in default. The most specific rule wins regardless of its effect.
 */
export function evaluateRules(
	rules: readonly PolicyRule[],
	contacts: ContactDirectory,
	request: PolicyRequest,
): PolicyDecision {
	const action = assertPolicyAction(request?.action);
	const contact = resolveContact(contacts, request?.deviceId);
	return decide(rules, new Map(), contact, action);
}

function rulesFor(db: Db, deviceId: DeviceId): RuleSnapshot {
	return snapshot(
		db
			.prepare(
				`SELECT ${SELECT_COLUMNS} FROM policy_rules WHERE scope_kind IN ('default', 'group') OR (scope_kind = 'contact' AND scope_value = ?)`,
			)
			.all(deviceId),
	);
}

/**
 * Effective decision for `contact` and `action` if the stored rule for
 * `without` were removed (internal; used to describe a removal).
 */
export function evaluateWithout(
	db: Db,
	contact: ResolvedContact,
	action: PolicyAction,
	without: PolicyScope,
): PolicyDecision {
	const snap = rulesFor(db, contact.deviceId);
	const rules = snap.rules.filter(
		(r) => !(r.action === action && sameScope(r.scope, without)),
	);
	return decide(rules, snap.invalid, contact, action);
}

/**
 * Evaluates the policy for an incoming item from `request.deviceId`. The
 * own-device label comes from `contacts`, never from the caller. When a
 * relevant stored rule for the action is unreadable, the decision is "deny"
 * with source "invalid_rule" and an `error`; it never falls through to a
 * looser rule.
 */
export function evaluatePolicy(
	store: PolicyStore,
	contacts: ContactDirectory,
	request: PolicyRequest,
): PolicyDecision {
	const action = assertPolicyAction(request?.action);
	const contact = resolveContact(contacts, request?.deviceId);
	const snap = rulesFor(store.db, contact.deviceId);
	return decide(snap.rules, snap.invalid, contact, action);
}

export type EffectivePolicyEntry = PolicyDecision & { action: PolicyAction };

/** The effective policy for every known action, for showing (`/collab:policy`). */
export function describeEffectivePolicy(
	store: PolicyStore,
	contacts: ContactDirectory,
	deviceId: DeviceId,
): EffectivePolicyEntry[] {
	const contact = resolveContact(contacts, deviceId);
	const snap = rulesFor(store.db, contact.deviceId);
	return POLICY_ACTIONS.map((action) => ({
		action,
		...decide(snap.rules, snap.invalid, contact, action),
	}));
}
