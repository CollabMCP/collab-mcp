// Server discovery: GET /.well-known/collab-server (spec/control-plane.md 1).

import { isSecureUrl, normalizeServerUrl } from "./account.ts";
import { AuthError } from "./errors.ts";

export const DISCOVERY_PATH = "/.well-known/collab-server";
export const DEFAULT_HTTP_TIMEOUT_MS = 15_000;
const MAX_DISCOVERY_BYTES = 64 * 1024;

export interface ServerDiscovery {
	/** Normalized base URL the document was fetched from. */
	serverUrl: string;
	protocolVersions: number[];
	issuer: string;
	authorizationEndpoint: string;
	tokenEndpoint: string;
	jwksUri: string;
	/** Token revocation (RFC 7009) for logout; absent when not offered. */
	revocationEndpoint?: string;
	/** Informational only. */
	controlPlaneMode: string;
}

export interface FetchOptions {
	/** Injected fetch (tests); defaults to the global fetch. */
	fetch?: typeof fetch;
	timeoutMs?: number;
}

/** Reads a response body as text, refusing bodies over `max` bytes. */
export async function readLimited(res: Response, max: number): Promise<string> {
	const declared = Number(res.headers.get("content-length") ?? "0");
	if (declared > max) throw new Error("response too large");
	const buf = new Uint8Array(await res.arrayBuffer());
	if (buf.length > max) throw new Error("response too large");
	return new TextDecoder("utf-8", { fatal: true }).decode(buf);
}

function endpoint(value: unknown, name: string): string {
	if (typeof value !== "string" || value.length > 2048 || !isSecureUrl(value)) {
		throw new AuthError("discovery_failed", `invalid ${name}`);
	}
	return value;
}

/** Fetches and validates the discovery document. Endpoints must be https (http only on loopback). */
export async function discoverServer(
	serverUrl: string,
	options: FetchOptions = {},
): Promise<ServerDiscovery> {
	const base = normalizeServerUrl(serverUrl);
	const doFetch = options.fetch ?? fetch;
	let body: unknown;
	try {
		const res = await doFetch(`${base}${DISCOVERY_PATH}`, {
			headers: { accept: "application/json" },
			redirect: "error",
			signal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS),
		});
		if (!res.ok) {
			throw new AuthError("discovery_failed", `status ${res.status}`);
		}
		body = JSON.parse(await readLimited(res, MAX_DISCOVERY_BYTES));
	} catch (error) {
		if (error instanceof AuthError) throw error;
		throw new AuthError("discovery_failed", errorText(error));
	}
	if (body === null || typeof body !== "object" || Array.isArray(body)) {
		throw new AuthError("discovery_failed", "not an object");
	}
	const doc = body as Record<string, unknown>;
	const versions = doc.protocolVersions;
	if (
		!Array.isArray(versions) ||
		versions.length === 0 ||
		versions.length > 32 ||
		!versions.every((v) => Number.isSafeInteger(v) && v >= 1 && v <= 65535)
	) {
		throw new AuthError("discovery_failed", "invalid protocolVersions");
	}
	if (
		typeof doc.issuer !== "string" ||
		doc.issuer.length === 0 ||
		doc.issuer.length > 2048
	) {
		throw new AuthError("discovery_failed", "invalid issuer");
	}
	// Optional: an invalid value is ignored (logout then only forgets locally).
	let revocationEndpoint: string | undefined;
	if (doc.revocationEndpoint !== undefined) {
		try {
			revocationEndpoint = endpoint(
				doc.revocationEndpoint,
				"revocationEndpoint",
			);
		} catch {
			revocationEndpoint = undefined;
		}
	}
	return {
		serverUrl: base,
		protocolVersions: versions as number[],
		issuer: doc.issuer,
		authorizationEndpoint: endpoint(
			doc.authorizationEndpoint,
			"authorizationEndpoint",
		),
		tokenEndpoint: endpoint(doc.tokenEndpoint, "tokenEndpoint"),
		jwksUri: endpoint(doc.jwksUri, "jwksUri"),
		...(revocationEndpoint !== undefined ? { revocationEndpoint } : {}),
		controlPlaneMode:
			typeof doc.controlPlaneMode === "string"
				? doc.controlPlaneMode.slice(0, 32)
				: "",
	};
}

/** Short, single-line description of an error (never includes response bodies). */
export function errorText(error: unknown): string {
	const text =
		error instanceof Error ? `${error.name}: ${error.message}` : String(error);
	return text.replace(/[^\x20-\x7e]/g, " ").slice(0, 200);
}
