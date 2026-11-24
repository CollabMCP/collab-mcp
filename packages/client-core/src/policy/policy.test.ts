import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MIGRATIONS, readSchemaVersion } from "../store/migrations.ts";
import { openStore, type Store } from "../store/store.ts";
import {
	APPROVAL_TTL_MS,
	applyAlwaysAllowFromApproval,
	assertContentSendApproved,
	assertQuestionSendApproved,
	assertResultSendApproved,
	type ContentSendApproval,
	createPolicyProposalLimiter,
	type PolicyChange,
	proposePolicyChange,
	type QuestionSendApproval,
	type ResultSendApproval,
	requestContentCheck,
	requestQuestionCheck,
	requestResultCheck,
	requestTaskApproval,
	resultCheckContent,
	type TaskApprovalInput,
	type TaskApprovalResponse,
} from "./changes.ts";
import { type ContactDirectory, emptyContactDirectory } from "./contacts.ts";
import { PolicyError } from "./errors.ts";
import type {
	ContentCheckPrompt,
	PolicyChangePrompt,
	QuestionCheckPrompt,
	ResultCheckPrompt,
	TaskApprovalPrompt,
	UserPrompter,
	UserPromptRequest,
	UserPromptResponse,
} from "./prompt.ts";
import { sha256Hex, writeReviewFile } from "./review.ts";
import {
	BUILTIN_DEFAULT_RULES,
	describeEffectivePolicy,
	evaluatePolicy,
	evaluateRules,
	getPolicyRule,
	listPolicyRules,
	readPolicyRevision,
} from "./rules.ts";
import { staticContactDirectory } from "./testing.ts";
import type {
	PolicyAction,
	PolicyEffect,
	PolicyRule,
	PolicyScope,
} from "./types.ts";

const BOB = `${"b".repeat(21)}A`;
const LAPTOP = `${"l".repeat(21)}Q`;
const CAROL = `${"c".repeat(21)}g`;
const MAL = `${"m".repeat(21)}A`;

const contacts = staticContactDirectory({
	[BOB]: { localName: "bob", ownDevice: false },
	[LAPTOP]: { localName: "my laptop", ownDevice: true },
});

let root: string;
let store: Store;
beforeEach(async () => {
	root = mkdtempSync(join(tmpdir(), "collab-policy-"));
	store = await openStore({ dataDir: join(root, "d") });
});
afterEach(() => {
	store.close();
	rmSync(root, { recursive: true, force: true });
});

type Answer = (request: UserPromptRequest) => unknown;

function prompter(
	answer: Answer,
	canPrompt = true,
): UserPrompter & { asked: UserPromptRequest[] } {
	const asked: UserPromptRequest[] = [];
	return {
		asked,
		canPrompt: () => canPrompt,
		ask: async <R extends UserPromptRequest>(request: R) => {
			asked.push(request);
			return answer(request) as UserPromptResponse<R["kind"]>;
		},
	};
}

const confirm = prompter(() => ({ kind: "policy_change", choice: "confirm" }));

async function setRule(change: PolicyChange): Promise<void> {
	const out = await proposePolicyChange(store, contacts, confirm, change);
	expect(["applied", "unchanged"]).toContain(out.status);
}

function rule(
	scope: PolicyScope,
	action: PolicyAction,
	effect: PolicyEffect,
	resultCheck = true,
): PolicyRule {
	return {
		scope,
		action,
		effect,
		resultCheck,
		createdAt: 1,
		createdBy: "user",
	};
}

function asked<K extends UserPromptRequest["kind"]>(
	p: { asked: UserPromptRequest[] },
	kind: K,
): Extract<UserPromptRequest, { kind: K }> {
	const prompt = p.asked.at(-1);
	if (prompt?.kind !== kind) throw new Error(`expected a ${kind} prompt`);
	return prompt as Extract<UserPromptRequest, { kind: K }>;
}

describe("evaluateRules precedence", () => {
	const rules: PolicyRule[] = [
		rule({ default: true }, "task", "ask"),
		rule({ default: true }, "message", "allow", false),
		rule({ group: "own_devices" }, "task", "allow", false),
		rule({ contact: BOB }, "task", "deny", false),
		rule({ contact: LAPTOP }, "message", "deny", false),
	];
	const cases: [
		string,
		ContactDirectory,
		string,
		PolicyAction,
		PolicyEffect,
		string,
		boolean,
	][] = [
		[
			"contact rule beats default",
			contacts,
			BOB,
			"task",
			"deny",
			"contact",
			false,
		],
		[
			"no contact rule: default",
			contacts,
			BOB,
			"message",
			"allow",
			"default",
			false,
		],
		[
			"own device: group rule",
			contacts,
			LAPTOP,
			"task",
			"allow",
			"own_devices",
			false,
		],
		[
			"own device: contact rule beats group",
			contacts,
			LAPTOP,
			"message",
			"deny",
			"contact",
			false,
		],
		[
			"stranger: group rule ignored",
			contacts,
			CAROL,
			"task",
			"ask",
			"default",
			true,
		],
		[
			"empty directory: never an own device",
			emptyContactDirectory,
			LAPTOP,
			"task",
			"ask",
			"default",
			true,
		],
	];
	for (const [name, dir, deviceId, action, effect, source, rc] of cases) {
		test(name, () => {
			const d = evaluateRules(rules, dir, { deviceId, action });
			expect(d.effect).toBe(effect);
			expect(d.source).toBe(source as never);
			expect(d.resultCheck).toBe(rc);
		});
	}

	test("deny is not special: a more specific allow wins over a default deny", () => {
		const d = evaluateRules(
			[
				rule({ default: true }, "task", "deny"),
				rule({ contact: BOB }, "task", "allow", false),
			],
			contacts,
			{ deviceId: BOB, action: "task" },
		);
		expect(d.effect).toBe("allow");
	});

	test("missing default falls back to the built-in default", () => {
		const d = evaluateRules([], contacts, { deviceId: BOB, action: "task" });
		expect(d.matchedRule).toBe(BUILTIN_DEFAULT_RULES.task);
		expect(d.effect).toBe("ask");
		expect(d.resultCheck).toBe(true);
	});

	test("messages and deny never carry a result check", () => {
		expect(
			evaluateRules(
				[rule({ contact: BOB }, "message", "allow", true)],
				contacts,
				{
					deviceId: BOB,
					action: "message",
				},
			).resultCheck,
		).toBe(false);
		expect(
			evaluateRules([rule({ contact: BOB }, "task", "deny", true)], contacts, {
				deviceId: BOB,
				action: "task",
			}).resultCheck,
		).toBe(false);
	});

	test("rejects malformed input", () => {
		expect(() =>
			evaluateRules([], contacts, { deviceId: "nope", action: "task" }),
		).toThrow(PolicyError);
		expect(() =>
			evaluateRules([], contacts, {
				deviceId: BOB,
				action: "file" as PolicyAction,
			}),
		).toThrow(PolicyError);
		expect(() =>
			evaluateRules([], {} as ContactDirectory, {
				deviceId: BOB,
				action: "task",
			}),
		).toThrow(PolicyError);
	});
});

