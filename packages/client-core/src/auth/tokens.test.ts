import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore, type Store } from "../store/store.ts";
import {
	configureServer,
	normalizeServerUrl,
	readAccount,
	writeTokens,
} from "./account.ts";
import { AuthError } from "./errors.ts";
import { createPkce } from "./login.ts";
import {
	createTokenManager,
	needsRefresh,
	readJwtClaims,
	requestToken,
} from "./tokens.ts";

let root: string;
let stores: Store[] = [];
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "collab-tokens-"));
});
afterEach(() => {
	for (const s of stores) s.close();
	stores = [];
	rmSync(root, { recursive: true, force: true });
});

async function store(): Promise<Store> {
	const s = await openStore({ dataDir: join(root, "d") });
	stores.push(s);
	return s;
}

function jwt(sub: string): string {
	const b = (o: unknown) =>
		Buffer.from(JSON.stringify(o)).toString("base64url");
	return `${b({ alg: "EdDSA" })}.${b({ sub, exp: 1 })}.sig`;
}

async function loggedIn(s: Store, expiresAt: number) {
	configureServer(s, "http://127.0.0.1:1");
	s.db.transaction((tx) => {
		tx.prepare(
			"UPDATE account SET account_id = 'a1', client_id = 'c', token_endpoint = 'http://127.0.0.1:1/auth/token'",
		).run();
		writeTokens(tx, {
			accessToken: "old",
			refreshToken: "r0",
			expiresAt,
			obtainedAt: expiresAt - 900_000,
		});
	});
}

/** Token endpoint stub: rotates r<n> -> r<n+1>; a reused token revokes everything. */
function tokenServer(delayMs = 0) {
	let current = "r0";
	let revoked = false;
	const calls: string[] = [];
	const f = (async (_url: unknown, init?: RequestInit) => {
		const form = new URLSearchParams(String(init?.body));
		const rt = form.get("refresh_token") ?? "";
		calls.push(rt);
		await new Promise((r) => setTimeout(r, delayMs));
		if (revoked || rt !== current) {
			revoked = true;
			return Response.json({ error: "invalid_grant" }, { status: 400 });
		}
		const n = Number(current.slice(1)) + 1;
		current = `r${n}`;
		return Response.json({
			access_token: `at${n}`,
			refresh_token: current,
			token_type: "Bearer",
			expires_in: 900,
		});
	}) as unknown as typeof fetch;
	return { fetch: f, calls, isRevoked: () => revoked };
}

