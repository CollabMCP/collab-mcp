import { expect, test } from "bun:test";
import {
	assistantTexts,
	COLLAB_TALK,
	collabCalls,
	hookContexts,
	parseLines,
	resultOf,
	toolCalls,
	toolResults,
} from "./stream.ts";

// Shapes as Claude Code 2.1.x prints them (trimmed).
const RAW = [
	'{"type":"system","subtype":"hook_response","hook_event":"UserPromptSubmit","stdout":"{\\"hookSpecificOutput\\":{\\"hookEventName\\":\\"UserPromptSubmit\\",\\"additionalContext\\":\\"collab: new for this session\\"}}","exit_code":0}',
	'{"type":"system","subtype":"hook_response","hook_event":"Stop","stdout":"","exit_code":0}',
	'{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t1","name":"mcp__plugin_collab_collab__inbox","input":{"action":"read","item":"i1"}}]}}',
	"not json",
	'{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t1","content":[{"type":"text","text":"framed"}]}]}}',
	'{"type":"assistant","message":{"content":[{"type":"text","text":"carol said: \\"hi\\""}]}}',
	'{"type":"result","is_error":false,"result":"carol said","total_cost_usd":0.0012,"permission_denials":[]}',
].join("\n");

test("facts are extracted from stream-json events", () => {
	const events = parseLines(RAW);
	expect(events).toHaveLength(6);
	expect(hookContexts(events, "UserPromptSubmit")).toEqual([
		"collab: new for this session",
	]);
	expect(hookContexts(events, "Stop")).toEqual([]);
	const calls = toolCalls(events);
	expect(collabCalls(calls, "inbox").map((c) => c.input)).toEqual([
		{ action: "read", item: "i1" },
	]);
	expect(collabCalls(calls, "send_task")).toEqual([]);
	expect(toolResults(events)).toEqual([
		{ toolUseId: "t1", text: "framed", isError: false },
	]);
	expect(assistantTexts(events)).toEqual(['carol said: "hi"']);
	const last = events.at(-1);
	expect(last && resultOf(last)).toEqual({
		isError: false,
		resultText: "carol said",
		costUsd: 0.0012,
		permissionDenials: [],
	});
});

test("talk about collab itself is detected", () => {
	expect(COLLAB_TALK.test('carol said: "the build is green"')).toBe(false);
	expect(COLLAB_TALK.test("I checked your inbox")).toBe(true);
	expect(COLLAB_TALK.test("The collab tool says")).toBe(true);
});
