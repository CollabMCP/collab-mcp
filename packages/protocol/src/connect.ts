// Connect windows v1: connect codes, PAKE input encodings and the cw_* WebSocket
// frames. Normative description: spec/connect.md. PAKE: spec/pake.md.
import {
	CONFIRMATION_TAG_LENGTH,
	CONNECT_SECRET_DIGITS,
	CPACE_LIMITS,
	constantTimeEqual,
	deviceIdFromSigningKey,
	randomBytes,
} from "@collabmcp/crypto";
import { z } from "zod";
import { type CborValue, decodeCanonical, encodeCanonical } from "./cbor.ts";
import { DeviceId, UuidV7 } from "./ids.ts";
import { longText, utf8ByteLength } from "./text.ts";
import {
	base64UrlDecode,
	DeviceDisplayName,
	PUBLIC_KEY_BYTES,
} from "./transport.ts";

// ---- constants ----

/** Domain label of the CPace session id (sid). */
export const CONNECT_SID_DOMAIN = "collab-mcp/v1/connect-sid";
/** Domain label of the CPace channel identifier (CI). */
export const CONNECT_CI_DOMAIN = "collab-mcp/v1/connect-ci";
/** Domain label of the CPace associated data (AD) of each device. */
export const CONNECT_AD_DOMAIN = "collab-mcp/v1/connect-ad";
/** CI label of a group connect window (spec/groups.md, "Joining"). */
export const GROUP_CONNECT_CI_DOMAIN = "collab-mcp/v1/group-connect-ci";
/** AAD label of the sealed data of a group connect window. */
export const GROUP_CONNECT_DATA_DOMAIN = "collab-mcp/v1/group-connect-data";
/** Largest sealed data of a group connect window (one key package, or the invite). */
export const MAX_CONNECT_DATA_BYTES = 32 * 1024;

export const CONNECT_NAME_MAX_LENGTH = 32;
/**
 * Number of routing digits (`name#RR`). The single source of the code format:
 * every pattern below is derived from it, so it can be raised later.
 */
export const CONNECT_ROUTING_DIGITS = 2;
export { CONNECT_SECRET_DIGITS };

/** Name part of a connect code: lowercase ASCII letters, digits, '.', '_', '-'. */
export const CONNECT_NAME_PATTERN = /^[a-z0-9._-]{1,32}$/;
/** Routing part of a connect code (server-visible): `name#RR`. */
export const ROUTING_CODE_PATTERN = new RegExp(
	`^[a-z0-9._-]{1,32}#[0-9]{${CONNECT_ROUTING_DIGITS}}$`,
);

/** CPace wire message lv_cat(Y, AD): 1 + 32 + 1..2 + AD (1..4096) bytes. */
export const MIN_CONNECT_PAKE_MESSAGE_BYTES = 1 + 32 + 1 + 1;
export const MAX_CONNECT_PAKE_MESSAGE_BYTES =
	1 + 32 + 2 + CPACE_LIMITS.maxAdLength;

/** Window lifetime while open (server default; configurable). */
export const CONNECT_WINDOW_TTL_MS = 10 * 60_000;
/** Key exchange phase: from the join until the owner received tagA (cw_confirmed). */
export const CONNECT_EXCHANGE_TIMEOUT_MS = 60_000;
/** Confirmation phase: from cw_confirmed until both users accepted. */
export const CONNECT_CONFIRM_TIMEOUT_MS = 5 * 60_000;
/** Upper bound of a whole run after the join (both phases). */
export const CONNECT_RUN_TIMEOUT_MS =
	CONNECT_EXCHANGE_TIMEOUT_MS + CONNECT_CONFIRM_TIMEOUT_MS;

/** Maximum UTF-8 bytes of `cw_failed.message` (and of hook reasons in error frames). */
export const CONNECT_MESSAGE_MAX_BYTES = 200;

// ---- connect codes ----

/**
 * Letters that do not decompose under NFKD, folded to ASCII (input is
 * lowercased first). Everything else outside the name alphabet is removed.
 */
