import { describe, expect, test } from "bun:test";
import { ToolError } from "../errors.ts";
import { checkedContent, dataText, toItemData } from "./data.ts";

describe("structured data from tool input", () => {
	test("the body is any JSON value, encoded once", () => {
		expect(toItemData({ type: "myapp.seen", body: { id: 23 } })).toEqual({
			type: "myapp.seen",
			body: '{"id":23}',
		});
		expect(toItemData({ type: "myapp.seen", body: 1.5 })).toEqual({
			type: "myapp.seen",
			body: "1.5",
		});
		expect(toItemData({ type: "myapp.seen" })).toEqual({
			type: "myapp.seen",
		});
	});

	test.each([
		["no namespace", { type: "seen" }],
		["reserved namespace", { type: "collab.read" }],
		["uppercase", { type: "Myapp.seen" }],
		["function body", { type: "a.b", body: () => 1 }],
		["control character in a string", { type: "a.b", body: "\u001b[2J" }],
		["too large", { type: "a.b", body: "x".repeat(70_000) }],
	])("rejects %s with a tool error", (_name, input) => {
		expect(() => toItemData(input)).toThrow(ToolError);
	});

	test("checked content covers text and data; data text for the agent", () => {
		const data = { type: "a.b", body: '{"k":1}' };
		expect(checkedContent("hi", data)).toBe('hi\n\n[data a.b]\n{"k":1}');
		expect(checkedContent("", data)).toBe('[data a.b]\n{"k":1}');
		// Hints reach the contact too: the checked content includes them.
		expect(checkedContent("hi", undefined, { topic: "secret plan" })).toBe(
			'hi\n\n[hints]\n{"topic":"secret plan"}',
		);
		expect(checkedContent("hi", undefined, {})).toBe("hi");
		expect(checkedContent("hi")).toBe("hi");
		expect(dataText({ type: "a.b" })).toBe("Data (a.b):\n(no body)");
	});
});
