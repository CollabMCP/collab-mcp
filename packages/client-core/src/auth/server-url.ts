// Which server a first login uses when the user does not name one.
//
// The official server URL is compiled in: `bun run build:binary` replaces
// COLLAB_OFFICIAL_SERVER_URL with the value of the env var of the same name at
// build time (empty when unset). From source (bun run, tests, Node) it is not
// defined and the default is empty, so login needs an explicit server.

import { normalizeServerUrl } from "./account.ts";

declare const COLLAB_OFFICIAL_SERVER_URL: string | undefined;

/** Build-time define name and env var (see officialServerUrlDefine). */
export const OFFICIAL_SERVER_URL_DEFINE = "COLLAB_OFFICIAL_SERVER_URL";

/** The server compiled into this build; "" when there is none. */
export const OFFICIAL_SERVER_URL: string =
	typeof COLLAB_OFFICIAL_SERVER_URL === "string"
		? COLLAB_OFFICIAL_SERVER_URL
		: "";

/** Env var naming the login server (overrides the compiled default). */
export const SERVER_URL_ENV = "COLLAB_SERVER_URL";

export type ServerUrlSource = "argument" | "env" | "official";

export interface ResolvedServerUrl {
	url: string;
	source: ServerUrlSource;
}

/**
 * The login server: explicit argument, then env, then the compiled default.
 * Blank values count as unset. Undefined when none is set; a set value that is
 * not a valid server URL throws AuthError `invalid_server_url`.
 */
export function resolveServerUrl(options: {
	explicit?: string | undefined;
	env?: string | undefined;
	official?: string;
}): ResolvedServerUrl | undefined {
	const candidates: [string | undefined, ServerUrlSource][] = [
		[options.explicit, "argument"],
		[options.env, "env"],
		[options.official ?? OFFICIAL_SERVER_URL, "official"],
	];
	for (const [value, source] of candidates) {
		const v = value?.trim();
		if (v) return { url: normalizeServerUrl(v), source };
	}
	return undefined;
}

/**
 * The `define` for Bun.build that compiles `value` in as the official server
 * URL, validated like a user-supplied one (throws AuthError
 * `invalid_server_url`). Blank or unset compiles in "" (no default).
 */
export function officialServerUrlDefine(
	value: string | undefined,
): Record<string, string> {
	const v = value?.trim();
	return {
		[OFFICIAL_SERVER_URL_DEFINE]: JSON.stringify(
			v ? normalizeServerUrl(v) : "",
		),
	};
}
