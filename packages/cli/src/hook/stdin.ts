import type { InputStream } from "../command.ts";

/** Largest hook payload accepted (harness payloads are a few KB). */
export const DEFAULT_HOOK_STDIN_LIMIT = 1024 * 1024;
/** How long to wait for the harness to finish writing stdin. */
export const DEFAULT_HOOK_STDIN_TIMEOUT_MS = 3_000;

export type HookInputErrorCode =
	| "stdin_too_large"
	| "stdin_timeout"
	| "stdin_error"
	| "invalid_json"
	| "not_an_object";

/**
 * Hook input problems. Messages never contain payload text (it may hold the
 * user's prompt), so they are safe to log.
 */
export class HookInputError extends Error {
	readonly code: HookInputErrorCode;

	constructor(code: HookInputErrorCode, message: string) {
		super(message);
		this.name = "HookInputError";
		this.code = code;
	}
}

export interface ReadStdinOptions {
	limit?: number;
	timeoutMs?: number;
}

function stopReading(stream: InputStream): void {
	try {
		stream.pause();
		// Release the handle so a stalled writer cannot keep the process alive.
		stream.destroy();
	} catch {
		// Best effort.
	}
}

/**
 * Reads the whole stream as UTF-8, failing with `stdin_too_large` beyond
 * `limit` bytes and `stdin_timeout` when it does not end within `timeoutMs`.
 * A TTY yields "" without reading (nobody is piping a payload).
 */
export function readStdinCapped(
	stream: InputStream,
	options: ReadStdinOptions = {},
): Promise<string> {
	const limit = options.limit ?? DEFAULT_HOOK_STDIN_LIMIT;
	const timeoutMs = options.timeoutMs ?? DEFAULT_HOOK_STDIN_TIMEOUT_MS;
	if (stream.isTTY) return Promise.resolve("");
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		let size = 0;
		let done = false;
		const finish = (error: HookInputError | undefined, text?: string) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			stream.off("data", onData);
			stream.off("end", onEnd);
			stream.off("error", onError);
			if (error) {
				// Keep a listener so a late stream error is not unhandled.
				stream.on("error", () => {});
				stopReading(stream);
				reject(error);
			} else {
				resolve(text ?? "");
			}
		};
		const onData = (chunk: Buffer | string) => {
			const buf =
				typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
			size += buf.length;
			if (size > limit) {
				finish(
					new HookInputError(
						"stdin_too_large",
						`hook input larger than ${limit} bytes`,
					),
				);
				return;
			}
			chunks.push(buf);
		};
		const onEnd = () => {
			let text = Buffer.concat(chunks).toString("utf8");
			if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
			finish(undefined, text);
		};
		const onError = () =>
			finish(new HookInputError("stdin_error", "could not read hook input"));
		const timer = setTimeout(
			() =>
				finish(
					new HookInputError(
						"stdin_timeout",
						`hook input not complete after ${timeoutMs} ms`,
					),
				),
			timeoutMs,
		);
		stream.on("data", onData);
		stream.on("end", onEnd);
		stream.on("error", onError);
		stream.resume();
	});
}

/** Parses a hook payload: "" (or whitespace) is `{}`; anything but an object fails. */
export function parseHookPayload(text: string): Record<string, unknown> {
	if (text.trim() === "") return {};
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		// Do not keep the parser message: it quotes the input.
		throw new HookInputError("invalid_json", "hook input is not valid JSON");
	}
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new HookInputError(
			"not_an_object",
			"hook input is not a JSON object",
		);
	}
	return value as Record<string, unknown>;
}

export async function readHookPayload(
	stream: InputStream,
	options: ReadStdinOptions = {},
): Promise<Record<string, unknown>> {
	return parseHookPayload(await readStdinCapped(stream, options));
}