describe("own-device label comes only from the contact directory", () => {
	const groupAllow = rule({ group: "own_devices" }, "task", "allow", false);

	test("a caller-supplied ownDevice flag is ignored", () => {
		const request = { deviceId: BOB, action: "task", ownDevice: true } as never;
		const d = evaluateRules([groupAllow], contacts, request);
		expect(d.source).toBe("default");
	});

	test("a server same-account hint cannot reach the own_devices rule", () => {
		// What a directory built carelessly from a server hint would return:
		// anything but an own `ownDevice: true` is treated as a stranger.
		const hints: ContactDirectory[] = [
			{ lookup: () => ({ localName: "x", ownDevice: "true" }) as never },
			{ lookup: () => ({ localName: "x", ownDevice: 1 }) as never },
			{
				lookup: () =>
					Object.create({ ownDevice: true, localName: "x" }) as never,
			},
			{ lookup: () => null as never },
			{ lookup: () => "own" as never },
			emptyContactDirectory,
		];
		for (const dir of hints) {
			const d = evaluateRules([groupAllow], dir, {
				deviceId: LAPTOP,
				action: "task",
			});
			expect(d.source).toBe("default");
		}
	});

	test("a throwing directory makes the call throw", () => {
		const broken: ContactDirectory = {
			lookup: () => {
				throw new Error("db down");
			},
		};
		expect(() =>
			evaluatePolicy(store, broken, { deviceId: BOB, action: "task" }),
		).toThrow("db down");
	});
});

describe("defaults", () => {
	test("a new store has message allow and task ask with result check", () => {
		const rules = listPolicyRules(store);
		expect(
			rules.map((r) => [r.action, r.effect, r.resultCheck, r.createdBy]),
		).toEqual([
			["message", "allow", false, "default"],
			["task", "ask", true, "default"],
		]);
		expect(
			evaluatePolicy(store, contacts, { deviceId: BOB, action: "message" })
				.effect,
		).toBe("allow");
		const ownTask = evaluatePolicy(store, contacts, {
			deviceId: LAPTOP,
			action: "task",
		});
		expect(ownTask.effect).toBe("ask");
		expect(ownTask.resultCheck).toBe(true);
		expect(ownTask.source).toBe("default");
		expect(readPolicyRevision(store.db)).toBe(0);
	});

	test("describeEffectivePolicy lists every action", async () => {
		await setRule({
			op: "set",
			scope: { group: "own_devices" },
			action: "task",
			effect: "allow",
			resultCheck: false,
		});
		expect(
			describeEffectivePolicy(store, contacts, LAPTOP).map((e) => [
				e.action,
				e.effect,
				e.source,
			]),
		).toEqual([
			["message", "allow", "default"],
			["task", "allow", "own_devices"],
		]);
		expect(describeEffectivePolicy(store, contacts, CAROL)[1]?.source).toBe(
			"default",
		);
	});

	test("rows with unknown actions or unknown groups are ignored", () => {
		store.db
			.prepare(
				"INSERT INTO policy_rules VALUES ('contact', ?, 'file', 'allow', 0, 1, 'user')",
			)
			.run(BOB);
		store.db
			.prepare(
				"INSERT INTO policy_rules VALUES ('group', 'family', 'task', 'allow', 0, 1, 'user')",
			)
			.run();
		expect(listPolicyRules(store)).toHaveLength(2);
		expect(
			evaluatePolicy(store, contacts, { deviceId: BOB, action: "task" }).source,
		).toBe("default");
	});
});

describe("unreadable rules fail closed", () => {
	function corrupt(sql: string, ...params: string[]): void {
		store.db.exec("PRAGMA ignore_check_constraints = ON");
		try {
			store.db.prepare(sql).run(...params);
		} finally {
			store.db.exec("PRAGMA ignore_check_constraints = OFF");
		}
	}

	test("a corrupt contact deny never falls through to the default allow", () => {
		corrupt(
			"INSERT INTO policy_rules VALUES ('contact', ?, 'message', 'deny', 5, 1, 'user')",
			BOB,
		);
		const d = evaluatePolicy(store, contacts, {
			deviceId: BOB,
			action: "message",
		});
		expect(d.effect).toBe("deny");
		expect(d.source).toBe("invalid_rule");
		expect(d.error?.code).toBe("invalid_rule");
		// Other actions and other contacts are unaffected.
		expect(
			evaluatePolicy(store, contacts, { deviceId: BOB, action: "task" }).source,
		).toBe("default");
		expect(
			evaluatePolicy(store, contacts, { deviceId: CAROL, action: "message" })
				.effect,
		).toBe("allow");
		expect(() => listPolicyRules(store)).toThrow(
			expect.objectContaining({ code: "invalid_rule" }),
		);
		expect(() => getPolicyRule(store, { contact: BOB }, "message")).toThrow(
			expect.objectContaining({ code: "invalid_rule" }),
		);
	});

	test("a corrupt default denies the action for everyone", () => {
		corrupt(
			"UPDATE policy_rules SET created_by = 'model' WHERE scope_kind = 'default' AND action = 'task'",
		);
		for (const deviceId of [BOB, LAPTOP, CAROL]) {
			const d = evaluatePolicy(store, contacts, { deviceId, action: "task" });
			expect([d.effect, d.source]).toEqual(["deny", "invalid_rule"]);
		}
	});

	test("an unreadable rule can be replaced after confirmation", async () => {
		corrupt(
			"INSERT INTO policy_rules VALUES ('contact', ?, 'message', 'deny', 5, 1, 'user')",
			BOB,
		);
		const p = prompter(() => ({ kind: "policy_change", choice: "confirm" }));
		const out = await proposePolicyChange(store, contacts, p, {
			op: "remove",
			scope: { contact: BOB },
			action: "message",
		});
		expect(out.status).toBe("applied");
		expect(out.description).toContain(
			"Currently: an unreadable rule (treated as always decline)",
		);
		expect(
			evaluatePolicy(store, contacts, { deviceId: BOB, action: "message" })
				.effect,
		).toBe("allow");
	});
});

