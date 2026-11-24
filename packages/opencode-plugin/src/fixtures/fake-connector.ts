// Test fixture: plays `collab-opencode` for the plugin tests. Records each
// run as a JSON line in $FAKE_LOG and answers like the real binary.
//   hook user-prompt-submit -> {"context": "CTX"}
//   hook stop               -> {"continueReason": "MORE"} unless stop_hook_active
//   watch                   -> one wake line per idle state line

import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const log = process.env.FAKE_LOG ?? "";
const args = process.argv.slice(2);
const record = (entry: unknown) => {
	if (log) appendFileSync(log, `${JSON.stringify(entry)}\n`);
};

if (args[0] === "hook") {
	let input = "";
	process.stdin.on("data", (d) => {
		input += String(d);
	});
	process.stdin.on("end", () => {
		const payload = JSON.parse(input || "{}") as Record<string, unknown>;
		record({ args, payload, dataDir: process.env.COLLAB_DATA_DIR });
		const event = args[1];
		if (event === "user-prompt-submit") {
			process.stdout.write(`${JSON.stringify({ event, context: "CTX" })}\n`);
		} else if (event === "stop" && payload.stop_hook_active !== true) {
			process.stdout.write(
				`${JSON.stringify({ event, continueReason: "MORE" })}\n`,
			);
		}
	});
} else if (args[0] === "watch") {
	const rl = createInterface({ input: process.stdin });
	rl.on("line", (line) => {
		const state = JSON.parse(line) as { session_id: string; busy: boolean };
		record({ args, state });
		if (!state.busy) {
			process.stdout.write(
				`${JSON.stringify({ session_id: state.session_id, text: "WAKE" })}\n`,
			);
		}
	});
}