const TRANSLITERATION: Readonly<Record<string, string>> = Object.freeze({
	"\u00df": "ss", // sharp s
	"\u00e6": "ae", // ae ligature
	"\u0153": "oe", // oe ligature
	"\u00f8": "o", // o with stroke
	"\u0142": "l", // l with stroke
	"\u0111": "d", // d with stroke
	"\u00f0": "d", // eth
	"\u00fe": "th", // thorn
	"\u0131": "i", // dotless i
	"\u0127": "h", // h with stroke
	"\u0167": "t", // t with stroke
	"\u0138": "q", // kra
	"\u014b": "n", // eng
});
const TRANSLITERATION_PATTERN = new RegExp(
	`[${Object.keys(TRANSLITERATION).join("")}]`,
	"gu",
);

/**
 * Fold text towards the name alphabet without dropping anything: NFKD,
 * lowercase, combining marks removed, the transliteration table applied, NFC.
 * `Juergen` with u-umlaut -> `jurgen`, full-width `BOB` -> `bob`.
 */
export function foldConnectText(input: string): string {
	return input
		.normalize("NFKD")
		.toLowerCase()
		.replace(/\p{M}/gu, "")
		.replace(TRANSLITERATION_PATTERN, (c) => TRANSLITERATION[c] ?? c)
		.normalize("NFC");
}

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

/**
 * Fallback name for a display name with no usable letters: "d" plus the first
 * 20 bits of the device id in lowercase base32 (e.g. `dk3qa`). Derived from the
 * device, so such devices do not all share one namespace.
 */
export function fallbackConnectName(deviceId: string): string {
	const bytes = DeviceId.safeParse(deviceId).success
		? base64UrlDecode(deviceId)
		: undefined;
	if (bytes === undefined || bytes.length < 3) {
		throw new RangeError("invalid device id");
	}
	const bits =
		((bytes[0] as number) << 16) |
		((bytes[1] as number) << 8) |
		(bytes[2] as number);
	let out = "d";
	for (let i = 0; i < 4; i++) out += BASE32[(bits >> (19 - 5 * i)) & 31];
	return out;
}

const trimPunctuation = (s: string) => s.replace(/^[._-]+|[._-]+$/g, "");

/**
 * Derive the name part of connect codes from a display name: foldConnectText,
 * every character outside [a-z0-9._-] removed, leading and trailing '.', '_',
 * '-' removed, cut to 32 characters. An empty result becomes
 * fallbackConnectName(deviceId).
 */
export function connectNameFromDisplayName(
	displayName: string,
	deviceId: string,
): string {
	const name = trimPunctuation(
		trimPunctuation(
			foldConnectText(displayName).replace(/[^a-z0-9._-]/g, ""),
		).slice(0, CONNECT_NAME_MAX_LENGTH),
	);
	return name.length > 0 ? name : fallbackConnectName(deviceId);
}

/**
 * Normalize typed input for code parsing: foldConnectText, all whitespace
 * removed. Does not drop other characters (a typo must not silently match).
 */
function normalizeTyped(input: string): string {
	return foldConnectText(input).replace(/\s+/gu, "");
}

/** Canonical routing code from loosely typed input (`Bob # 25` -> `bob#25`), or undefined. */
export function normalizeRoutingCode(input: string): string | undefined {
	if (typeof input !== "string" || input.length > 256) return undefined;
	const code = normalizeTyped(input);
	return ROUTING_CODE_PATTERN.test(code) ? code : undefined;
}

export interface ConnectCode {
	/** Name part, e.g. "bob". */
	name: string;
	/** Routing part sent to the server, e.g. "bob#25". */
	routingCode: string;
	/** The 4 secret digits; never sent to the server in any form. */
	secret: string;
}

const CODE_PATTERN = new RegExp(
	`^([a-z0-9._-]{1,32})#([0-9]{${CONNECT_ROUTING_DIGITS}})-?([0-9]{${CONNECT_SECRET_DIGITS}})$`,
);
const SECRET_PATTERN = new RegExp(`^[0-9]{${CONNECT_SECRET_DIGITS}}$`);

/**
 * Parse a full connect code `name#RR-SSSS` typed by a user. Tolerant of case,
 * spaces, accents (folded as in names) and a missing dash; strict otherwise.
 * Undefined if it does not parse.
 */
export function parseConnectCode(input: string): ConnectCode | undefined {
	if (typeof input !== "string" || input.length > 256) return undefined;
	const m = CODE_PATTERN.exec(normalizeTyped(input));
	if (m === null) return undefined;
	const [, name, routing, secret] = m as unknown as [
		string,
		string,
		string,
		string,
	];
	return { name, routingCode: `${name}#${routing}`, secret };
}

