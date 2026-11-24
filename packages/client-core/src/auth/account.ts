// The single account row of the device store: configured server, login state
// and tokens. Shared by every process of the device.

import type { Db } from "../store/db.ts";
import type { Store } from "../store/store.ts";
import { AuthError } from "./errors.ts";

export interface AccountState {
	/** Normalized server base URL (no trailing slash). */
	serverUrl: string;
	/** Empty until the first login. */
	accountId: string;
	/** Access token (JWT); empty when not logged in. */
	accessToken: string;
	/** Unix ms; null when unknown or not logged in. */
	accessTokenExpiresAt: number | null;
	/** Unix ms when the current access token was obtained. */
	accessTokenObtainedAt: number | null;
	refreshToken: string | null;
	clientId: string | null;
	issuer: string | null;
	authorizationEndpoint: string | null;
	tokenEndpoint: string | null;
	/** True after the refresh token was rejected: the user must log in again. */
	loginRequired: boolean;
	/** Unix ms of the successful device registration with this account. */
	deviceRegisteredAt: number | null;
	updatedAt: number;
}

/** Public view without secrets, for status displays. */
export interface AccountStatus {
	serverUrl: string | null;
	accountId: string | null;
	loggedIn: boolean;
	loginRequired: boolean;
	deviceRegistered: boolean;
	accessTokenExpiresAt: number | null;
}

const COLUMNS =
	"server_url, account_id, token, token_expires_at, token_obtained_at, refresh_token, client_id, issuer, authorization_endpoint, token_endpoint, login_required, device_registered_at, updated_at";

function str(v: unknown): string {
	if (typeof v !== "string") throw new AuthError("store_corrupt");
	return v;
}
function optStr(v: unknown): string | null {
	if (v === null || v === undefined) return null;
	return str(v);
}
function optNum(v: unknown): number | null {
	if (v === null || v === undefined) return null;
	if (typeof v === "bigint") return Number(v);
	if (typeof v !== "number") throw new AuthError("store_corrupt");
	return v;
}

export function readAccount(db: Db): AccountState | undefined {
	const row = db
		.prepare(`SELECT ${COLUMNS} FROM account WHERE singleton = 1`)
		.get();
	if (!row) return undefined;
	return {
		serverUrl: str(row.server_url),
		accountId: str(row.account_id),
		accessToken: str(row.token),
		accessTokenExpiresAt: optNum(row.token_expires_at),
		accessTokenObtainedAt: optNum(row.token_obtained_at),
		refreshToken: optStr(row.refresh_token),
		clientId: optStr(row.client_id),
		issuer: optStr(row.issuer),
		authorizationEndpoint: optStr(row.authorization_endpoint),
		tokenEndpoint: optStr(row.token_endpoint),
		loginRequired: optNum(row.login_required) === 1,
		deviceRegisteredAt: optNum(row.device_registered_at),
		updatedAt: optNum(row.updated_at) ?? 0,
	};
}

export function accountStatus(store: Pick<Store, "db">): AccountStatus {
	const a = readAccount(store.db);
	return {
		serverUrl: a?.serverUrl ?? null,
		accountId: a?.accountId ? a.accountId : null,
		loggedIn: !!a && a.accessToken !== "" && !a.loginRequired,
		loginRequired: a?.loginRequired ?? false,
		deviceRegistered: a?.deviceRegisteredAt != null,
		accessTokenExpiresAt: a?.accessTokenExpiresAt ?? null,
	};
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/**
 * Normalizes a server base URL: https, or http only for loopback hosts; no
 * query, fragment or credentials; trailing slashes removed. Throws AuthError
 * `invalid_server_url`.
 */
export function normalizeServerUrl(input: string): string {
	let url: URL;
	try {
		url = new URL(input);
	} catch {
		throw new AuthError("invalid_server_url", "not a URL");
	}
	if (
		url.protocol !== "https:" &&
		!(url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname))
	) {
		throw new AuthError(
			"invalid_server_url",
			"server URL must use https (http only for localhost)",
		);
	}
	if (url.username || url.password || url.search || url.hash) {
		throw new AuthError(
			"invalid_server_url",
			"server URL must not contain credentials, a query or a fragment",
		);
	}
	return `${url.origin}${url.pathname}`.replace(/\/+$/, "");
}

