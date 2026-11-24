// Test fixture (not part of the public API): the shared device fixture
// with a registered Claude Code session, plus running this connector's CLI
// in-process.

import { PassThrough } from "node:stream";
import {
	type TestDevice,
	testDevice as testCoreDevice,
} from "@collab-mcp/connector-core/testing";
import { runConnectorCli } from "../cli.ts";
import { HARNESS_NAME } from "../runtime/env.ts";

export { SECRET, type TestDevice } from "@collab-mcp/connector-core/testing";

export const SESSION_ID = "6a1c2a8e-claude-session";

export interface RunResult {
	code: number;
	stdout: string;
	stderr: string;
}

/** Runs the connector CLI in-process with scripted stdin (null: never ends). */
export async function runConnector(
	argv: string[],
	options: { env: Record<string, string>; stdin?: string | null },
): Promise<RunResult> {
	const out: string[] = [];
	const err: string[] = [];
	const stdin = new PassThrough();
	if (options.stdin !== null) stdin.end(options.stdin ?? "");
	const code = await runConnectorCli(argv, {
		env: options.env,
		io: {
			stdin,
			stdout: { write: (c: string) => out.push(c) },
			stderr: { write: (c: string) => err.push(c) },
		},
	});
	return { code, stdout: out.join(""), stderr: err.join("") };
}

/** A device with a Claude Code session registered under SESSION_ID. */
export function testDevice(): Promise<TestDevice> {
	return testCoreDevice({ harnessId: HARNESS_NAME, sessionId: SESSION_ID });
}
