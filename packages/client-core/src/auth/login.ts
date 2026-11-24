// Login: OAuth 2.0 authorization code with PKCE (S256) and a loopback
// redirect (RFC 8252). The caller opens the returned URL in a browser; the
// core waits for the one-shot callback on 127.0.0.1, exchanges the code and
// stores the tokens in the account row (shared by all processes).

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { DEVICE_ID_PATTERN } from "@collab-mcp/protocol";
import type { Store } from "../store/store.ts";
import { configureServer, readAccount, writeTokens } from "./account.ts";
import { discoverServer, type FetchOptions } from "./discovery.ts";
import { AuthError } from "./errors.ts";
import { readJwtClaims, requestToken } from "./tokens.ts";

export const DEFAULT_CLIENT_ID = "collab-mcp";
export const DEFAULT_LOGIN_TIMEOUT_MS = 5 * 60_000;
export const CALLBACK_PATH = "/callback";

export interface Pkce {
	verifier: string;
	challenge: string;
}

/** RFC 7636: 32 random bytes as verifier (43 chars), S256 challenge. */
export function createPkce(): Pkce {
	const verifier = randomBytes(32).toString("base64url");
	const challenge = createHash("sha256").update(verifier).digest("base64url");
	return { verifier, challenge };
}

export interface LoginOptions extends FetchOptions {
	store: Pick<Store, "db">;
	/** Server base URL; defaults to the one configured in the account row. */
	serverUrl?: string;
	clientId?: string;
	/** How long to wait for the browser callback. */
	timeoutMs?: number;
	now?: () => number;
	/**
	 * This device's id, sent as the `device_id` authorization parameter
	 * (spec/control-plane.md section 2) so the control plane can show which
	 * device asks for access and bind its consent to it.
	 */
	deviceId?: string;
}

export const DEVICE_ID_PARAM = "device_id";

export interface LoginResult {
	accountId: string;
	serverUrl: string;
	/** True when this login switched from no account to an account. */
	firstLogin: boolean;
}

export interface LoginHandle {
	/** Open this in the user's browser. */
	authorizationUrl: string;
	/** The loopback redirect URI that waits for the callback. */
	redirectUri: string;
	/** Resolves after the tokens are stored; rejects with AuthError. */
	result: Promise<LoginResult>;
	/** Stops waiting (the result rejects with `login_cancelled`). */
	cancel(): void;
}

const PAGE_OK =
	"<!doctype html><meta charset=utf-8><title>collab</title><p>Login complete. You can close this window.</p>";
const PAGE_FAIL =
	"<!doctype html><meta charset=utf-8><title>collab</title><p>Login failed. Return to the application and try again.</p>";
const PAGE_STRAY =
	"<!doctype html><meta charset=utf-8><title>collab</title><p>This link does not belong to a pending login. Return to the application.</p>";

function sameSecret(a: string, b: string): boolean {
	const x = Buffer.from(a);
	const y = Buffer.from(b);
	return x.length === y.length && timingSafeEqual(x, y);
}

interface Callback {
	code: string;
	/**
	 * Answers the browser. The response is held until the code exchange is
	 * done, so the page claims success only when the login really succeeded.
	 */
	finish(ok: boolean): void;
}

/**
 * Loopback listener: resolves with the code of the first callback that
 * carries the right `state`. Requests with a wrong or missing state get a
 * 400 and are otherwise ignored: they cannot cancel the pending login (any
 * local process or web page that finds the port could send one), and a
 * forged code is never accepted without the state.
 */
function listen(
	state: string,
	issuer: string,
): Promise<{ server: Server; port: number; callback: Promise<Callback> }> {
	return new Promise((resolveListen, rejectListen) => {
		let settle: {
			resolve: (c: Callback) => void;
			reject: (e: AuthError) => void;
		};
		const callback = new Promise<Callback>((resolve, reject) => {
			settle = { resolve, reject };
		});
		// Avoid an unhandled rejection when nobody awaits the callback yet.
		callback.catch(() => {});
		let done = false;
		const server = createServer((req, res) => {
			const respond = (status: number, body: string) => {
				if (res.headersSent) return;
				res.writeHead(status, {
					"content-type": "text/html; charset=utf-8",
					"cache-control": "no-store",
					"referrer-policy": "no-referrer",
					"content-security-policy": "default-src 'none'",
					connection: "close",
				});
				res.end(body);
			};
			const url = new URL(req.url ?? "/", "http://127.0.0.1");
			if (req.method !== "GET" || url.pathname !== CALLBACK_PATH || done) {
				respond(404, PAGE_STRAY);
				return;
			}
			const q = url.searchParams;
			const gotState = q.get("state") ?? "";
			if (!sameSecret(gotState, state)) {
				// Stray or forged: refused, the pending login keeps waiting.
				respond(400, PAGE_STRAY);
				return;
			}
			done = true;
			const iss = q.get("iss");
			if (iss !== null && iss !== issuer) {
				respond(400, PAGE_FAIL);
				settle.reject(new AuthError("issuer_mismatch"));
				return;
			}
			const error = q.get("error");
			const code = q.get("code");
			if (error !== null || code === null || code.length === 0) {
				respond(400, PAGE_FAIL);
				settle.reject(
					new AuthError(
						"authorization_denied",
						error ? error.replace(/[^a-z_]/g, "").slice(0, 64) : "no code",
					),
				);
				return;
			}
			if (code.length > 2048) {
				respond(400, PAGE_FAIL);
				settle.reject(new AuthError("authorization_denied", "bad code"));
				return;
			}
			let finished = false;
			settle.resolve({
				code,
				finish(ok) {
					if (finished) return;
					finished = true;
					respond(ok ? 200 : 400, ok ? PAGE_OK : PAGE_FAIL);
				},
			});
		});
		server.on("error", (e) => rejectListen(e));
		server.listen(0, "127.0.0.1", () => {
			const port = (server.address() as AddressInfo).port;
			resolveListen({ server, port, callback });
		});
	});
}