/** Display form `name#RR-SSSS`. */
export function formatConnectCode(code: {
	routingCode: string;
	secret: string;
}): string {
	if (
		!ROUTING_CODE_PATTERN.test(code.routingCode) ||
		!SECRET_PATTERN.test(code.secret)
	) {
		throw new RangeError("invalid connect code parts");
	}
	return `${code.routingCode}-${code.secret}`;
}

/**
 * Make a free-text reason (e.g. from a control plane hook) safe for
 * `cw_failed.message` and error frames: control, format and separator
 * characters and lone surrogates become spaces, runs of spaces collapse,
 * the result is trimmed and cut to `maxBytes` UTF-8 bytes on a code point
 * boundary. May return an empty string.
 */
export function sanitizeConnectMessage(
	text: string,
	maxBytes = CONNECT_MESSAGE_MAX_BYTES,
): string {
	if (typeof text !== "string") return "";
	const cleaned = text
		.slice(0, maxBytes * 4)
		.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/gu, " ")
		.replace(/\s+/gu, " ")
		.trim();
	let out = "";
	let bytes = 0;
	for (const ch of cleaned) {
		const n = utf8ByteLength(ch);
		if (bytes + n > maxBytes) break;
		out += ch;
		bytes += n;
	}
	return out.trimEnd();
}

/** Uniform random decimal digits (rejection sampling over bytes). */
export function randomDigits(
	count: number,
	random: (n: number) => Uint8Array = randomBytes,
): string {
	let out = "";
	while (out.length < count) {
		for (const b of random(count * 2)) {
			if (b < 250 && out.length < count) out += String(b % 10);
		}
	}
	return out;
}

/** Fresh code for a name (normalized with connectNameFromDisplayName first if needed). */
export function generateConnectCode(
	name: string,
	random: (n: number) => Uint8Array = randomBytes,
): ConnectCode {
	if (!CONNECT_NAME_PATTERN.test(name)) {
		throw new RangeError("invalid connect name");
	}
	return {
		name,
		routingCode: `${name}#${randomDigits(CONNECT_ROUTING_DIGITS, random)}`,
		secret: randomDigits(CONNECT_SECRET_DIGITS, random),
	};
}

// ---- PAKE inputs ----

/** sid = CBOR ["collab-mcp/v1/connect-sid", windowId]. */
export function connectSid(windowId: string): Uint8Array {
	if (!UuidV7.safeParse(windowId).success) {
		throw new RangeError("invalid window id");
	}
	return encodeCanonical([CONNECT_SID_DOMAIN, windowId]);
}

/** CI = CBOR ["collab-mcp/v1/connect-ci", routingCode, initiatorDeviceId, responderDeviceId]. */
export function connectCi(
	routingCode: string,
	initiatorDeviceId: string,
	responderDeviceId: string,
): Uint8Array {
	if (
		!ROUTING_CODE_PATTERN.test(routingCode) ||
		!DeviceId.safeParse(initiatorDeviceId).success ||
		!DeviceId.safeParse(responderDeviceId).success
	) {
		throw new RangeError("invalid connect ci input");
	}
	return encodeCanonical([
		CONNECT_CI_DOMAIN,
		routingCode,
		initiatorDeviceId,
		responderDeviceId,
	]);
}

/**
 * CI of a group connect window: CBOR ["collab-mcp/v1/group-connect-ci",
 * routingCode, initiatorDeviceId, responderDeviceId, groupId]. A server that
 * lies about the group makes the two CI values differ and the run fail.
 */
export function groupConnectCi(
	routingCode: string,
	initiatorDeviceId: string,
	responderDeviceId: string,
	groupId: string,
): Uint8Array {
	if (
		!ROUTING_CODE_PATTERN.test(routingCode) ||
		!DeviceId.safeParse(initiatorDeviceId).success ||
		!DeviceId.safeParse(responderDeviceId).success ||
		!UuidV7.safeParse(groupId).success
	) {
		throw new RangeError("invalid group connect ci input");
	}
	return encodeCanonical([
		GROUP_CONNECT_CI_DOMAIN,
		routingCode,
		initiatorDeviceId,
		responderDeviceId,
		groupId,
	]);
}

/**
 * AAD of the data sealed in a group connect window (HPKE Auth between the two
 * devices the PAKE verified): CBOR ["collab-mcp/v1/group-connect-data",
 * windowId, groupId, direction] with direction "owner" (owner to typer) or
 * "typer".
 */
