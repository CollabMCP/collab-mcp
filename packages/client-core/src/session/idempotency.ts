// Ids derived from a caller-chosen idempotency key, for callers that cannot
// keep the id of a send whose answer was lost (an agent's tool call). The same
// scope and key always give the same UUIDv7-shaped id, so a retry is the same
// item (or task) and the server stores it once. Its timestamp bits are hash
// bits: UUIDv7 timestamps are untrusted and never used for ordering.
//
// @security Keys are often low entropy (chosen by a model), and the server
// and the recipient see the ids. The id is an HMAC-SHA-256 under a random
// per-device secret (meta `idempotency_secret`, created on first use, never
// sent anywhere), so nobody else can test guesses of a key against an id.

import { createHmac, randomBytes } from "node:crypto";
import { base64UrlDecode, base64UrlEncode } from "@collab-mcp/protocol";
import type { Db } from "../store/db.ts";

export const MAX_IDEMPOTENCY_KEY_LENGTH = 128;

/** Meta key of the per-device idempotency secret (32 bytes, base64url). */
export const IDEMPOTENCY_SECRET_META_KEY = "idempotency_secret";
const SECRET_LENGTH = 32;

/** A key: 1..128 printable characters, no control or format characters. */
export function isIdempotencyKey(key: unknown): key is string {
	return (
		typeof key === "string" &&
		key.length > 0 &&
		key.length <= MAX_IDEMPOTENCY_KEY_LENGTH &&
		!/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(key)
	);
}

function readSecret(db: Db): Uint8Array | undefined {
	const row = db
		.prepare("SELECT value FROM meta WHERE key = ?")
		.get(IDEMPOTENCY_SECRET_META_KEY);
	if (row === undefined) return undefined;
	const secret =
		typeof row.value === "string" ? base64UrlDecode(row.value) : undefined;
	if (secret?.length !== SECRET_LENGTH) {
		throw new Error("invalid idempotency secret in the device store");
	}
	return secret;
}

/**
 * This device's idempotency secret, created on first use. Shared by every
 * process of the device, so a retry after a restart maps to the same id.
 */
export function idempotencySecret(db: Db): Uint8Array {
	const existing = readSecret(db);
	if (existing) return existing;
	return db.transaction((tx) => {
		const raced = readSecret(tx);
		if (raced) return raced;
		const secret = new Uint8Array(randomBytes(SECRET_LENGTH));
		tx.prepare("INSERT INTO meta (key, value) VALUES (?, ?)").run(
			IDEMPOTENCY_SECRET_META_KEY,
			base64UrlEncode(secret),
		);
		return secret;
	});
}

/**
 * The id for `key` in `scope` (for example "message" plus the recipient
 * device id) under this device's `secret`. Throws on an invalid key.
 */
export function idFromIdempotencyKey(
	secret: Uint8Array,
	scope: string,
	key: string,
): string {
	if (!isIdempotencyKey(key)) throw new Error("invalid idempotency key");
	if (secret.length !== SECRET_LENGTH) {
		throw new Error("invalid idempotency secret");
	}
	const b = createHmac("sha256", secret)
		.update(`collab-mcp idempotency v2\0${scope}\0${key}`, "utf8")
		.digest()
		.subarray(0, 16);
	b[6] = 0x70 | ((b[6] ?? 0) & 0x0f);
	b[8] = 0x80 | ((b[8] ?? 0) & 0x3f);
	const h = Buffer.from(b).toString("hex");
	return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
