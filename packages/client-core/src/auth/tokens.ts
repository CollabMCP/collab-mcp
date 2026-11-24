// Token endpoint client and the device-wide access token manager.
//
// @security All processes of a device share one refresh token, and the
// control plane treats reuse of a rotated refresh token as theft (it revokes
// the whole family). Refreshing is therefore serialized across processes: a
// process takes a short lease in the account row (under BEGIN IMMEDIATE),
// does the HTTP call without holding the database lock, and writes the new
// pair while still holding the lease. Other processes wait for the lease to
// end and then use the token the winner stored. The HTTP call is aborted
// before the lease can expire, so two refreshes never overlap.
//
// A lost response (timeout, network error, 5xx) may hide a rotation that
// already happened on the control plane. The control plane's grace window
// (spec/control-plane.md 2: the previous refresh token, presented again
// within 30 s of its rotation with the same client id, returns the same new
// pair) makes one retry with the same refresh token safe, so it is retried
// once while the lease lasts instead of ending in a reuse and a forced login.

import { randomBytes } from "node:crypto";
import { base64UrlDecode } from "@collab-mcp/protocol";
import type { Store } from "../store/store.ts";
import {
	type AccountState,
	markLoginRequired,
	readAccount,
	type TokenSet,
	writeTokens,
} from "./account.ts";
import {
	DEFAULT_HTTP_TIMEOUT_MS,
	errorText,
	type FetchOptions,
	readLimited,
} from "./discovery.ts";
import { AuthError } from "./errors.ts";

const MAX_TOKEN_RESPONSE_BYTES = 64 * 1024;
const MAX_TOKEN_LENGTH = 8192;
/** How long a refresh lease is held at most. */
export const REFRESH_LEASE_MS = 30_000;
/** The refresh HTTP call is aborted this long before the lease ends. */
const LEASE_SAFETY_MS = 5_000;
/** Lease time kept free for one retry after a lost response. */
const RETRY_RESERVE_MS = 5_000;
/** Refresh when less than this remains (capped at half the token lifetime). */
export const REFRESH_MARGIN_MS = 60_000;

export interface TokenResponse {
	accessToken: string;
	refreshToken: string;
	expiresInMs: number;
}

export type TokenGrant =
	| {
			grant_type: "authorization_code";
			client_id: string;
			code: string;
			redirect_uri: string;
			code_verifier: string;
	  }
	| { grant_type: "refresh_token"; client_id: string; refresh_token: string };

/**
 * POSTs a grant to the token endpoint. Throws AuthError `login_required` for
 * `invalid_grant` on a refresh, `token_exchange_failed` for other OAuth
 * errors and malformed answers, `unavailable` for network errors and 5xx.
 */
export async function requestToken(
	tokenEndpoint: string,
	grant: TokenGrant,
	options: FetchOptions & { signal?: AbortSignal } = {},
): Promise<TokenResponse> {
	const doFetch = options.fetch ?? fetch;
	const timeout = AbortSignal.timeout(
		options.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS,
	);
	const signal = options.signal
		? AbortSignal.any([options.signal, timeout])
		: timeout;
	let res: Response;
	let text: string;
	try {
		res = await doFetch(tokenEndpoint, {
			method: "POST",
			headers: {
				"content-type": "application/x-www-form-urlencoded",
				accept: "application/json",
			},
			body: new URLSearchParams(grant).toString(),
			redirect: "error",
			signal,
		});
		text = await readLimited(res, MAX_TOKEN_RESPONSE_BYTES);
	} catch (error) {
		throw new AuthError("unavailable", errorText(error));
	}
	let body: unknown;
	try {
		body = JSON.parse(text);
	} catch {
		body = undefined;
	}
	const obj =
		body !== null && typeof body === "object" && !Array.isArray(body)
			? (body as Record<string, unknown>)
			: {};
	if (!res.ok) {
		if (res.status >= 500) {
			throw new AuthError("unavailable", `status ${res.status}`);
		}
		const err = typeof obj.error === "string" ? obj.error.slice(0, 64) : "";
		if (grant.grant_type === "refresh_token" && err === "invalid_grant") {
			throw new AuthError("login_required");
		}
		throw new AuthError(
			"token_exchange_failed",
			`status ${res.status}${err ? ` ${err.replace(/[^a-z_]/g, "")}` : ""}`,
		);
	}
	const { access_token, refresh_token, token_type, expires_in } = obj;
	if (
		typeof access_token !== "string" ||
		access_token.length === 0 ||
		access_token.length > MAX_TOKEN_LENGTH ||
		!/^[\x21-\x7e]+$/.test(access_token) ||
		typeof refresh_token !== "string" ||
		refresh_token.length === 0 ||
		refresh_token.length > MAX_TOKEN_LENGTH ||
		!/^[\x21-\x7e]+$/.test(refresh_token) ||
		typeof token_type !== "string" ||
		token_type.toLowerCase() !== "bearer" ||
		typeof expires_in !== "number" ||
		!Number.isSafeInteger(expires_in) ||
		expires_in <= 0 ||
		expires_in > 86_400
	) {
		throw new AuthError("token_exchange_failed", "malformed token response");
	}
	return {
		accessToken: access_token,
		refreshToken: refresh_token,
		expiresInMs: expires_in * 1000,
	};
}

