// Test fixture (watch.test.ts): run below a process named `claude` with a
// wrapper in between. Finds the Claude Code process the way the watcher
// does (real process tree) and reports on stdout:
//   found <pid>      the process it will watch (or "found none")
//   reparented       its parent changed (the wrapper exited)
//   gone             the watched process exited; then it ends
// It ends on its own after 20 s.

import { writeFileSync } from "node:fs";
import { ancestorPids } from "@collab-mcp/connector-core";
import {
	DEFAULT_PROBE,
	findClaudeProcess,
	trackProcess,
} from "../hooks/watch.ts";

const startPpid = process.ppid;
const found = findClaudeProcess({
	ancestors: ancestorPids(),
	envPid: undefined,
	nameOf: DEFAULT_PROBE.nameOf,
});
process.stdout.write(`found ${found ?? "none"}\n`);
// Lets the wrapper exit only after the tree was walked (no timing guess).
const signal = process.argv[2];
if (signal) writeFileSync(signal, "found");
if (found === undefined) process.exit(0);
const alive = trackProcess(found, DEFAULT_PROBE);
let reparented = false;
const started = Date.now();
const timer = setInterval(() => {
	if (!reparented && process.ppid !== startPpid) {
		reparented = true;
		process.stdout.write("reparented\n");
	}
	if (!alive()) {
		process.stdout.write("gone\n");
		clearInterval(timer);
		process.exit(0);
	}
	if (Date.now() - started > 20_000) {
		clearInterval(timer);
		process.exit(0);
	}
}, 25);
