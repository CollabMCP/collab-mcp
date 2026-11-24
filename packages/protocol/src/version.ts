import { z } from "zod";

/** Protocol version implemented by this package. */
export const PROTOCOL_VERSION = 1;
/** Versions this package can speak. */
export const SUPPORTED_PROTOCOL_VERSIONS: readonly number[] = [
	PROTOCOL_VERSION,
];

export const ProtocolVersion = z.int().min(1).max(65535);
export type ProtocolVersion = z.infer<typeof ProtocolVersion>;

/**
 * How long a receiver keeps the decoder for a protocol version after it stops
 * sending it: the maximum retention of any stored item (30 days).
 */
export const MAX_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Protocol versions an endpoint supports. Used in VersionHello (client and
 * server) and in the device directory (sender and recipient device).
 */
export const SupportedProtocolVersions = z
	.array(ProtocolVersion)
	.min(1)
	.max(32);
export type SupportedProtocolVersions = z.infer<
	typeof SupportedProtocolVersions
>;

/** Sent by both ends of a connection to announce the protocol versions they support. */
export const VersionHello = z.strictObject({
	versions: SupportedProtocolVersions,
});
export type VersionHello = z.infer<typeof VersionHello>;

export type VersionNegotiation =
	| { ok: true; version: number }
	| { ok: false; error: "unsupported_version" };

/**
 * Pick the highest version supported by both sides: client and server, or a
 * sender and a recipient device (versions from the device directory). Pure;
 * input order is irrelevant.
 */
export function negotiateVersion(
	local: readonly number[],
	remote: readonly number[],
): VersionNegotiation {
	const remoteSet = new Set(remote);
	let best = -1;
	for (const v of local) {
		if (Number.isInteger(v) && v >= 1 && remoteSet.has(v) && v > best) best = v;
	}
	return best === -1
		? { ok: false, error: "unsupported_version" }
		: { ok: true, version: best };
}
