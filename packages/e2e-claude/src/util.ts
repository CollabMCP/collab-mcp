// Small helpers shared by the harness: polling with scaled deadlines, free
// ports, random secrets.

import { randomBytes } from "node:crypto";
import { createServer } from "node:net";
import { scaled } from "@collab-mcp/client-core/testing";

export { scaled };

/** Thrown by waitUntil; the message names what did not happen. */
export class TimeoutError extends Error {
	override name = "TimeoutError";
}

/**
 * Polls `fn` until it returns a truthy value or the (scaled) deadline
 * passes. Polling is for observing state, never for ordering.
 */
export async function waitUntil<T>(
	fn: () =>
		| T
		| undefined
		| null
		| false
		| Promise<T | undefined | null | false>,
	timeoutMs: number,
	what: string,
	intervalMs = 250,
): Promise<T> {
	const end = Date.now() + scaled(timeoutMs);
	for (;;) {
		const v = await fn();
		if (v) return v;
		if (Date.now() > end)
			throw new TimeoutError(`timed out waiting for ${what}`);
		await pause(intervalMs);
	}
}

/** A poll interval (not for ordering). */
export function pause(ms: number): Promise<void> {
	return new Promise((r) => setTimeout(r, ms));
}

export async function freePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const srv = createServer();
		srv.on("error", reject);
		srv.listen(0, "127.0.0.1", () => {
			const addr = srv.address();
			const port = typeof addr === "object" && addr ? addr.port : 0;
			srv.close(() => resolve(port));
		});
	});
}

export function randomSecret(bytes = 24): string {
	return randomBytes(bytes).toString("base64url");
}

/** A short random word for unique message content (letters and digits). */
export function nonce(prefix: string): string {
	return `${prefix}${randomBytes(4).toString("hex").toUpperCase()}`;
}
