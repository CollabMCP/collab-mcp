import { expect, test } from "bun:test";
import { dialogHead, isReady, promptTool } from "./interactive.ts";

// Screens as Claude Code 2.1.x draws them (trimmed).
const IDLE = `\u25CF carol said: "hi"
\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500
\u276F
\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500
  \u23F8 manual mode on \u00B7 ? for shortcuts`;

const DIALOG = `\u25CF Calling plugin:collab:collab
\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500
  MCP server \u201Cplugin:collab:collab\u201D requests your input
  collab: task from 'alice' alice@127.0.0.1:1 (device AbCdEfGh.., verified)
  Title: 'Say hello'
  \u276F * Task from 'alice': \u25B8 not set
    Accept    Decline
  Esc to cancel \u00B7 \u2191/\u2193 to navigate`;

const PERMISSION = ` Tool use
 plugin:collab:collab \u2014 Task Update Tool: (MCP)
 Do you want to proceed?
 \u276F 1. Yes
   3. No`;

test("an idle prompt box is ready, a dialog or prompt is not", () => {
	expect(isReady(IDLE)).toBe(true);
	expect(isReady(`${IDLE}\n  esc to interrupt`)).toBe(false);
	expect(isReady(DIALOG)).toBe(false);
	expect(isReady(PERMISSION)).toBe(false);
});

test("the dialog's first line is found", () => {
	expect(dialogHead(DIALOG)).toBe(
		"collab: task from 'alice' alice@127.0.0.1:1 (device AbCdEfGh.., verified)",
	);
	expect(dialogHead(IDLE)).toBeUndefined();
});

test("the permission prompt names the tool", () => {
	expect(promptTool(PERMISSION)).toBe("Task Update");
	expect(promptTool(IDLE)).toBeUndefined();
});