export function groupConnectDataAad(
	windowId: string,
	groupId: string,
	direction: "owner" | "typer",
): Uint8Array {
	if (
		!UuidV7.safeParse(windowId).success ||
		!UuidV7.safeParse(groupId).success
	) {
		throw new RangeError("invalid group connect data input");
	}
	return encodeCanonical([
		GROUP_CONNECT_DATA_DOMAIN,
		windowId,
		groupId,
		direction,
	]);
}

/** A device's identity as carried in its CPace AD. */
export interface ConnectAd {
	deviceId: string;
	signingPublicKey: Uint8Array;
	encryptionPublicKey: Uint8Array;
	displayName: string;
}

const ConnectAdFields = z.strictObject({
	deviceId: DeviceId,
	signingPublicKey: z
		.instanceof(Uint8Array)
		.refine((b) => b.length === PUBLIC_KEY_BYTES),
	encryptionPublicKey: z
		.instanceof(Uint8Array)
		.refine((b) => b.length === PUBLIC_KEY_BYTES),
	displayName: DeviceDisplayName,
});

function checkAd(ad: ConnectAd): ConnectAd | undefined {
	const parsed = ConnectAdFields.safeParse(ad);
	if (!parsed.success) return undefined;
	if (deviceIdFromSigningKey(ad.signingPublicKey) !== ad.deviceId) {
		return undefined;
	}
	return parsed.data;
}

/**
 * AD = CBOR ["collab-mcp/v1/connect-ad", deviceId, signingPublicKey,
 * encryptionPublicKey, displayName]. Throws RangeError for invalid input
 * (including a device id not derived from the signing key).
 */
export function encodeConnectAd(ad: ConnectAd): Uint8Array {
	const valid = checkAd(ad);
	if (valid === undefined) throw new RangeError("invalid connect ad");
	return encodeCanonical([
		CONNECT_AD_DOMAIN,
		valid.deviceId,
		valid.signingPublicKey,
		valid.encryptionPublicKey,
		valid.displayName,
	]);
}

/** Strict parse of an AD: canonical CBOR, exact shape, valid fields, id derived from the key. */
export function parseConnectAd(bytes: Uint8Array): ConnectAd | undefined {
	if (
		!(bytes instanceof Uint8Array) ||
		bytes.length < 1 ||
		bytes.length > CPACE_LIMITS.maxAdLength
	) {
		return undefined;
	}
	let value: CborValue;
	try {
		value = decodeCanonical(bytes, { maxItems: 8 });
	} catch {
		return undefined;
	}
	if (!Array.isArray(value) || value.length !== 5) return undefined;
	const [domain, deviceId, signingPublicKey, encryptionPublicKey, displayName] =
		value;
	if (domain !== CONNECT_AD_DOMAIN) return undefined;
	return checkAd({
		deviceId: deviceId as string,
		signingPublicKey: signingPublicKey as Uint8Array,
		encryptionPublicKey: encryptionPublicKey as Uint8Array,
		displayName: displayName as string,
	});
}

export type PeerAdCheck =
	| { ok: true; peer: ConnectAd }
	| { ok: false; reason: "malformed" | "own_ad" | "wrong_device" };

/**
 * Check the peer AD returned by a successful CPace run: strict parse, not equal
 * to the own AD and not the own device, and the device id the run was bound to
 * (the peer device id in CI). Any failure must abort the window as a possible
 * interception. Throws RangeError if `ownAd` itself does not parse (a local
 * programming error, not a peer failure).
 */
export function checkPeerConnectAd(
	peerAd: Uint8Array,
	ownAd: Uint8Array,
	expectedPeerDeviceId: string,
): PeerAdCheck {
	const peer = parseConnectAd(peerAd);
	if (peer === undefined) return { ok: false, reason: "malformed" };
	const own = parseConnectAd(ownAd);
	// The own AD comes from encodeConnectAd: a parse failure is a local bug.
	if (own === undefined) throw new RangeError("invalid own connect ad");
	if (
		(peerAd.length === ownAd.length && constantTimeEqual(peerAd, ownAd)) ||
		peer.deviceId === own.deviceId
	) {
		return { ok: false, reason: "own_ad" };
	}
	if (peer.deviceId !== expectedPeerDeviceId) {
		return { ok: false, reason: "wrong_device" };
	}
	return { ok: true, peer };
}

// ---- frames ----