/**
 * Revokes a refresh token (and with it its family) at the control plane's
 * revocation endpoint (RFC 7009, spec/control-plane.md 2). The server
 * answers 200 also for unknown tokens. Throws AuthError `unavailable` for
 * network errors and 5xx, `token_exchange_failed` for other answers.
 */
export async function revokeRefreshToken(
	revocationEndpoint: string,
	input: { refreshToken: string; clientId: string },
	options: FetchOptions = {},
): Promise<void> {
	const doFetch = options.fetch ?? fetch;
	let res: Response;
	try {
		res = await doFetch(revocationEndpoint, {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({
				token: input.refreshToken,
				client_id: input.clientId,
				token_type_hint: "refresh_token",
			}).toString(),
			redirect: "error",
			signal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS),
		});
		await readLimited(res, MAX_TOKEN_RESPONSE_BYTES);
	} catch (error) {
		throw new AuthError("unavailable", errorText(error));
	}
	if (res.status >= 500) {
		throw new AuthError("unavailable", `status ${res.status}`);
	}
	if (!res.ok) {
		throw new AuthError("token_exchange_failed", `status ${res.status}`);
	}
}

/**
 * Reads the `sub` (account id), `exp` and `handle` claims of a JWT without
 * verifying it. The client does not trust these for security decisions: the
 * server verifies the token and the registration proof binds the device to
 * the account the server sees. The handle is only used as a name (the name
 * part of connect codes); an invalid one is left out.
 */
export function readJwtClaims(token: string): {
	sub: string;
	exp?: number;
	handle?: string;
} {
	const parts = token.split(".");
	const payload = parts.length === 3 ? base64UrlDecode(parts[1] ?? "") : null;
	if (!payload) {
		throw new AuthError("token_exchange_failed", "access token is not a JWT");
	}
	let claims: unknown;
	try {
		claims = JSON.parse(
			new TextDecoder("utf-8", { fatal: true }).decode(payload),
		);
	} catch {
		throw new AuthError("token_exchange_failed", "access token is not a JWT");
	}
	const c = (claims ?? {}) as Record<string, unknown>;
	if (typeof c.sub !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(c.sub)) {
		throw new AuthError("token_exchange_failed", "access token without sub");
	}
	return {
		sub: c.sub,
		...(typeof c.exp === "number" ? { exp: c.exp } : {}),
		...(typeof c.handle === "string" && /^[a-z0-9._-]{1,32}$/.test(c.handle)
			? { handle: c.handle }
			: {}),
	};
}

/** Lifetime-aware refresh threshold: min(REFRESH_MARGIN_MS, lifetime / 2). */
export function needsRefresh(account: AccountState, now: number): boolean {
	if (account.accessToken === "" || account.accessTokenExpiresAt === null) {
		return true;
	}
	const lifetime =
		account.accessTokenObtainedAt !== null
			? account.accessTokenExpiresAt - account.accessTokenObtainedAt
			: REFRESH_MARGIN_MS * 2;
	const margin = Math.min(REFRESH_MARGIN_MS, Math.max(0, lifetime / 2));
	return now >= account.accessTokenExpiresAt - margin;
}

export interface TokenManagerOptions extends FetchOptions {
	store: Pick<Store, "db">;
	now?: () => number;
	/** Poll interval while another process holds the refresh lease. */
	waitIntervalMs?: number;
	/** Lease duration override (tests). */
	leaseMs?: number;
}

export interface AccessTokenOptions {
	/**
	 * Refresh even if the token looks valid (the server rejected it with 4401).
	 * Only the token passed here is considered stale: if another process
	 * already replaced it, its replacement is returned without a refresh.
	 */
	staleToken?: string;
}

export interface TokenManager {
	/**
	 * A valid access token, refreshed first when it expires soon. Throws
	 * AuthError `not_configured`, `login_required` (no tokens, or the refresh
	 * token was rejected: the user must log in again), `unavailable`.
	 */
	getAccessToken(options?: AccessTokenOptions): Promise<string>;
}

