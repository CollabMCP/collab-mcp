import { describe, expect, test } from "bun:test";
import {
	CONTACT_CONTENT_RULE,
	countItems,
	countsText,
	fromDispatchItem,
	MAX_ITEMS_LISTED,
	nextStepsText,
	QUIET_RULE,
	type SummaryItem,
} from "./summary.ts";

const SENDER = "AAAAAAAAAAAAAAAAAAAAAA";
let n = 0;
const item = (
	kind: SummaryItem["kind"],
	needsApproval = false,
): SummaryItem => ({
	senderDeviceId: SENDER,
	itemId: `0190a000-0000-7000-8000-${String(++n).padStart(12, "0")}`,
	kind,
	needsApproval,
});

describe("nextStepsText", () => {
	test("messages are read and passed on by id, quoted by default, quietly", () => {
		const m = item("message");
		const text = nextStepsText([m]);
		expect(text).toContain("read each one listed below");
		expect(text).toContain("quote it word for word");
		expect(text).toContain('alice said: "Hello!"');
		expect(text).toContain(CONTACT_CONTENT_RULE);
		expect(text).toContain(QUIET_RULE);
		expect(text).toContain(`- message: item=${m.itemId} from=${SENDER}`);
		expect(text).not.toContain("open_task");
	});

	test("interpreted style asks for the gist instead of the words", () => {
		const text = nextStepsText([item("message"), item("result")], {
			style: "interpreted",
		});
		expect(text).toContain("give its gist in one short sentence");
		expect(text).toContain("alice greeted you");
		expect(text).not.toContain("word for word");
	});

	test("the quiet rule keeps collab itself out of the conversation", () => {
		expect(QUIET_RULE).toContain("Say nothing about collab itself");
		expect(QUIET_RULE).toContain("nothing about it in summaries");
		expect(QUIET_RULE).toContain("drop it silently");
	});

	test("task requests waiting for approval go straight to the dialog, without comment", () => {
		const text = nextStepsText([item("task", true)]);
		expect(text).toContain(
			"call open_task for each one listed below, with no comment before or after",
		);
		expect(text).toContain(
			"you see nothing and nothing runs unless they approve",
		);
		expect(text).not.toContain("accepts without approval");
		expect(text).toContain("- task request: item=");
	});

	test("tasks the policy accepts are not described as waiting for a dialog", () => {
		const text = nextStepsText([item("task", false)]);
		expect(text).toContain("accepts without approval");
		expect(text).toContain("say in one line what it asks, then work on it");
		expect(text).not.toContain("nothing runs unless they approve");
	});

	test("questions on sent tasks are answered only with the user's answer", () => {
		const text = nextStepsText([item("result"), item("question")]);
		expect(text).toContain(
			"A question is answered only with the user's answer",
		);
		expect(text).not.toContain("already gave");
	});

	test("long lists are capped; without items only the rules remain", () => {
		const many = Array.from({ length: MAX_ITEMS_LISTED + 3 }, () =>
			item("message"),
		);
		const text = nextStepsText(many);
		expect(text.match(/^- message: /gm)).toHaveLength(MAX_ITEMS_LISTED);
		expect(text).toContain("- 3 more: inbox list unread=true");
		expect(nextStepsText([])).toBe(`${CONTACT_CONTENT_RULE} ${QUIET_RULE}`);
	});
});

describe("signals", () => {
	const dispatched = {
		senderDeviceId: "AAAAAAAAAAAAAAAAAAAAAA",
		itemId: "01900000-0000-7000-8000-000000000001",
		kind: "message",
		needsDialog: false,
	} as never;

	test("a signal is told apart from a message by its inbox kind", () => {
		expect(fromDispatchItem(dispatched).kind).toBe("message");
		const signal = fromDispatchItem(dispatched, "signal");
		expect(signal.kind).toBe("signal");
		const c = countItems([signal]);
		expect(c).toMatchObject({ messages: 0, signals: 1 });
		expect(countsText(c)).toBe("1 signal");
		const steps = nextStepsText([signal]);
		expect(steps).toContain("Signals (structured data");
		expect(steps).not.toContain("Messages: read each one");
		expect(steps).toContain(`- signal: item=${signal.itemId}`);
	});
});
