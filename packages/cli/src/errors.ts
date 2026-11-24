/** Process exit codes of the `collab` binary. */
export const EXIT = {
	ok: 0,
	error: 1,
	usage: 2,
} as const;
export type ExitCode = (typeof EXIT)[keyof typeof EXIT];

/**
 * An expected failure with a stable machine-readable code. `runCli` prints
 * its message (or `{"error": {...}}` in --json mode) and exits with
 * `exitCode`. Anything else thrown is reported as `internal_error`.
 */
export class CliError extends Error {
	readonly code: string;
	readonly exitCode: ExitCode;
	/**
	 * Structured fields for programs (for example the ids to retry with),
	 * added next to `code` and `message` in the JSON error.
	 */
	readonly details: Readonly<Record<string, unknown>> | undefined;

	constructor(
		code: string,
		message: string,
		exitCode: ExitCode = EXIT.error,
		details?: Readonly<Record<string, unknown>>,
	) {
		super(message);
		this.name = "CliError";
		this.code = code;
		this.exitCode = exitCode;
		this.details = details;
	}
}

/** Bad command line: unknown command or flag, missing value, bad argument. */
export class UsageError extends CliError {
	constructor(message: string) {
		super("usage", message, EXIT.usage);
		this.name = "UsageError";
	}
}
