// Test helpers: captured stdout/stderr and scripted stdin for runCli.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { type RunCliOptions, runCli } from "../cli.ts";
import type { InputStream } from "../command.ts";

export interface Captured {
	code: number;
	stdout: string;
	stderr: string;
}

export function sink(isTTY = false) {
	const chunks: string[] = [];
	return {
		isTTY,
		write(chunk: string) {
			chunks.push(chunk);
			return true;
		},
		text: () => chunks.join(""),
	};
}

/** A stdin that yields `text` and ends (or never ends when `text` is null). */
export function stdinOf(text: string | null, isTTY = false): InputStream {
	const stream = new PassThrough() as PassThrough & { isTTY?: boolean };
	stream.isTTY = isTTY;
	if (text !== null) stream.end(text);
	return stream;
}

export async function run(
	argv: string[],
	options: RunCliOptions & { stdin?: string | null } = {},
): Promise<Captured> {
	const stdout = sink();
	const stderr = sink();
	const { stdin, ...rest } = options;
	const code = await runCli(argv, {
		...rest,
		io: {
			stdin: stdinOf(stdin === undefined ? "" : stdin),
			stdout,
			stderr,
			...rest.io,
		},
		env: rest.env ?? {},
	});
	return { code, stdout: stdout.text(), stderr: stderr.text() };
}

/** A fresh temp dir; returns its path and a cleanup function. */
export function tempDir(prefix = "collab-cli-"): {
	dir: string;
	done: () => void;
} {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}
