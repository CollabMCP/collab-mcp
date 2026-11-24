// The credential the isolated Claude Code sessions use. It only ever travels
// in the environment of the `claude` processes: never written to disk,
// printed or logged (it is registered with the redactor).
//
// Order: CLAUDE_CODE_OAUTH_TOKEN, ANTHROPIC_API_KEY (both from the runner's
// environment), else the access token of the user's own Claude Code login,
// read in memory from ~/.claude/.credentials.json. The refresh token is never
// read, so the user's login is never refreshed or rotated by the test.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Redactor } from "./redact.ts";

export interface ClaudeAuth {
	/** Environment variable the `claude` processes get. */
	envVar: "CLAUDE_CODE_OAUTH_TOKEN" | "ANTHROPIC_API_KEY";
	value: string;
	/** For the summary; never contains the secret. */
	source: string;
	/** Unix ms when the token expires (login token only). */
	expiresAt?: number;
}

/** Minimum remaining lifetime of a reused login token. */
export const MIN_TOKEN_LIFETIME_MS = 30 * 60_000;

export class AuthError extends Error {
	override name = "AuthError";
}

export interface ResolveAuthOptions {
	env?: Readonly<Record<string, string | undefined>>;
	/** Where the user's Claude Code login lives (default ~/.claude). */
	userConfigDir?: string;
	now?: number;
}

export function resolveAuth(
	redactor: Redactor,
	options: ResolveAuthOptions = {},
): ClaudeAuth {
	const env = options.env ?? process.env;
	const register = (a: ClaudeAuth): ClaudeAuth => {
		redactor.add(a.value);
		return a;
	};
	const oauth = env.CLAUDE_CODE_OAUTH_TOKEN;
	if (oauth) {
		return register({
			envVar: "CLAUDE_CODE_OAUTH_TOKEN",
			value: oauth,
			source: "CLAUDE_CODE_OAUTH_TOKEN from the environment",
		});
	}
	if (env.ANTHROPIC_API_KEY) {
		return register({
			envVar: "ANTHROPIC_API_KEY",
			value: env.ANTHROPIC_API_KEY,
			source: "ANTHROPIC_API_KEY from the environment",
		});
	}
	// The user's own login. CLAUDE_CONFIG_DIR of the runner (if any) is where
	// that login lives; the harness sets its own for the sessions.
	const dir =
		options.userConfigDir ??
		env.CLAUDE_CONFIG_DIR ??
		join(homedir(), ".claude");
	const file = join(dir, ".credentials.json");
	let raw: string;
	try {
		raw = readFileSync(file, "utf8");
	} catch {
		throw new AuthError(
			`no credential: set CLAUDE_CODE_OAUTH_TOKEN (claude setup-token) or ANTHROPIC_API_KEY, or log in to Claude Code (no ${file}; on macOS the login is in the keychain, which is not read)`,
		);
	}
	let token: unknown;
	let expiresAt: unknown;
	try {
		const parsed = JSON.parse(raw) as {
			claudeAiOauth?: { accessToken?: unknown; expiresAt?: unknown };
		};
		token = parsed.claudeAiOauth?.accessToken;
		expiresAt = parsed.claudeAiOauth?.expiresAt;
	} catch {
		throw new AuthError(`${file} is not JSON`);
	}
	if (typeof token !== "string" || token.length < 20) {
		throw new AuthError(`${file} holds no claude.ai login`);
	}
	if (typeof expiresAt !== "number") {
		throw new AuthError(`${file} has no token expiry`);
	}
	const now = options.now ?? Date.now();
	if (expiresAt - now < MIN_TOKEN_LIFETIME_MS) {
		throw new AuthError(
			"the Claude Code login token expires within 30 minutes; use Claude Code once (it refreshes the login) or set CLAUDE_CODE_OAUTH_TOKEN",
		);
	}
	return register({
		envVar: "CLAUDE_CODE_OAUTH_TOKEN",
		value: token,
		source: "access token of your Claude Code login (read in memory)",
		expiresAt,
	});
}