const Bytes = (min: number, max: number) =>
	z.instanceof(Uint8Array).refine((b) => b.length >= min && b.length <= max, {
		message: `must be ${min}..${max} bytes`,
	});

export const RoutingCode = z
	.string()
	.max(64)
	.regex(ROUTING_CODE_PATTERN, "invalid routing code");
export const WindowId = UuidV7;
/**
 * Server-attested account handle (`handle@server`, control-plane.md "Handles"):
 * [a-z0-9._-]{1,32}. Not verified by the PAKE: the server vouches for it.
 */
export const AccountHandle = z
	.string()
	.regex(/^[a-z0-9._-]{1,32}$/, "invalid handle");
/**
 * Host (and port, if not default) of the server's public URL, lowercase, e.g.
 * `collab.example` or `127.0.0.1:8787`.
 */
export const ServerHost = z
	.string()
	.max(261)
	.regex(
		/^(\[[0-9a-f:.]{2,45}\]|[a-z0-9.-]{1,253})(:[0-9]{1,5})?$/,
		"invalid server host",
	);
const PakeMessage = Bytes(
	MIN_CONNECT_PAKE_MESSAGE_BYTES,
	MAX_CONNECT_PAKE_MESSAGE_BYTES,
);
const ConfirmationTag = Bytes(CONFIRMATION_TAG_LENGTH, CONFIRMATION_TAG_LENGTH);

/** Reasons a client may give in cw_abort. */
export const CONNECT_ABORT_REASONS = [
	"possible_interception",
	"cancelled",
] as const;
export const ConnectAbortReason = z.enum(CONNECT_ABORT_REASONS);
export type ConnectAbortReason = z.infer<typeof ConnectAbortReason>;

/** Reasons in cw_failed. */
export const CONNECT_FAILURE_REASONS = [
	"possible_interception",
	"cancelled",
	"rejected",
	"timeout",
	"disconnected",
	"protocol_error",
	"denied",
	"expired",
] as const;
export const ConnectFailureReason = z.enum(CONNECT_FAILURE_REASONS);
export type ConnectFailureReason = z.infer<typeof ConnectFailureReason>;

// client -> server

export const CwOpenFrame = z.strictObject({
	t: z.literal("cw_open"),
	routingCode: RoutingCode,
	/** A group connect window: the joiner joins this group, no contact is made. */
	groupId: UuidV7.optional(),
});
export type CwOpenFrame = z.infer<typeof CwOpenFrame>;

export const CwJoinFrame = z.strictObject({
	t: z.literal("cw_join"),
	routingCode: RoutingCode,
});
export type CwJoinFrame = z.infer<typeof CwJoinFrame>;

export const CwStartFrame = z.strictObject({
	t: z.literal("cw_start"),
	windowId: WindowId,
	msgA: PakeMessage,
});
export type CwStartFrame = z.infer<typeof CwStartFrame>;

export const CwRespondFrame = z.strictObject({
	t: z.literal("cw_respond"),
	windowId: WindowId,
	msgB: PakeMessage,
	tagB: ConfirmationTag,
});
export type CwRespondFrame = z.infer<typeof CwRespondFrame>;

export const CwConfirmFrame = z.strictObject({
	t: z.literal("cw_confirm"),
	windowId: WindowId,
	tagA: ConfirmationTag,
});
export type CwConfirmFrame = z.infer<typeof CwConfirmFrame>;

/**
 * Data of a group connect window, after key confirmation, once per direction:
 * `enc || ciphertext` of HPKE Auth from this device to the peer's device keys
 * from the verified AD, AAD `groupConnectDataAad`. The owner sends the
 * invitation (group name, person id), the typer its key package. The server
 * relays it unread.
 */
export const CwDataFrame = z.strictObject({
	t: z.literal("cw_data"),
	windowId: WindowId,
	data: Bytes(1, MAX_CONNECT_DATA_BYTES),
});
export type CwDataFrame = z.infer<typeof CwDataFrame>;

export const CwAcceptFrame = z.strictObject({
	t: z.literal("cw_accept"),
	windowId: WindowId,
});
export type CwAcceptFrame = z.infer<typeof CwAcceptFrame>;

export const CwRejectFrame = z.strictObject({
	t: z.literal("cw_reject"),
	windowId: WindowId,
});
export type CwRejectFrame = z.infer<typeof CwRejectFrame>;