describe("account", () => {
	test("server URL normalization", () => {
		expect(normalizeServerUrl("https://x.example/")).toBe("https://x.example");
		expect(normalizeServerUrl("http://127.0.0.1:8787")).toBe(
			"http://127.0.0.1:8787",
		);
		for (const bad of [
			"http://x.example",
			"ftp://x",
			"https://u:p@x",
			"https://x/?a=1",
			"nope",
		]) {
			expect(() => normalizeServerUrl(bad)).toThrow(AuthError);
		}
	});

	test("PKCE S256", () => {
		const p = createPkce();
		expect(p.verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(p.challenge).toBe(
			createHash("sha256").update(p.verifier).digest("base64url"),
		);
	});

	test("JWT claims", () => {
		expect(readJwtClaims(jwt("acct-1")).sub).toBe("acct-1");
		expect(() => readJwtClaims("x.y")).toThrow(AuthError);
		expect(() => readJwtClaims(jwt("bad sub!"))).toThrow(AuthError);
		const b = (o: unknown) =>
			Buffer.from(JSON.stringify(o)).toString("base64url");
		const withHandle = (handle: unknown) =>
			`${b({ alg: "EdDSA" })}.${b({ sub: "a", handle })}.sig`;
		expect(readJwtClaims(withHandle("alice")).handle).toBe("alice");
		expect(readJwtClaims(withHandle("Alice!")).handle).toBeUndefined();
		expect(readJwtClaims(withHandle(5)).handle).toBeUndefined();
	});
});

describe("token manager", () => {
	test("returns a valid token without refreshing", async () => {
		const s = await store();
		await loggedIn(s, Date.now() + 600_000);
		const srv = tokenServer();
		const m = createTokenManager({ store: s, fetch: srv.fetch });
		expect(await m.getAccessToken()).toBe("old");
		expect(srv.calls).toHaveLength(0);
	});

	test("concurrent processes refresh once (lease), all get the new token", async () => {
		const s1 = await store();
		const s2 = await store();
		await loggedIn(s1, Date.now() + 1000);
		const srv = tokenServer(100);
		const managers = [s1, s2, s1, s2].map((s) =>
			createTokenManager({ store: s, fetch: srv.fetch, waitIntervalMs: 10 }),
		);
		const tokens = await Promise.all(managers.map((m) => m.getAccessToken()));
		expect(new Set(tokens)).toEqual(new Set(["at1"]));
		expect(srv.calls).toEqual(["r0"]);
		expect(srv.isRevoked()).toBe(false);
		expect(readAccount(s1.db)).toMatchObject({
			refreshToken: "r1",
			accessToken: "at1",
		});
		expect(
			s1.db.prepare("SELECT refresh_lease_owner AS o FROM account").get()?.o,
		).toBeNull();
	});

	test("staleToken forces one refresh unless another process already replaced it", async () => {
		const s = await store();
		await loggedIn(s, Date.now() + 600_000);
		const srv = tokenServer();
		const m = createTokenManager({ store: s, fetch: srv.fetch });
		expect(await m.getAccessToken({ staleToken: "old" })).toBe("at1");
		expect(await m.getAccessToken({ staleToken: "old" })).toBe("at1");
		expect(srv.calls).toEqual(["r0"]);
	});

	test("invalid_grant: tokens dropped, login required", async () => {
		const s = await store();
		await loggedIn(s, Date.now());
		const f = (async () =>
			Response.json(
				{ error: "invalid_grant" },
				{ status: 400 },
			)) as unknown as typeof fetch;
		const m = createTokenManager({ store: s, fetch: f });
		await expect(m.getAccessToken()).rejects.toMatchObject({
			code: "login_required",
		});
		expect(readAccount(s.db)).toMatchObject({
			loginRequired: true,
			accessToken: "",
			refreshToken: null,
		});
		await expect(m.getAccessToken()).rejects.toMatchObject({
			code: "login_required",
		});
	});

	test("network errors keep the tokens and release the lease", async () => {
		const s = await store();
		await loggedIn(s, Date.now());
		const f = (async () => {
			throw new Error("ECONNREFUSED");
		}) as unknown as typeof fetch;
		const m = createTokenManager({ store: s, fetch: f });
		await expect(m.getAccessToken()).rejects.toMatchObject({
			code: "unavailable",
		});
		expect(readAccount(s.db)?.refreshToken).toBe("r0");
		expect(
			s.db.prepare("SELECT refresh_lease_owner AS o FROM account").get()?.o,
		).toBeNull();
	});

	test("a lost refresh response is retried once with the same token (server grace window)", async () => {
		const s = await store();
		await loggedIn(s, Date.now());
		const calls: string[] = [];
		let current = "r0";
		const grace = new Map<string, string>();
		let lose = true;
		const f = (async (_url: unknown, init?: RequestInit) => {
			const rt =
				new URLSearchParams(String(init?.body)).get("refresh_token") ?? "";
			calls.push(rt);
			let next = grace.get(rt);
			if (next === undefined) {
				if (rt !== current) {
					return Response.json({ error: "invalid_grant" }, { status: 400 });
				}
				next = `r${Number(current.slice(1)) + 1}`;
				grace.set(rt, next);
				current = next;
			}
			if (lose) {
				// Rotated on the server, but the answer never arrives.
				lose = false;
				throw new Error("ECONNRESET");
			}
			return Response.json({
				access_token: `at-${next}`,
				refresh_token: next,
				token_type: "Bearer",
				expires_in: 900,
			});
		}) as unknown as typeof fetch;
		const m = createTokenManager({ store: s, fetch: f });
		expect(await m.getAccessToken()).toBe("at-r1");
		expect(calls).toEqual(["r0", "r0"]);
		expect(readAccount(s.db)).toMatchObject({
			refreshToken: "r1",
			loginRequired: false,
		});
	});

	test("an expired lease of a crashed process is taken over", async () => {
		const s = await store();
		await loggedIn(s, Date.now());
		s.db
			.prepare(
				"UPDATE account SET refresh_lease_owner = 'dead', refresh_lease_until = ?",
			)
			.run(Date.now() - 1);
		const srv = tokenServer();
		const m = createTokenManager({ store: s, fetch: srv.fetch });
		expect(await m.getAccessToken()).toBe("at1");
	});

	test("malformed token responses are rejected", async () => {
		const bad = [
			{
				access_token: "a",
				refresh_token: "r",
				token_type: "mac",
				expires_in: 900,
			},
			{
				access_token: "a",
				refresh_token: "r",
				token_type: "Bearer",
				expires_in: 0,
			},
			{
				access_token: "a b",
				refresh_token: "r",
				token_type: "Bearer",
				expires_in: 900,
			},
			{ refresh_token: "r", token_type: "Bearer", expires_in: 900 },
		];
		for (const body of bad) {
			const f = (async () => Response.json(body)) as unknown as typeof fetch;
			await expect(
				requestToken(
					"http://127.0.0.1:1/t",
					{ grant_type: "refresh_token", client_id: "c", refresh_token: "r" },
					{ fetch: f },
				),
			).rejects.toMatchObject({ code: "token_exchange_failed" });
		}
	});

	test("needsRefresh uses min(60 s, half the lifetime)", () => {
		const base = {
			accessToken: "t",
			accessTokenExpiresAt: 10_000,
			accessTokenObtainedAt: 8_000,
		} as Parameters<typeof needsRefresh>[0];
		expect(needsRefresh(base, 8_500)).toBe(false);
		expect(needsRefresh(base, 9_000)).toBe(true);
	});
});