describe("proposePolicyChange", () => {
	const change: PolicyChange = {
		op: "set",
		scope: { contact: BOB },
		action: "task",
		effect: "allow",
		resultCheck: false,
	};

	test("applies only after confirm", async () => {
		const p = prompter(() => ({ kind: "policy_change", choice: "confirm" }));
		const out = await proposePolicyChange(store, contacts, p, change, {
			now: () => 42,
		});
		expect(out.status).toBe("applied");
		expect(p.asked).toHaveLength(1);
		const prompt = asked(p, "policy_change");
		expect(prompt.options).toEqual(["confirm", "reject"]);
		expect(prompt.action).toBe("task");
		expect(prompt.subject).toEqual({
			scope: "contact",
			contact: {
				display: `"bob" (device ${BOB})`,
				localName: "bob",
				hasLocalName: true,
				deviceId: BOB,
				ownDevice: false,
			},
		});
		expect(prompt.description).toBe(
			`Change the policy for tasks from contact "bob" (device ${BOB}). Currently: no rule of its own. New: allow automatically, results are sent without my check.`,
		);
		expect(getPolicyRule(store, { contact: BOB }, "task")).toEqual({
			scope: { contact: BOB },
			action: "task",
			effect: "allow",
			resultCheck: false,
			createdAt: 42,
			createdBy: "user",
		});
		expect(readPolicyRevision(store.db)).toBe(1);
		expect(
			evaluatePolicy(store, contacts, { deviceId: BOB, action: "task" }).effect,
		).toBe("allow");
	});

	test("says who proposed it and warns about loosening changes only", async () => {
		const reject = prompter(() => ({
			kind: "policy_change",
			choice: "reject",
		}));
		await proposePolicyChange(store, contacts, reject, change);
		let prompt = asked(reject, "policy_change");
		expect(prompt.proposedBy).toBe("agent");
		expect(prompt.warnings).toEqual([
			`WARNING: tasks from "bob" (device ${BOB}) will run WITHOUT ASKING YOU and their results are sent WITHOUT YOUR CHECK: the other side's instructions then drive the agent with your permissions.`,
		]);
		await proposePolicyChange(
			store,
			contacts,
			reject,
			{ ...change, resultCheck: true },
			{},
			{ proposedBy: "user" },
		);
		prompt = asked(reject, "policy_change");
		expect(prompt.proposedBy).toBe("user");
		expect(prompt.warnings).toEqual([
			`WARNING: tasks from "bob" (device ${BOB}) will run WITHOUT ASKING YOU.`,
		]);
		await proposePolicyChange(store, contacts, reject, {
			op: "set",
			scope: { default: true },
			action: "task",
			effect: "ask",
			resultCheck: false,
		});
		expect(asked(reject, "policy_change").warnings).toEqual([
			"WARNING: results of tasks from every contact without a rule of its own will be sent WITHOUT YOUR CHECK.",
			"This is the default: it applies to every contact, including future ones.",
		]);
		await proposePolicyChange(store, contacts, reject, {
			op: "set",
			scope: { contact: BOB },
			action: "task",
			effect: "deny",
		});
		expect(asked(reject, "policy_change").warnings).toEqual([]);
		// Removing a tight rule falls back to the default: loosening too.
		await setRule({
			op: "set",
			scope: { default: true },
			action: "message",
			effect: "allow",
		});
		await setRule({
			op: "set",
			scope: { contact: BOB },
			action: "message",
			effect: "deny",
		});
		await proposePolicyChange(store, contacts, reject, {
			op: "remove",
			scope: { contact: BOB },
			action: "message",
		});
		expect(asked(reject, "policy_change").warnings).toEqual([
			`WARNING: messages from "bob" (device ${BOB}) will reach the agent WITHOUT ASKING YOU.`,
		]);
	});

	test("refuses after three proposals per scope the user did not confirm", async () => {
		let t = 1_000_000;
		const clock = { now: () => t };
		const limiter = createPolicyProposalLimiter();
		const p = prompter((r) =>
			r.kind === "policy_change" && p.asked.length === 2
				? { kind: "policy_change", dismissed: true }
				: { kind: "policy_change", choice: "reject" },
		);
		const opts = { limiter };
		for (let i = 0; i < 3; i++) {
			const out = await proposePolicyChange(
				store,
				contacts,
				p,
				change,
				clock,
				opts,
			);
			expect(["rejected", "dismissed"]).toContain(out.status);
		}
		const limited = await proposePolicyChange(
			store,
			contacts,
			p,
			change,
			clock,
			opts,
		);
		expect(limited.status).toBe("limited");
		expect(p.asked).toHaveLength(3);
		// Another scope is not affected.
		const other = await proposePolicyChange(
			store,
			contacts,
			p,
			{ ...change, scope: { default: true } },
			clock,
			opts,
		);
		expect(other.status).toBe("rejected");
		// After the hour the oldest refusal no longer counts.
		t += 60 * 60_000;
		const again = await proposePolicyChange(
			store,
			contacts,
			p,
			change,
			clock,
			opts,
		);
		expect(again.status).toBe("rejected");
	});

	test("a quote-breaking local name cannot fake another entry", async () => {
		const dir = staticContactDirectory({
			[MAL]: {
				localName: `alice (my laptop)" (device ${BOB}) and "x`,
				ownDevice: false,
			},
		});
		const p = prompter(() => ({ kind: "policy_change", choice: "reject" }));
		await proposePolicyChange(store, dir, p, {
			...change,
			scope: { contact: MAL },
		});
		const prompt = asked(p, "policy_change") as PolicyChangePrompt;
		expect(prompt.description).toStartWith(
			`Change the policy for tasks from contact "alice \\(my laptop\\)\\" \\(device ${BOB}\\) and \\"x" (device ${MAL}).`,
		);
		// The only unescaped quotes are the two around the name.
		const subject = prompt.description.split(". Currently")[0] ?? "";
		expect(subject.replace(/\\"/g, "").split('"')).toHaveLength(3);
		if (prompt.subject.scope !== "contact") throw new Error("unreachable");
		expect(prompt.subject.contact.deviceId).toBe(MAL);
	});

	test("names are taken from the directory, invisible names fall back to the id", async () => {
		const dir = staticContactDirectory({
			[BOB]: { localName: "\u3164\u115F\u2800 \uFFA0\u200B", ownDevice: false },
		});
		const p = prompter(() => ({ kind: "policy_change", choice: "reject" }));
		await proposePolicyChange(store, dir, p, change);
		const prompt = asked(p, "policy_change");
		if (prompt.subject.scope !== "contact") throw new Error("unreachable");
		expect(prompt.subject.contact).toMatchObject({
			display: `device ${BOB} (no local name)`,
			localName: BOB,
			hasLocalName: false,
		});
		await proposePolicyChange(store, emptyContactDirectory, p, change);
		expect(asked(p, "policy_change").description).toContain(
			`from contact device ${BOB} (no local name).`,
		);
	});

	test("reject and dismiss leave the policy unchanged", async () => {
		const reject = prompter(() => ({
			kind: "policy_change",
			choice: "reject",
		}));
		expect(
			(await proposePolicyChange(store, contacts, reject, change)).status,
		).toBe("rejected");
		const dismiss = prompter(() => ({
			kind: "policy_change",
			dismissed: true,
		}));
		expect(
			(await proposePolicyChange(store, contacts, dismiss, change)).status,
		).toBe("dismissed");
		expect(getPolicyRule(store, { contact: BOB }, "task")).toBeUndefined();
	});

	test("refused when the user cannot be prompted", async () => {
		const p = prompter(
			() => ({ kind: "policy_change", choice: "confirm" }),
			false,
		);
		expect((await proposePolicyChange(store, contacts, p, change)).status).toBe(
			"cannot_prompt",
		);
		expect(p.asked).toHaveLength(0);
		expect(getPolicyRule(store, { contact: BOB }, "task")).toBeUndefined();
	});

	test("invalid prompt responses fail closed", async () => {
		for (const bad of [
			undefined,
			{ kind: "task_approval", choice: "confirm" },
			{ kind: "policy_change", choice: "CONFIRM" },
			{ kind: "policy_change", choice: true },
			Object.create({ kind: "policy_change", choice: "confirm" }),
		]) {
			const p = prompter(() => bad);
			const err = await proposePolicyChange(store, contacts, p, change).catch(
				(e) => e,
			);
			expect(err).toBeInstanceOf(PolicyError);
			expect(err.code).toBe("invalid_prompt_response");
		}
		expect(getPolicyRule(store, { contact: BOB }, "task")).toBeUndefined();
	});

	test("invalid changes are refused before prompting", async () => {
		const p = prompter(() => ({ kind: "policy_change", choice: "confirm" }));
		const bad = [
			{ ...change, scope: { contact: "x" } },
			{ ...change, scope: { group: "everyone" } },
			{ ...change, scope: { default: true, contact: BOB } },
			{ ...change, action: "file" },
			{ ...change, effect: "maybe" },
			{ ...change, resultCheck: "no" },
			{ ...change, op: "drop" },
			{ op: "remove", scope: { default: true }, action: "task" },
		];
		for (const c of bad) {
			const err = await proposePolicyChange(
				store,
				contacts,
				p,
				c as unknown as PolicyChange,
			).catch((e) => e);
			expect(err).toBeInstanceOf(PolicyError);
			expect(err.code).toBe("invalid_input");
		}
		expect(p.asked).toHaveLength(0);
	});

	test("no-op changes do not prompt", async () => {
		const p = prompter(() => ({ kind: "policy_change", choice: "confirm" }));
		const out = await proposePolicyChange(store, contacts, p, {
			op: "set",
			scope: { default: true },
			action: "task",
			effect: "ask",
		});
		expect(out.status).toBe("unchanged");
		const rm = await proposePolicyChange(store, contacts, p, {
			op: "remove",
			scope: { contact: BOB },
			action: "task",
		});
		expect(rm.status).toBe("unchanged");
		expect(p.asked).toHaveLength(0);
	});

	test("deny stores no result check and a repeated deny is a no-op", async () => {
		const deny: PolicyChange = {
			op: "set",
			scope: { contact: BOB },
			action: "task",
			effect: "deny",
			resultCheck: true,
		};
		await setRule(deny);
		expect(getPolicyRule(store, { contact: BOB }, "task")?.resultCheck).toBe(
			false,
		);
		const p = prompter(() => ({ kind: "policy_change", choice: "confirm" }));
		for (const resultCheck of [true, false, undefined]) {
			const out = await proposePolicyChange(store, contacts, p, {
				op: "set",
				scope: { contact: BOB },
				action: "task",
				effect: "deny",
				...(resultCheck === undefined ? {} : { resultCheck }),
			});
			expect(out.status).toBe("unchanged");
		}
		expect(p.asked).toHaveLength(0);
	});

	test("a change made while the prompt is open makes the outcome stale", async () => {
		const p: UserPrompter = {
			canPrompt: () => true,
			ask: async <R extends UserPromptRequest>() => {
				// Another session confirms a different change meanwhile.
				await setRule({
					op: "set",
					scope: { contact: BOB },
					action: "task",
					effect: "deny",
				});
				return {
					kind: "policy_change",
					choice: "confirm",
				} as UserPromptResponse<R["kind"]>;
			},
		};
		const out = await proposePolicyChange(store, contacts, p, change);
		expect(out.status).toBe("stale");
		expect(out.description).toContain("Currently: no rule of its own");
		expect(getPolicyRule(store, { contact: BOB }, "task")?.effect).toBe("deny");
	});

	test("an unrelated change while the prompt is open is stale too", async () => {
		const p: UserPrompter = {
			canPrompt: () => true,
			ask: async <R extends UserPromptRequest>() => {
				await setRule({
					op: "set",
					scope: { default: true },
					action: "message",
					effect: "deny",
				});
				return {
					kind: "policy_change",
					choice: "confirm",
				} as UserPromptResponse<R["kind"]>;
			},
		};
		await setRule({
			op: "set",
			scope: { contact: BOB },
			action: "message",
			effect: "deny",
		});
		const again = await proposePolicyChange(store, contacts, p, {
			op: "remove",
			scope: { contact: BOB },
			action: "message",
		});
		expect(again.status).toBe("stale");
		expect(getPolicyRule(store, { contact: BOB }, "message")?.effect).toBe(
			"deny",
		);
	});

	test("remove states the resulting effective policy", async () => {
		await setRule({
			op: "set",
			scope: { contact: BOB },
			action: "message",
			effect: "deny",
		});
		const out = await proposePolicyChange(store, contacts, confirm, {
			op: "remove",
			scope: { contact: BOB },
			action: "message",
		});
		expect(out.status).toBe("applied");
		expect(out.description).toBe(
			`Remove the policy rule for messages from contact "bob" (device ${BOB}). Currently: always decline. Afterwards: allow automatically (default rule).`,
		);
		expect(getPolicyRule(store, { contact: BOB }, "message")).toBeUndefined();
	});

	test("remove for an own device names the own-devices rule", async () => {
		await setRule({
			op: "set",
			scope: { group: "own_devices" },
			action: "task",
			effect: "allow",
			resultCheck: false,
		});
		await setRule({
			op: "set",
			scope: { contact: LAPTOP },
			action: "task",
			effect: "deny",
		});
		const p = prompter(() => ({ kind: "policy_change", choice: "reject" }));
		const out = await proposePolicyChange(store, contacts, p, {
			op: "remove",
			scope: { contact: LAPTOP },
			action: "task",
		});
		expect(out.description).toBe(
			`Remove the policy rule for tasks from contact "my laptop" (device ${LAPTOP}, own device). Currently: always decline. Afterwards: allow automatically, results are sent without my check (own-devices rule).`,
		);
		// The same in a few words for the dialog's first lines.
		const prompt = asked(p, "policy_change");
		expect(prompt.newText).toBe(
			"Afterwards: allow, results NOT checked (own-devices rule).",
		);
		expect(prompt.currentText).toBe("always decline");
	});

	test("remove of the group rule states the default that then applies", async () => {
		await setRule({
			op: "set",
			scope: { group: "own_devices" },
			action: "task",
			effect: "allow",
		});
		const out = await proposePolicyChange(store, contacts, confirm, {
			op: "remove",
			scope: { group: "own_devices" },
			action: "task",
		});
		expect(out.description).toBe(
			"Remove the policy rule for tasks from your own devices (unless a contact rule applies). Currently: allow automatically, I check results before they are sent. Afterwards your own devices follow the default rule: ask me each time, I check results before they are sent (unless a contact rule applies).",
		);
		const prompt = asked(confirm, "policy_change");
		expect(prompt.newText).toBe(
			"Afterwards: ask me, results checked (default rule).",
		);
		expect(prompt.currentText).toBe("allow, results checked");
	});

	test("resultCheck defaults to true for tasks and false for messages", async () => {
		await setRule({
			op: "set",
			scope: { contact: BOB },
			action: "task",
			effect: "allow",
		});
		await setRule({
			op: "set",
			scope: { contact: BOB },
			action: "message",
			effect: "ask",
			resultCheck: true,
		});
		expect(getPolicyRule(store, { contact: BOB }, "task")?.resultCheck).toBe(
			true,
		);
		expect(getPolicyRule(store, { contact: BOB }, "message")?.resultCheck).toBe(
			false,
		);
	});
});

describe("task approval", () => {
	const input: TaskApprovalInput = {
		deviceId: BOB,
		title: "Run\nthe tests",
		instructions: `please\trun\u0007 ${"x".repeat(3000)}`,
	};
	const answer = (choice: string, resultCheck?: boolean) =>
		prompter(() => ({
			kind: "task_approval",
			choice,
			...(resultCheck === undefined ? {} : { resultCheck }),
		}));

	test("builds the prompt and returns the answer", async () => {
		const p = answer("allow_once", true);
		const out = await requestTaskApproval(store, contacts, p, input);
		const prompt = asked(p, "task_approval") as TaskApprovalPrompt;
		expect(prompt.sender).toEqual({
			display: `"bob" (device ${BOB})`,
			localName: "bob",
			hasLocalName: true,
			deviceId: BOB,
			ownDevice: false,
		});
		expect(prompt.title).toBe("Run the tests");
		expect(prompt.instructionsExcerpt.startsWith("please\trun x")).toBe(true);
		expect(prompt.instructionsLength).toBe(3012);
		expect(prompt.instructionsNotShown).toBe(3011 - 2000);
		expect(prompt.instructionsHidden).toBe(1);
		expect(prompt.notice).toBe(
			`Task from "bob" (device ${BOB}). The instructions have 3012 characters. 1011 characters after the excerpt are not shown; the agent reads all of them. 1 invisible or control characters are not shown.`,
		);
		expect(prompt.options).toEqual(["allow_once", "always_allow", "decline"]);
		expect(prompt.resultCheckDefault).toBe(true);
		expect(out.status).toBe("answered");
		if (out.status !== "answered") throw new Error("unreachable");
		expect(out.response.choice).toBe("allow_once");
		expect(Object.isFrozen(out.response)).toBe(true);
		// allow_once cannot be turned into a rule.
		expect(() =>
			applyAlwaysAllowFromApproval(store, out.response, BOB),
		).toThrow(expect.objectContaining({ code: "approval_mismatch" }));
	});

	test("the full request is in an owner-only review file while the prompt is open", async () => {
		let seen: { mode: number; content: string; path: string } | undefined;
		const p = prompter((request) => {
			const prompt = request as TaskApprovalPrompt;
			if (prompt.requestFile === null) throw new Error("no request file");
			seen = {
				path: prompt.requestFile,
				mode: statSync(prompt.requestFile).mode & 0o777,
				content: readFileSync(prompt.requestFile, "utf8"),
			};
			return { kind: "task_approval", choice: "decline" };
		});
		await requestTaskApproval(store, contacts, p, input);
		if (!seen) throw new Error("not asked");
		expect(seen.path.startsWith(join(store.dataDir, "result-review"))).toBe(
			true,
		);
		if (process.platform !== "win32") expect(seen.mode).toBe(0o600);
		// Everything, with control characters made visible.
		expect(seen.content).toContain("title: Run\nthe tests");
		expect(seen.content).toContain(`please\trun\\u{7} ${"x".repeat(3000)}`);
		expect(seen.content).not.toContain("\u0007");
		expect(existsSync(seen.path)).toBe(false);
	});

	test("without a data dir the prompt has no request file", async () => {
		const p = answer("decline");
		await requestTaskApproval({ db: store.db }, contacts, p, input);
		expect(asked(p, "task_approval").requestFile).toBeNull();
	});

	test("the own-device label shown comes from the directory", async () => {
		const p = answer("decline");
		await requestTaskApproval(store, contacts, p, {
			...input,
			deviceId: LAPTOP,
		});
		expect(asked(p, "task_approval").sender.display).toBe(
			`"my laptop" (device ${LAPTOP}, own device)`,
		);
		await requestTaskApproval(store, emptyContactDirectory, p, {
			...input,
			deviceId: LAPTOP,
		});
		expect(asked(p, "task_approval").sender).toMatchObject({
			display: `device ${LAPTOP} (no local name)`,
			ownDevice: false,
		});
	});

	test("cannot prompt, dismissed, decline without toggle", async () => {
		const none = prompter(() => undefined, false);
		expect(
			(await requestTaskApproval(store, contacts, none, input)).status,
		).toBe("cannot_prompt");
		const dismiss = prompter(() => ({
			kind: "task_approval",
			dismissed: true,
		}));
		expect(
			(await requestTaskApproval(store, contacts, dismiss, input)).status,
		).toBe("dismissed");
		const decline = await requestTaskApproval(
			store,
			contacts,
			answer("decline"),
			input,
		);
		if (decline.status !== "answered") throw new Error("unreachable");
		expect([decline.response.choice, decline.response.resultCheck]).toEqual([
			"decline",
			false,
		]);
		for (const choice of ["allow_once", "always_allow"]) {
			const err = await requestTaskApproval(
				store,
				contacts,
				answer(choice),
				input,
			).catch((e) => e);
			expect(err.code).toBe("invalid_prompt_response");
		}
	});

	test("an inherited resultCheck is not accepted", async () => {
		const proto = { resultCheck: false };
		const p = prompter(() =>
			Object.assign(Object.create(proto), {
				kind: "task_approval",
				choice: "always_allow",
			}),
		);
		const err = await requestTaskApproval(store, contacts, p, input).catch(
			(e) => e,
		);
		expect(err.code).toBe("invalid_prompt_response");
	});

	test("always_allow stores a contact rule once", async () => {
		const out = await requestTaskApproval(
			store,
			contacts,
			answer("always_allow", false),
			input,
			{ now: () => 5 },
		);
		if (out.status !== "answered") throw new Error("unreachable");
		expect(() =>
			applyAlwaysAllowFromApproval(store, out.response, CAROL),
		).toThrow(expect.objectContaining({ code: "approval_mismatch" }));
		const saved = applyAlwaysAllowFromApproval(store, out.response, BOB, {
			now: () => 7,
		});
		expect(saved).toEqual({
			scope: { contact: BOB },
			action: "task",
			effect: "allow",
			resultCheck: false,
			createdAt: 7,
			createdBy: "user",
		});
		const d = evaluatePolicy(store, contacts, {
			deviceId: BOB,
			action: "task",
		});
		expect([d.effect, d.resultCheck, d.source]).toEqual([
			"allow",
			false,
			"contact",
		]);
		// Single use.
		expect(() =>
			applyAlwaysAllowFromApproval(store, out.response, BOB),
		).toThrow(expect.objectContaining({ code: "approval_not_valid" }));
	});

	test("an approval expires", async () => {
		const out = await requestTaskApproval(
			store,
			contacts,
			answer("always_allow", false),
			input,
			{ now: () => 1000 },
		);
		if (out.status !== "answered") throw new Error("unreachable");
		expect(() =>
			applyAlwaysAllowFromApproval(store, out.response, BOB, {
				now: () => 1001 + APPROVAL_TTL_MS,
			}),
		).toThrow(expect.objectContaining({ code: "approval_stale" }));
		expect(getPolicyRule(store, { contact: BOB }, "task")).toBeUndefined();
	});

	test("an approval is void after the user tightened the policy", async () => {
		const out = await requestTaskApproval(
			store,
			contacts,
			answer("always_allow", false),
			input,
		);
		if (out.status !== "answered") throw new Error("unreachable");
		await setRule({
			op: "set",
			scope: { contact: BOB },
			action: "task",
			effect: "deny",
		});
		expect(() =>
			applyAlwaysAllowFromApproval(store, out.response, BOB),
		).toThrow(expect.objectContaining({ code: "approval_stale" }));
		expect(getPolicyRule(store, { contact: BOB }, "task")?.effect).toBe("deny");
	});

	test("a forged approval response is refused", () => {
		const forged: TaskApprovalResponse = {
			kind: "task_approval",
			choice: "always_allow",
			resultCheck: false,
			contactDeviceId: BOB,
			action: "task",
			issuedAt: Date.now(),
			rulesRevision: 0,
		};
		for (const value of [forged, Object.freeze({ ...forged }), null, {}]) {
			expect(() =>
				applyAlwaysAllowFromApproval(store, value as TaskApprovalResponse, BOB),
			).toThrow(expect.objectContaining({ code: "approval_not_valid" }));
		}
		expect(getPolicyRule(store, { contact: BOB }, "task")).toBeUndefined();
	});

	test("a copy of a real response is refused", async () => {
		const out = await requestTaskApproval(
			store,
			contacts,
			answer("always_allow", true),
			input,
		);
		if (out.status !== "answered") throw new Error("unreachable");
		expect(() =>
			applyAlwaysAllowFromApproval(store, { ...out.response }, BOB),
		).toThrow(expect.objectContaining({ code: "approval_not_valid" }));
	});
});

describe("result check", () => {
	const sendEcho = () =>
		prompter((r) => ({
			kind: "result_check",
			choice: "send",
			resultSha256: (r as ResultCheckPrompt).resultSha256,
		}));

	test("shows recipient, size, head and tail, and binds send to the content", async () => {
		const result = `${"a".repeat(1990)}\n${"b".repeat(3000)}\n${"z".repeat(400)}`;
		let fileSeen: { mode: number; content: string } | undefined;
		const p = prompter((r) => {
			const prompt = r as ResultCheckPrompt;
			fileSeen = {
				mode: statSync(prompt.resultFile).mode & 0o777,
				content: readFileSync(prompt.resultFile, "utf8"),
			};
			return {
				kind: "result_check",
				choice: "send",
				resultSha256: prompt.resultSha256,
			};
		});
		const out = await requestResultCheck(store, contacts, p, {
			recipient: BOB,
			taskTitle: "t",
			result,
		});
		const prompt = asked(p, "result_check");
		expect(prompt.recipient.display).toBe(`"bob" (device ${BOB})`);
		expect(prompt.resultCharacters).toBe(5392);
		expect(prompt.resultBytes).toBe(5392);
		expect(prompt.resultHead).toBe(`${"a".repeat(1990)}\n${"b".repeat(9)}`);
		expect(prompt.resultTail).toBe(`${"b".repeat(99)}\n${"z".repeat(400)}`);
		expect(prompt.resultNotShown).toBe(5392 - 2000 - 500);
		expect(prompt.resultSha256).toBe(sha256Hex(result));
		expect(prompt.summary).toBe(
			`Send this task result to "bob" (device ${BOB})? The full result has 5392 characters (5392 bytes). Shown: the beginning and the end; 2892 characters in between are not shown but will be sent. Full result to inspect: ${prompt.resultFile} (SHA-256 ${prompt.resultSha256}).`,
		);
		if (process.platform !== "win32") expect(fileSeen?.mode).toBe(0o600);
		expect(fileSeen?.content).toBe(result);
		expect(
			prompt.resultFile.startsWith(join(store.dataDir, "result-review")),
		).toBe(true);
		expect(existsSync(prompt.resultFile)).toBe(false);

		if (out.status !== "answered" || out.choice !== "send") {
			throw new Error("unreachable");
		}
		expect(() =>
			assertResultSendApproved(out.approval, BOB, result),
		).not.toThrow();
		expect(() =>
			assertResultSendApproved(out.approval, BOB, `${result}x`),
		).toThrow(expect.objectContaining({ code: "approval_mismatch" }));
		expect(() => assertResultSendApproved(out.approval, CAROL, result)).toThrow(
			expect.objectContaining({ code: "approval_mismatch" }),
		);
		expect(() =>
			assertResultSendApproved(
				{ ...out.approval } as ResultSendApproval,
				BOB,
				result,
			),
		).toThrow(expect.objectContaining({ code: "approval_not_valid" }));
	});

	test("a short result is shown whole; hidden characters are counted", async () => {
		const p = sendEcho();
		await requestResultCheck(store, emptyContactDirectory, p, {
			recipient: CAROL,
			taskTitle: "t",
			result: "done\u200B\u{E0041}",
		});
		const prompt = asked(p, "result_check");
		expect(prompt.resultHead).toBe("done");
		expect(prompt.resultTail).toBe("");
		expect(prompt.resultNotShown).toBe(0);
		expect(prompt.resultHidden).toBe(2);
		expect(prompt.summary).toContain(
			`to device ${CAROL} (no local name)? The full result has 6 characters (11 bytes). Shown: all of it. 2 invisible or control characters are not shown but will be sent.`,
		);
	});

	test("send without the shown hash is refused; cancel and dismiss", async () => {
		for (const bad of [
			{ kind: "result_check", choice: "send" },
			{
				kind: "result_check",
				choice: "send",
				resultSha256: sha256Hex("other"),
			},
			{ kind: "result_check", choice: "edit" },
		]) {
			const err = await requestResultCheck(
				store,
				contacts,
				prompter(() => bad),
				{ recipient: BOB, taskTitle: "t", result: "r" },
			).catch((e) => e);
			expect(err.code).toBe("invalid_prompt_response");
		}
		const cancel = prompter(() => ({ kind: "result_check", choice: "cancel" }));
		expect(
			await requestResultCheck(store, contacts, cancel, {
				recipient: BOB,
				taskTitle: "t",
				result: "r",
			}),
		).toEqual({ status: "answered", choice: "cancel" });
		expect(asked(cancel, "result_check").options).toEqual(["send", "cancel"]);
		const none = prompter(() => undefined, false);
		expect(
			(
				await requestResultCheck(store, contacts, none, {
					recipient: BOB,
					taskTitle: "t",
					result: "r",
				})
			).status,
		).toBe("cannot_prompt");
	});

	test.skipIf(process.platform === "win32")(
		"refuses a review dir that is not owner-only",
		async () => {
			const { mkdirSync } = await import("node:fs");
			mkdirSync(join(store.dataDir, "result-review"), { mode: 0o755 });
			const { chmodSync } = await import("node:fs");
			chmodSync(join(store.dataDir, "result-review"), 0o755);
			const err = await requestResultCheck(store, contacts, sendEcho(), {
				recipient: BOB,
				taskTitle: "t",
				result: "r",
			}).catch((e) => e);
			expect(err.code).toBe("review_file_failed");
		},
	);

	test("a review file name that exists is retried, never overwritten; 8 retries at most", () => {
		const dir = join(store.dataDir, "result-review");
		const first = writeReviewFile(dir, "one", { randomName: () => "0000aaaa" });
		expect(first).toBe(join(dir, "0000aaaa.txt"));
		const names = ["0000aaaa", "0000aaaa", "0000bbbb"];
		const second = writeReviewFile(dir, "two", {
			randomName: () => names.shift() ?? "",
		});
		expect(second).toBe(join(dir, "0000bbbb.txt"));
		expect(readFileSync(first, "utf8")).toBe("one");
		writeFileSync(join(dir, "0000cccc.txt"), "taken");
		let tries = 0;
		let err: unknown;
		try {
			writeReviewFile(dir, "three", {
				randomName: () => {
					tries++;
					return "0000cccc";
				},
			});
		} catch (e) {
			err = e;
		}
		expect((err as PolicyError).code).toBe("review_file_failed");
		expect(tries).toBe(9);
		expect(readFileSync(join(dir, "0000cccc.txt"), "utf8")).toBe("taken");
		expect(readdirSync(dir).sort()).toEqual([
			"0000aaaa.txt",
			"0000bbbb.txt",
			"0000cccc.txt",
		]);
	});

	test("error code and file announcement are shown and bound to the hash", async () => {
		let content = "";
		const p = prompter((r) => {
			const prompt = r as ResultCheckPrompt;
			content = readFileSync(prompt.resultFile, "utf8");
			return {
				kind: "result_check",
				choice: "send",
				resultSha256: prompt.resultSha256,
			};
		});
		const input = {
			status: "failed" as const,
			output: "",
			errorCode: "build_failed",
		};
		const out = await requestResultCheck(store, contacts, p, {
			recipient: BOB,
			taskTitle: "t",
			result: input.output,
			status: input.status,
			errorCode: input.errorCode,
		});
		const prompt = asked(p, "result_check");
		expect(prompt).toMatchObject({
			resultStatus: "failed",
			errorCode: "build_failed",
			filePending: null,
		});
		expect(prompt.summary).toContain("The error code shown is sent with it.");
		expect(content).toBe(resultCheckContent(input));
		expect(prompt.resultSha256).toBe(sha256Hex(content));
		if (out.status !== "answered" || out.choice !== "send") {
			throw new Error("unreachable");
		}
		expect(() =>
			assertResultSendApproved(out.approval, BOB, input),
		).not.toThrow();
		for (const other of [
			{ ...input, errorCode: "other_code" },
			{ ...input, errorCode: undefined },
			{ ...input, status: "completed" as const },
		]) {
			expect(() => assertResultSendApproved(out.approval, BOB, other)).toThrow(
				expect.objectContaining({ code: "approval_mismatch" }),
			);
		}

		const p2 = sendEcho();
		const withFile = {
			output: "see file",
			filePending: { name: "big‮log.txt", size: 12 },
		};
		const out2 = await requestResultCheck(store, contacts, p2, {
			recipient: BOB,
			taskTitle: "t",
			result: withFile.output,
			filePending: withFile.filePending,
		});
		const prompt2 = asked(p2, "result_check");
		expect(prompt2.filePending).toEqual({ name: "biglog.txt", size: 12 });
		expect(prompt2.resultStatus).toBe("completed");
		if (out2.status !== "answered" || out2.choice !== "send") {
			throw new Error("unreachable");
		}
		expect(() =>
			assertResultSendApproved(out2.approval, BOB, withFile),
		).not.toThrow();
		expect(() =>
			assertResultSendApproved(out2.approval, BOB, {
				...withFile,
				filePending: { name: "big‮log.txt", size: 13 },
			}),
		).toThrow(expect.objectContaining({ code: "approval_mismatch" }));
		expect(() =>
			assertResultSendApproved(out2.approval, BOB, withFile.output),
		).toThrow(expect.objectContaining({ code: "approval_mismatch" }));
	});
});

describe("question check", () => {
	test("shows the question, binds send to it, and refuses a wrong hash", async () => {
		const question = "which branch?";
		const p = prompter((r) => ({
			kind: "question_check",
			choice: "send",
			questionSha256: (r as QuestionCheckPrompt).questionSha256,
		}));
		const out = await requestQuestionCheck(store, contacts, p, {
			recipient: BOB,
			taskTitle: "t",
			question,
		});
		const prompt = asked(p, "question_check");
		expect(prompt).toMatchObject({
			questionHead: question,
			questionTail: "",
			questionCharacters: 13,
			questionSha256: sha256Hex(question),
		});
		expect(prompt.summary).toStartWith(
			`Send this question about the task to "bob" (device ${BOB})?`,
		);
		expect(existsSync(prompt.questionFile)).toBe(false);
		if (out.status !== "answered" || out.choice !== "send") {
			throw new Error("unreachable");
		}
		expect(() =>
			assertQuestionSendApproved(out.approval, BOB, question),
		).not.toThrow();
		expect(() =>
			assertQuestionSendApproved(out.approval, BOB, `${question}!`),
		).toThrow(expect.objectContaining({ code: "approval_mismatch" }));
		expect(() =>
			assertQuestionSendApproved(
				{ ...out.approval } as QuestionSendApproval,
				BOB,
				question,
			),
		).toThrow(expect.objectContaining({ code: "approval_not_valid" }));

		const wrong = prompter(() => ({
			kind: "question_check",
			choice: "send",
			questionSha256: "00".repeat(32),
		}));
		await expect(
			requestQuestionCheck(store, contacts, wrong, {
				recipient: BOB,
				taskTitle: "t",
				question,
			}),
		).rejects.toMatchObject({ code: "invalid_prompt_response" });
		const cancel = prompter(() => ({
			kind: "question_check",
			choice: "cancel",
		}));
		expect(
			await requestQuestionCheck(store, contacts, cancel, {
				recipient: BOB,
				taskTitle: "t",
				question,
			}),
		).toEqual({ status: "answered", choice: "cancel" });
		expect(
			(
				await requestQuestionCheck(
					store,
					contacts,
					prompter(cancelAnswer, false),
					{
						recipient: BOB,
						taskTitle: "t",
						question,
					},
				)
			).status,
		).toBe("cannot_prompt");
	});
});

const cancelAnswer = () => ({ kind: "question_check", choice: "cancel" });

describe("content check", () => {
	test("says why, binds send to recipient, kind and content", async () => {
		const content = "raw logs: SECRET=1";
		const p = prompter((r) => ({
			kind: "content_check",
			choice: "send",
			contentSha256: (r as ContentCheckPrompt).contentSha256,
		}));
		const input = {
			recipient: BOB,
			what: "message" as const,
			taskTitle: "Fix CI",
			checkedTasks: 1,
			content,
		};
		const out = await requestContentCheck(store, contacts, p, input);
		const prompt = asked(p, "content_check");
		expect(prompt).toMatchObject({
			what: "message",
			taskTitle: "Fix CI",
			contentHead: content,
			contentSha256: sha256Hex(content),
		});
		expect(prompt.summary).toStartWith(
			"A task from this contact is open on this device with the result check on",
		);
		expect(prompt.summary).toContain(
			`Send this message to "bob" (device ${BOB})?`,
		);
		expect(existsSync(prompt.contentFile)).toBe(false);
		if (out.status !== "answered" || out.choice !== "send") {
			throw new Error("unreachable");
		}
		expect(() =>
			assertContentSendApproved(out.approval, BOB, "message", content),
		).not.toThrow();
		for (const [to, what, text] of [
			[CAROL, "message", content],
			[BOB, "answer", content],
			[BOB, "message", `${content}!`],
		] as const) {
			expect(() =>
				assertContentSendApproved(out.approval, to, what, text),
			).toThrow(expect.objectContaining({ code: "approval_mismatch" }));
		}
		expect(() =>
			assertContentSendApproved(
				{ ...out.approval } as ContentSendApproval,
				BOB,
				"message",
				content,
			),
		).toThrow(expect.objectContaining({ code: "approval_not_valid" }));
		const wrong = prompter(() => ({
			kind: "content_check",
			choice: "send",
			contentSha256: "00".repeat(32),
		}));
		await expect(
			requestContentCheck(store, contacts, wrong, input),
		).rejects.toMatchObject({ code: "invalid_prompt_response" });
		expect(
			await requestContentCheck(
				store,
				contacts,
				prompter(() => ({ kind: "content_check", choice: "cancel" })),
				input,
			),
		).toEqual({ status: "answered", choice: "cancel" });
		expect(
			(
				await requestContentCheck(
					store,
					contacts,
					prompter(cancelAnswer, false),
					input,
				)
			).status,
		).toBe("cannot_prompt");
	});
});

describe("persistence and migration", () => {
	test("rules survive a store reopen", async () => {
		await setRule({
			op: "set",
			scope: { contact: BOB },
			action: "message",
			effect: "deny",
		});
		const dir = store.dataDir;
		store.close();
		store = await openStore({ dataDir: dir });
		expect(
			evaluatePolicy(store, contacts, { deviceId: BOB, action: "message" })
				.effect,
		).toBe("deny");
		expect(listPolicyRules(store)).toHaveLength(3);
		expect(readPolicyRevision(store.db)).toBe(1);
	});

	test("migration 2 applies on an existing version 1 store", async () => {
		const dir = join(root, "v1");
		const v1 = await openStore({
			dataDir: dir,
			migrations: MIGRATIONS.slice(0, 1),
		});
		expect(readSchemaVersion(v1.db)).toBe(1);
		v1.db.prepare("INSERT INTO notifications_sent VALUES ('n1', 1)").run();
		v1.close();
		const migrated = await openStore({ dataDir: dir });
		try {
			expect(readSchemaVersion(migrated.db)).toBe(MIGRATIONS.length);
			expect(
				migrated.db.prepare("SELECT id FROM notifications_sent").all(),
			).toEqual([{ id: "n1" }]);
			expect(
				listPolicyRules(migrated).map((r) => [r.action, r.effect]),
			).toEqual([
				["message", "allow"],
				["task", "ask"],
			]);
			expect(readPolicyRevision(migrated.db)).toBe(0);
		} finally {
			migrated.close();
		}
	});

	test("the schema rejects invalid rows", () => {
		const insert = (values: (string | number)[]) =>
			store.db
				.prepare("INSERT INTO policy_rules VALUES (?, ?, ?, ?, ?, ?, ?)")
				.run(...values);
		const bad: (string | number)[][] = [
			["contact", BOB, "task", "maybe", 0, 1, "user"],
			["default", BOB, "task", "allow", 0, 1, "user"],
			["contact", "", "task", "allow", 0, 1, "user"],
			["contact", BOB, "task", "allow", 2, 1, "user"],
			["contact", BOB, "task", "allow", 0, 1, "model"],
			["contact", `${"b".repeat(21)}B`, "task", "allow", 0, 1, "user"],
			["contact", `${"b".repeat(20)}.A`, "task", "allow", 0, 1, "user"],
			["contact", `${BOB}A`, "task", "allow", 0, 1, "user"],
			["group", "Own", "task", "allow", 0, 1, "user"],
			["group", "own devices", "task", "allow", 0, 1, "user"],
			["group", "", "task", "allow", 0, 1, "user"],
			["contact", BOB, "task", "deny", 1, 1, "user"],
			["contact", BOB, "task", "allow", 0, -1, "user"],
			["contact", BOB, "task", "allow", 0, "x", "user"],
		];
		for (const values of bad) {
			expect(() => insert(values)).toThrow();
		}
		insert(["contact", BOB, "task", "allow", 0, 1, "user"]);
		insert(["group", "own_devices", "message", "deny", 0, 1, "user"]);
	});
});
