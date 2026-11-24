import type { Writer } from "./command.ts";
import { sanitizeForTerminal } from "./prompt/terminal.ts";

/**
 * Output helpers. In --json mode a command prints exactly one JSON document
 * on stdout (its result, or `{"error": {"code", "message"}}`); human text goes
 * to stdout, diagnostics to stderr. Notes (`info`) are suppressed in JSON mode
 * so stdout stays parseable.
 */
export interface Output {
	readonly json: boolean;
	/** Prints `data` as JSON in --json mode, otherwise the text lines. */
	result(data: unknown, text: () => string | readonly string[]): void;
	/** Human-only line on stdout (nothing in --json mode). */
	info(line: string): void;
	/** Diagnostic line on stderr (both modes). */
	warn(line: string): void;
	/**
	 * Prints an error in the mode's format. `details` are extra fields of the
	 * JSON error object (never `code` or `message`); text mode ignores them.
	 */
	error(
		code: string,
		message: string,
		details?: Readonly<Record<string, unknown>>,
	): void;
	/** Raw text on stdout (hook output, help). */
	raw(text: string): void;
}

export function toJson(data: unknown): string {
	return `${JSON.stringify(
		data,
		(_key, value) => (typeof value === "bigint" ? value.toString() : value),
		2,
	)}\n`;
}

/** One compact JSON document per line, for streaming commands (`listen`, `inbox --watch`). */
export function toJsonLine(data: unknown): string {
	return `${JSON.stringify(data, (_key, value) =>
		typeof value === "bigint" ? value.toString() : value,
	)}\n`;
}

export function createOutput(
	stdout: Writer,
	stderr: Writer,
	json: boolean,
): Output {
	const lines = (text: string | readonly string[]) =>
		typeof text === "string" ? text : text.join("\n");
	return {
		json,
		result(data, text) {
			if (json) {
				stdout.write(toJson(data));
				return;
			}
			const body = lines(text());
			if (body !== "") stdout.write(body.endsWith("\n") ? body : `${body}\n`);
		},
		info(line) {
			if (!json) stdout.write(`${line}\n`);
		},
		warn(line) {
			stderr.write(`${line}\n`);
		},
		error(code, message, details) {
			if (json) stdout.write(toJson({ error: { ...details, code, message } }));
			else stderr.write(`collab: ${sanitizeForTerminal(message)}\n`);
		},
		raw(text) {
			stdout.write(text);
		},
	};
}