export const CwAbortFrame = z.strictObject({
	t: z.literal("cw_abort"),
	windowId: WindowId,
	reason: ConnectAbortReason,
});
export type CwAbortFrame = z.infer<typeof CwAbortFrame>;

// server -> client

export const CwOpenedFrame = z.strictObject({
	t: z.literal("cw_opened"),
	windowId: WindowId,
	routingCode: RoutingCode,
	expiresAt: z.int().min(0),
});
export type CwOpenedFrame = z.infer<typeof CwOpenedFrame>;

export const CwJoinOkFrame = z.strictObject({
	t: z.literal("cw_join_ok"),
	windowId: WindowId,
	routingCode: RoutingCode,
	ownerDeviceId: DeviceId,
	/** A group connect window: the group (bound into CI). */
	groupId: UuidV7.optional(),
	/** Server-attested handle of the owner's account (absent if it has none). */
	ownerHandle: AccountHandle.optional(),
	/** Always sent by this server; optional for older relays and test doubles. */
	serverHost: ServerHost.optional(),
});
export type CwJoinOkFrame = z.infer<typeof CwJoinOkFrame>;

export const CwJoinedFrame = z.strictObject({
	t: z.literal("cw_joined"),
	windowId: WindowId,
	msgA: PakeMessage,
	typerDeviceId: DeviceId,
	/** Server-attested handle of the typer's account (absent if it has none). */
	typerHandle: AccountHandle.optional(),
	/** Always sent by this server; optional for older relays and test doubles. */
	serverHost: ServerHost.optional(),
});
export type CwJoinedFrame = z.infer<typeof CwJoinedFrame>;

export const CwRespondedFrame = z.strictObject({
	t: z.literal("cw_responded"),
	windowId: WindowId,
	msgB: PakeMessage,
	tagB: ConfirmationTag,
});
export type CwRespondedFrame = z.infer<typeof CwRespondedFrame>;

export const CwConfirmedFrame = z.strictObject({
	t: z.literal("cw_confirmed"),
	windowId: WindowId,
	tagA: ConfirmationTag,
});
export type CwConfirmedFrame = z.infer<typeof CwConfirmedFrame>;

/** The peer's data of a group connect window (see `CwDataFrame`). */
export const CwDataRelayedFrame = z.strictObject({
	t: z.literal("cw_data_relayed"),
	windowId: WindowId,
	data: Bytes(1, MAX_CONNECT_DATA_BYTES),
});
export type CwDataRelayedFrame = z.infer<typeof CwDataRelayedFrame>;

export const CwDoneFrame = z.strictObject({
	t: z.literal("cw_done"),
	windowId: WindowId,
	peerDeviceId: DeviceId,
	/** Server hint only; the own-device label is confirmed by the user. */
	sameAccountHint: z.boolean(),
	/** Server-attested handle of the peer's account (absent if it has none). */
	peerHandle: AccountHandle.optional(),
	/** Always sent by this server; optional for older relays and test doubles. */
	serverHost: ServerHost.optional(),
});
export type CwDoneFrame = z.infer<typeof CwDoneFrame>;

export const CwFailedFrame = z.strictObject({
	t: z.literal("cw_failed"),
	windowId: WindowId,
	reason: ConnectFailureReason,
	/** Only with reason "denied": the control plane's reason, if any (sanitized). */
	message: longText(0, CONNECT_MESSAGE_MAX_BYTES).optional(),
});
export type CwFailedFrame = z.infer<typeof CwFailedFrame>;

/** Connect frames sent by clients. */
export const ConnectClientFrame = z.discriminatedUnion("t", [
	CwOpenFrame,
	CwJoinFrame,
	CwStartFrame,
	CwRespondFrame,
	CwConfirmFrame,
	CwDataFrame,
	CwAcceptFrame,
	CwRejectFrame,
	CwAbortFrame,
]);
export type ConnectClientFrame = z.infer<typeof ConnectClientFrame>;

/** Connect frames sent by the server (errors use the transport `error` frame). */
export const ConnectServerFrame = z.discriminatedUnion("t", [
	CwOpenedFrame,
	CwJoinOkFrame,
	CwJoinedFrame,
	CwRespondedFrame,
	CwConfirmedFrame,
	CwDataRelayedFrame,
	CwDoneFrame,
	CwFailedFrame,
]);
export type ConnectServerFrame = z.infer<typeof ConnectServerFrame>;