type LeaseOutcome =
	| { kind: "use"; token: string }
	| {
			kind: "refresh";
			owner: string;
			refreshToken: string;
			tokenEndpoint: string;
			clientId: string;
			seenToken: string;
			leaseUntil: number;
	  }
	| { kind: "wait"; until: number };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function createTokenManager(options: TokenManagerOptions): TokenManager {
	const { store } = options;
	const now = options.now ?? Date.now;
	const leaseMs = options.leaseMs ?? REFRESH_LEASE_MS;
	const waitMs = options.waitIntervalMs ?? 100;
	// In-process single flight on top of the cross-process lease.
	let inflight: Promise<string> | undefined;

	const decide = (stale: string | undefined): LeaseOutcome =>
		store.db.transaction((tx) => {
			const a = readAccount(tx);
			if (!a) throw new AuthError("not_configured");
			if (a.loginRequired || a.accessToken === "" || !a.refreshToken) {
				throw new AuthError("login_required");
			}
			const t = now();
			const isStale =
				(stale !== undefined && a.accessToken === stale) || needsRefresh(a, t);
			if (!isStale) return { kind: "use", token: a.accessToken };
			const lease = tx
				.prepare(
					"SELECT refresh_lease_owner AS owner, refresh_lease_until AS until FROM account WHERE singleton = 1",
				)
				.get();
			const until = Number(lease?.until ?? 0);
			if (lease?.owner && until > t) return { kind: "wait", until };
			if (!a.tokenEndpoint || !a.clientId) {
				throw new AuthError("login_required", "no token endpoint stored");
			}
			const owner = randomBytes(16).toString("hex");
			const leaseUntil = t + leaseMs;
			tx.prepare(
				"UPDATE account SET refresh_lease_owner = ?, refresh_lease_until = ? WHERE singleton = 1",
			).run(owner, leaseUntil);
			return {
				kind: "refresh",
				owner,
				refreshToken: a.refreshToken,
				tokenEndpoint: a.tokenEndpoint,
				clientId: a.clientId,
				seenToken: a.accessToken,
				leaseUntil,
			};
		});

	const releaseLease = (owner: string) => {
		store.db.transaction((tx) => {
			tx.prepare(
				"UPDATE account SET refresh_lease_owner = NULL, refresh_lease_until = NULL WHERE singleton = 1 AND refresh_lease_owner = ?",
			).run(owner);
		});
	};

	const run = async (stale: string | undefined): Promise<string> => {
		for (;;) {
			const outcome = decide(stale);
			if (outcome.kind === "use") return outcome.token;
			if (outcome.kind === "wait") {
				await sleep(Math.max(10, Math.min(waitMs, outcome.until - now())));
				continue;
			}
			const httpTimeout = options.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
			const attempt = (timeoutMs: number) =>
				requestToken(
					outcome.tokenEndpoint,
					{
						grant_type: "refresh_token",
						client_id: outcome.clientId,
						refresh_token: outcome.refreshToken,
					},
					{
						...(options.fetch ? { fetch: options.fetch } : {}),
						timeoutMs,
					},
				);
			let response: TokenResponse;
			try {
				const budget = outcome.leaseUntil - now() - LEASE_SAFETY_MS;
				try {
					response = await attempt(
						Math.max(1000, Math.min(budget - RETRY_RESERVE_MS, httpTimeout)),
					);
				} catch (error) {
					// Lost response: retry once with the same refresh token while the
					// lease (and so the server's grace window) lasts.
					const left = outcome.leaseUntil - now() - LEASE_SAFETY_MS;
					if (
						!(error instanceof AuthError && error.code === "unavailable") ||
						left < 1000
					) {
						throw error;
					}
					response = await attempt(Math.min(left, httpTimeout));
				}
			} catch (error) {
				if (error instanceof AuthError && error.code === "login_required") {
					store.db.transaction((tx) => {
						const a = readAccount(tx);
						// Only drop the tokens we tried to refresh: a new login meanwhile wins.
						if (a && a.refreshToken === outcome.refreshToken) {
							markLoginRequired(tx, now());
						}
					});
				}
				releaseLease(outcome.owner);
				throw error;
			}
			const obtainedAt = now();
			const tokens: TokenSet = {
				accessToken: response.accessToken,
				refreshToken: response.refreshToken,
				expiresAt: obtainedAt + response.expiresInMs,
				obtainedAt,
			};
			store.db.transaction((tx) => {
				const a = readAccount(tx);
				// A fresh login while we refreshed replaced the family: keep it.
				if (a && a.refreshToken === outcome.refreshToken) {
					writeTokens(tx, tokens);
				}
				tx.prepare(
					"UPDATE account SET refresh_lease_owner = NULL, refresh_lease_until = NULL WHERE singleton = 1 AND refresh_lease_owner = ?",
				).run(outcome.owner);
			});
			stale = undefined;
		}
	};

	return {
		getAccessToken(opts = {}) {
			if (!inflight) {
				inflight = run(opts.staleToken).finally(() => {
					inflight = undefined;
				});
			}
			return inflight;
		},
	};
}