/** True for https URLs and http URLs on loopback hosts (no credentials, no fragment). */
export function isSecureUrl(input: string): boolean {
	let url: URL;
	try {
		url = new URL(input);
	} catch {
		return false;
	}
	if (url.username || url.password || url.hash) return false;
	return (
		url.protocol === "https:" ||
		(url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname))
	);
}

/**
 * Sets the server URL. Changing the server of a device that is registered
 * with an account is refused (`server_change_refused`): the device identity
 * belongs to that server's account. Changing it before registration clears
 * any login state.
 */
export function configureServer(
	store: Pick<Store, "db">,
	serverUrl: string,
	now: number = Date.now(),
): string {
	const url = normalizeServerUrl(serverUrl);
	return store.db.transaction((tx) => {
		const existing = readAccount(tx);
		if (!existing) {
			tx.prepare(
				"INSERT INTO account (singleton, server_url, account_id, token, updated_at) VALUES (1, ?, '', '', ?)",
			).run(url, now);
			return url;
		}
		if (existing.serverUrl === url) return url;
		if (existing.deviceRegisteredAt !== null) {
			throw new AuthError(
				"server_change_refused",
				"this device is registered with another server",
			);
		}
		tx.prepare(
			"UPDATE account SET server_url = ?, account_id = '', token = '', token_expires_at = NULL, token_obtained_at = NULL, refresh_token = NULL, client_id = NULL, issuer = NULL, authorization_endpoint = NULL, token_endpoint = NULL, login_required = 0, refresh_lease_owner = NULL, refresh_lease_until = NULL, updated_at = ? WHERE singleton = 1",
		).run(url, now);
		return url;
	});
}

export interface TokenSet {
	accessToken: string;
	refreshToken: string;
	expiresAt: number;
	obtainedAt: number;
}

/** Writes a fresh token pair (inside the caller's transaction). */
export function writeTokens(tx: Db, tokens: TokenSet): void {
	tx.prepare(
		"UPDATE account SET token = ?, refresh_token = ?, token_expires_at = ?, token_obtained_at = ?, login_required = 0, refresh_lease_owner = NULL, refresh_lease_until = NULL, updated_at = ? WHERE singleton = 1",
	).run(
		tokens.accessToken,
		tokens.refreshToken,
		tokens.expiresAt,
		tokens.obtainedAt,
		tokens.obtainedAt,
	);
}

/** Drops the tokens and flags that the user must log in again. */
export function markLoginRequired(tx: Db, now: number): void {
	tx.prepare(
		"UPDATE account SET token = '', refresh_token = NULL, token_expires_at = NULL, token_obtained_at = NULL, login_required = 1, refresh_lease_owner = NULL, refresh_lease_until = NULL, updated_at = ? WHERE singleton = 1",
	).run(now);
}

/** Forgets the tokens (logout). The account id and registration stay. */
export function clearTokens(store: Pick<Store, "db">, now = Date.now()): void {
	store.db.transaction((tx) => {
		tx.prepare(
			"UPDATE account SET token = '', refresh_token = NULL, token_expires_at = NULL, token_obtained_at = NULL, refresh_lease_owner = NULL, refresh_lease_until = NULL, updated_at = ? WHERE singleton = 1",
		).run(now);
	});
}

export function markDeviceRegistered(
	store: Pick<Store, "db">,
	now = Date.now(),
): void {
	store.db.transaction((tx) => {
		tx.prepare(
			"UPDATE account SET device_registered_at = ?, updated_at = ? WHERE singleton = 1",
		).run(now, now);
	});
}
