// Redaction of everything the harness saves or prints: registered secrets
// (the Claude credential, the server's admin key and signing secret, account
// passwords) by exact value, plus anything shaped like a token.

const PATTERNS: readonly RegExp[] = [
	// Anthropic API keys and OAuth tokens.
	/sk-ant-[A-Za-z0-9_-]{8,}/g,
	// JWTs (collab access tokens, id tokens).
	/eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
	// Bearer headers in logs.
	/(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi,
];

export const REDACTED = "[REDACTED]";

export class Redactor {
	private readonly secrets = new Set<string>();

	/** Registers a secret value; values shorter than 8 characters are refused. */
	add(secret: string): void {
		if (secret.length < 8) {
			throw new Error(
				"refusing to register a secret shorter than 8 characters",
			);
		}
		this.secrets.add(secret);
	}

	redact(text: string): string {
		let out = text;
		// Longest first, so a secret containing another is removed whole.
		for (const s of [...this.secrets].sort((a, b) => b.length - a.length)) {
			out = out.split(s).join(REDACTED);
		}
		for (const p of PATTERNS) {
			out = out.replace(p, (_m, bearer?: string) =>
				typeof bearer === "string" && /^Bearer/i.test(bearer)
					? `${bearer}${REDACTED}`
					: REDACTED,
			);
		}
		return out;
	}

	/** True when `text` still contains a registered secret (a self-check). */
	leaks(text: string): boolean {
		for (const s of this.secrets) if (text.includes(s)) return true;
		return false;
	}
}