/**
 * Stops accepting connections. Answered requests close their sockets
 * (`connection: close`); a stray connection that never completes a request
 * is cut after a short delay.
 */
function closeServer(server: Server): void {
	server.close();
	const s = server as {
		closeIdleConnections?: () => void;
		closeAllConnections?: () => void;
	};
	s.closeIdleConnections?.();
	const t = setTimeout(() => s.closeAllConnections?.(), 1000);
	(t as { unref?: () => void }).unref?.();
}

/**
 * Starts a login. Resolves once the loopback listener is ready, with the URL
 * to open; `result` settles when the login finished. Refuses a login into
 * another account than the one this device is registered with
 * (`account_mismatch`).
 */
export async function startLogin(options: LoginOptions): Promise<LoginHandle> {
	const { store } = options;
	if (
		options.deviceId !== undefined &&
		!DEVICE_ID_PATTERN.test(options.deviceId)
	) {
		throw new TypeError("startLogin: invalid deviceId");
	}
	const now = options.now ?? Date.now;
	const existing = readAccount(store.db);
	const serverInput = options.serverUrl ?? existing?.serverUrl;
	if (!serverInput) throw new AuthError("not_configured");
	const serverUrl = configureServer(store, serverInput, now());
	const fetchOpts: FetchOptions = {
		...(options.fetch ? { fetch: options.fetch } : {}),
	};
	const discovery = await discoverServer(serverUrl, fetchOpts);
	const clientId = options.clientId ?? DEFAULT_CLIENT_ID;
	const pkce = createPkce();
	const state = randomBytes(24).toString("base64url");
	const { server, port, callback } = await listen(state, discovery.issuer);
	const redirectUri = `http://127.0.0.1:${port}${CALLBACK_PATH}`;
	const auth = new URL(discovery.authorizationEndpoint);
	auth.searchParams.set("response_type", "code");
	auth.searchParams.set("client_id", clientId);
	auth.searchParams.set("redirect_uri", redirectUri);
	auth.searchParams.set("code_challenge", pkce.challenge);
	auth.searchParams.set("code_challenge_method", "S256");
	auth.searchParams.set("state", state);
	if (options.deviceId !== undefined) {
		auth.searchParams.set(DEVICE_ID_PARAM, options.deviceId);
	}

	let cancel: (e: AuthError) => void = () => {};
	const stopped = new Promise<never>((_, reject) => {
		cancel = reject;
	});
	stopped.catch(() => {});
	const timer = setTimeout(
		() => cancel(new AuthError("login_timeout")),
		options.timeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS,
	);
	(timer as { unref?: () => void }).unref?.();

	const result = (async (): Promise<LoginResult> => {
		let received: Callback | undefined;
		try {
			received = await Promise.race([callback, stopped]);
			const { code } = received;
			// No new connections; the browser's request stays open for the answer.
			server.close();
			const tokens = await Promise.race([
				requestToken(
					discovery.tokenEndpoint,
					{
						grant_type: "authorization_code",
						client_id: clientId,
						code,
						redirect_uri: redirectUri,
						code_verifier: pkce.verifier,
					},
					fetchOpts,
				),
				stopped,
			]);
			const { sub } = readJwtClaims(tokens.accessToken);
			const obtainedAt = now();
			const stored = store.db.transaction((tx) => {
				const a = readAccount(tx);
				if (!a || a.serverUrl !== serverUrl) {
					throw new AuthError(
						"server_change_refused",
						"the server changed during login",
					);
				}
				if (a.accountId !== "" && a.accountId !== sub) {
					if (a.deviceRegisteredAt !== null) {
						throw new AuthError("account_mismatch");
					}
				}
				tx.prepare(
					"UPDATE account SET account_id = ?, client_id = ?, issuer = ?, authorization_endpoint = ?, token_endpoint = ? WHERE singleton = 1",
				).run(
					sub,
					clientId,
					discovery.issuer,
					discovery.authorizationEndpoint,
					discovery.tokenEndpoint,
				);
				writeTokens(tx, {
					accessToken: tokens.accessToken,
					refreshToken: tokens.refreshToken,
					expiresAt: obtainedAt + tokens.expiresInMs,
					obtainedAt,
				});
				return {
					accountId: sub,
					serverUrl,
					firstLogin: a.accountId === "",
				};
			});
			received.finish(true);
			return stored;
		} finally {
			// Failed (or cancelled) after the browser came back: say so there.
			received?.finish(false);
			clearTimeout(timer);
			closeServer(server);
		}
	})();
	result.catch(() => {});

	return {
		authorizationUrl: auth.href,
		redirectUri,
		result,
		cancel: () => cancel(new AuthError("login_cancelled")),
	};
}
