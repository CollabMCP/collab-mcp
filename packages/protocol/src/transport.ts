// Client-server transport v1: WebSocket frames (deterministic CBOR) and the
// JSON bodies of the HTTP API. Normative description: spec/transport.md.
import {
	type DeviceKeys,
	deviceIdFromSigningKey,
	devicePublicKeys,
	sign,
	verify,
} from "@collabmcp/crypto";
import { z } from "zod";
import { type CborValue, decodeCanonical, encodeCanonical } from "./cbor.ts";
import { MAX_ENVELOPE_BYTES } from "./envelope.ts";
import { ErrorCode, MAX_ERROR_MESSAGE_BYTES } from "./errors.ts";
import { type AccountId, DeviceId, InstanceId, ItemId } from "./ids.ts";
import { longText, singleLine } from "./text.ts";
import { ProtocolVersion, SupportedProtocolVersions } from "./version.ts";

// ---- constants ----

/** WebSocket endpoint (relative to the server base URL). */
export const CONNECT_PATH = "/v1/connect";

/** Domain label of the connect challenge signature. */
export const CONNECT_CHALLENGE_DOMAIN = "collab-mcp/v1/connect-challenge";
/** Domain label of the device registration proof. */
export const DEVICE_REGISTRATION_DOMAIN = "collab-mcp/v1/device-registration";
/** Domain label of device-signed HTTP requests. */
export const DEVICE_REQUEST_DOMAIN = "collab-mcp/v1/device-request";

export const CHALLENGE_NONCE_BYTES = 32;
export const PUBLIC_KEY_BYTES = 32;
export const SIGNATURE_BYTES = 64;

/** The client must send `hello` within this time after the socket opens. */
export const HELLO_TIMEOUT_MS = 10_000;
/** The client must answer the challenge (`auth`) within this time. */
export const AUTH_TIMEOUT_MS = 10_000;
/** A client sends `ping` after this long without sending any frame. */
export const PING_INTERVAL_MS = 30_000;
/** The server closes a connection that sent no frame for this long. */
export const IDLE_TIMEOUT_MS = 2 * PING_INTERVAL_MS;
/**
 * Maximum accepted skew of a device-signed HTTP request timestamp, and the
 * freshness window of a registration proof timestamp.
 */
export const DEVICE_REQUEST_MAX_SKEW_MS = 5 * 60_000;

/**
 * Delivery flow control (spec/transport.md section 5.3): the server keeps at most
 * this many delivered but unacknowledged stored items in flight per connection.
 */
export const DELIVERY_WINDOW_ITEMS = 32;
/** ...and at most this many envelope bytes of them (one item is always allowed). */
export const DELIVERY_WINDOW_BYTES = 4 * 1024 * 1024;

/** Bound for frame fields other than the envelope (keys, ids, token, message). */
export const FRAME_OVERHEAD_BYTES = 16 * 1024;
/** Largest WebSocket message either side accepts. */
export const MAX_FRAME_BYTES = MAX_ENVELOPE_BYTES + FRAME_OVERHEAD_BYTES;
/**
 * Largest frame the server accepts before the handshake is complete (`hello`,
 * `auth`). Larger frames close the connection with 4400 before decoding.
 */
export const PRE_AUTH_MAX_FRAME_BYTES = 4096;
/** Longest account token (ASCII); a `hello` with it still fits the pre-auth cap. */
export const MAX_TOKEN_LENGTH = 3584;
export const MAX_SERVER_ID_LENGTH = 256;

/** WebSocket close codes used by the server. */
export const CLOSE_CODES = {
	/** Normal closure (client or server). */
	normal: 1000,
	/** Server shutting down. */
	goingAway: 1001,
	/** Unexpected server error. */
	internal: 1011,
	/** Malformed frame, text frame, or a frame not allowed in the current state. */
	invalid: 4400,
	/** Bad or expired token, unknown device, bad challenge signature. */
	unauthorized: 4401,
	/** Device revoked or account suspended. */
	forbidden: 4403,
	/** hello, auth or idle timeout. */
	timeout: 4408,
	/** Replaced by a newer connection of the same device instance. */
	replaced: 4409,
	/** Too many connections (device, account, handshakes) or frames per connection. */
	tooMany: 4429,
	/** No common protocol version. */
	unsupportedVersion: 4426,
	/** The control plane could not be reached to verify the token. */
	unavailable: 4503,
} as const;
export type CloseCode = (typeof CLOSE_CODES)[keyof typeof CLOSE_CODES];

// ---- base64url (unpadded, canonical) ----

const B64URL = /^[A-Za-z0-9_-]*$/;

export function base64UrlEncode(bytes: Uint8Array): string {
	let bin = "";
	for (const b of bytes) bin += String.fromCharCode(b);
	return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Strict decoder: rejects padding, other alphabets and non-canonical trailing bits. */
export function base64UrlDecode(text: string): Uint8Array | undefined {
	if (!B64URL.test(text) || text.length % 4 === 1) return undefined;
	let bin: string;
	try {
		bin = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
	} catch {
		return undefined;
	}
	const out = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
	return base64UrlEncode(out) === text ? out : undefined;
}

function base64UrlBytes(length: number) {
	const chars = Math.ceil((length * 4) / 3);
	return z
		.string()
		.length(chars)
		.regex(B64URL, "invalid base64url")
		.refine((s) => base64UrlDecode(s)?.length === length, {
			message: `must be base64url of ${length} bytes`,
		});
}

/** 32-byte public key, unpadded base64url (43 characters). */
export const Base64UrlPublicKey = base64UrlBytes(PUBLIC_KEY_BYTES);
/** 64-byte Ed25519 signature, unpadded base64url (86 characters). */
export const Base64UrlSignature = base64UrlBytes(SIGNATURE_BYTES);

// ---- signed structures ----

/** Bytes signed by the device to answer a connect challenge. */
export function connectChallengeInput(
	serverId: string,
	nonce: Uint8Array,
	deviceId: string,
	instanceId: string,
): Uint8Array {
	return encodeCanonical([
		CONNECT_CHALLENGE_DOMAIN,
		serverId,
		nonce,
		deviceId,
		instanceId,
	]);
}

export function signConnectChallenge(
	keys: DeviceKeys,
	challenge: { serverId: string; nonce: Uint8Array },
	deviceId: string,
	instanceId: string,
): Uint8Array {
	return sign(
		keys,
		connectChallengeInput(
			challenge.serverId,
			challenge.nonce,
			deviceId,
			instanceId,
		),
	);
}

export function verifyConnectChallenge(
	signingPublicKey: Uint8Array,
	challenge: { serverId: string; nonce: Uint8Array },
	deviceId: string,
	instanceId: string,
	signature: Uint8Array,
): boolean {
	return verify(
		signingPublicKey,
		connectChallengeInput(
			challenge.serverId,
			challenge.nonce,
			deviceId,
			instanceId,
		),
		signature,
	);
}

/** Fields covered by the device registration proof. */
export interface DeviceRegistrationFields {
	/** The server's public base URL (`challenge.serverId`). */
	serverId: string;
	accountId: string;
	deviceId: string;
	encryptionPublicKey: Uint8Array;
	displayName: string;
	supportedVersions: readonly number[];
	/** Unix ms; the server accepts it within DEVICE_REQUEST_MAX_SKEW_MS. */
	timestamp: number;
}

/**
 * Bytes signed by the device to prove possession of its key at registration. The
 * proof covers every field the server stores from the request, the server and a
 * timestamp, so the account token alone cannot change a registered device.
 */
export function deviceRegistrationInput(
	f: DeviceRegistrationFields,
): Uint8Array {
	return encodeCanonical([
		DEVICE_REGISTRATION_DOMAIN,
		f.serverId,
		f.accountId,
		f.deviceId,
		f.encryptionPublicKey,
		f.displayName,
		[...f.supportedVersions],
		f.timestamp,
	]);
}

/** A device-authenticated HTTP request as covered by its signature. */
export interface DeviceRequestFields {
	/** The server's public base URL. */
	serverId: string;
	method: string;
	/** Request path without query string. Query and body are not covered. */
	path: string;
	timestampMs: number;
	deviceId: string;
}

/** Bytes signed by the device for a device-authenticated HTTP request. */
export function deviceRequestInput(f: DeviceRequestFields): Uint8Array {
	return encodeCanonical([
		DEVICE_REQUEST_DOMAIN,
		f.serverId,
		f.method.toUpperCase(),
		f.path,
		f.timestampMs,
		f.deviceId,
	]);
}

/** HTTP headers of a device-authenticated request (besides Authorization). */
export const DEVICE_REQUEST_HEADERS = {
	deviceId: "x-collab-device-id",
	timestamp: "x-collab-timestamp",
	signature: "x-collab-signature",
} as const;

/** Builds the device headers for an HTTP request (path without query string). */
export function signDeviceRequest(
	keys: DeviceKeys,
	request: DeviceRequestFields,
): Record<string, string> {
	const signature = sign(keys, deviceRequestInput(request));
	return {
		[DEVICE_REQUEST_HEADERS.deviceId]: request.deviceId,
		[DEVICE_REQUEST_HEADERS.timestamp]: String(request.timestampMs),
		[DEVICE_REQUEST_HEADERS.signature]: base64UrlEncode(signature),
	};
}

// ---- WebSocket frames ----

/** A byte string field of a frame, `min..max` bytes. */
export const Bytes = (min: number, max: number) =>
	z.instanceof(Uint8Array).refine((b) => b.length >= min && b.length <= max, {
		message: `must be ${min}..${max} bytes`,
	});

/** Client-chosen correlation id of a `send`, echoed in `sent` and `error`. */
export const FrameRef = z
	.string()
	.min(1)
	.max(64)
	.regex(/^[\x21-\x7e]+$/, "printable ASCII only");
export type FrameRef = z.infer<typeof FrameRef>;

export const HelloFrame = z.strictObject({
	t: z.literal("hello"),
	versions: SupportedProtocolVersions,
	token: z.string().min(1).max(MAX_TOKEN_LENGTH),
	deviceId: DeviceId,
	instanceId: InstanceId,
	interactive: z.boolean(),
});
export type HelloFrame = z.infer<typeof HelloFrame>;

export const AuthFrame = z.strictObject({
	t: z.literal("auth"),
	signature: Bytes(SIGNATURE_BYTES, SIGNATURE_BYTES),
});
export type AuthFrame = z.infer<typeof AuthFrame>;

export const SendFrame = z.strictObject({
	t: z.literal("send"),
	envelope: Bytes(1, MAX_ENVELOPE_BYTES),
	ref: FrameRef,
});
export type SendFrame = z.infer<typeof SendFrame>;

export const AckFrame = z.strictObject({
	t: z.literal("ack"),
	/** Sender device of the item (item ids are unique per sender). */
	from: DeviceId,
	itemId: ItemId,
});
export type AckFrame = z.infer<typeof AckFrame>;

export const PingFrame = z.strictObject({ t: z.literal("ping") });
export type PingFrame = z.infer<typeof PingFrame>;

export const ChallengeFrame = z.strictObject({
	t: z.literal("challenge"),
	nonce: Bytes(CHALLENGE_NONCE_BYTES, CHALLENGE_NONCE_BYTES),
	serverId: z.string().min(1).max(MAX_SERVER_ID_LENGTH),
});
export type ChallengeFrame = z.infer<typeof ChallengeFrame>;

export const WelcomeFrame = z.strictObject({
	t: z.literal("welcome"),
	version: ProtocolVersion,
	deviceId: DeviceId,
	/** Queued items waiting for this device when the connection was accepted. */
	pending: z.int().min(0),
});
export type WelcomeFrame = z.infer<typeof WelcomeFrame>;

export const DeliverFrame = z.strictObject({
	t: z.literal("deliver"),
	envelope: Bytes(1, MAX_ENVELOPE_BYTES),
});
export type DeliverFrame = z.infer<typeof DeliverFrame>;

/**
 * Server answer to a send: `queued` (stored, no connected instance took it
 * yet) or `pushed` (sent to at least one connected instance of the recipient;
 * stored items stay stored until acked). Not the recipient's own `delivered`
 * receipt, which says the item was stored on its device (spec/signals.md).
 */
export const SEND_STATUSES = ["queued", "pushed"] as const;
export const SendStatus = z.enum(SEND_STATUSES);
export type SendStatus = z.infer<typeof SendStatus>;

export const SentFrame = z.strictObject({
	t: z.literal("sent"),
	ref: FrameRef,
	itemId: ItemId,
	status: SendStatus,
});
export type SentFrame = z.infer<typeof SentFrame>;

export const ErrorFrame = z.strictObject({
	t: z.literal("error"),
	ref: FrameRef.optional(),
	code: ErrorCode,
	message: longText(0, MAX_ERROR_MESSAGE_BYTES).optional(),
});
export type ErrorFrame = z.infer<typeof ErrorFrame>;

export const PongFrame = z.strictObject({ t: z.literal("pong") });
export type PongFrame = z.infer<typeof PongFrame>;

/** Frames defined by this version of the core transport (client -> server). */
export const ClientFrame = z.discriminatedUnion("t", [
	HelloFrame,
	AuthFrame,
	SendFrame,
	AckFrame,
	PingFrame,
]);
export type ClientFrame = z.infer<typeof ClientFrame>;

/** Frames defined by this version of the core transport (server -> client). */
export const ServerFrame = z.discriminatedUnion("t", [
	ChallengeFrame,
	WelcomeFrame,
	DeliverFrame,
	SentFrame,
	ErrorFrame,
	PongFrame,
]);
export type ServerFrame = z.infer<typeof ServerFrame>;

/**
 * Server -> client notice (not part of `ServerFrame`; older clients ignore
 * it): the contact list of this device changed on the server, for example a
 * contact removed this device. It carries nothing; the client syncs its
 * contacts (GET /v1/contacts) to learn what changed.
 */
export const ContactsChangedFrame = z.strictObject({
	t: z.literal("contacts_changed"),
});
export type ContactsChangedFrame = z.infer<typeof ContactsChangedFrame>;

/** Frame type tag: lowercase ASCII, digits and underscore. */
export const FRAME_TYPE_PATTERN = /^[a-z][a-z0-9_]{0,31}$/;

/** A decoded frame before type-specific validation. */
export type RawFrame = { readonly t: string } & Readonly<
	Record<string, CborValue>
>;

export class FrameError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "FrameError";
	}
}

/** A frame to encode: `t` plus fields in the CBOR data model (undefined = absent). */
export type OutgoingFrame = {
	readonly t: string;
	readonly [key: string]: unknown;
};

/** Encodes a frame object (absent optional fields omitted) as deterministic CBOR. */
export function encodeFrame(frame: OutgoingFrame): Uint8Array {
	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(frame)) if (v !== undefined) out[k] = v;
	return encodeCanonical(out);
}

/**
 * Decodes one WebSocket message into a map with a text `t`. Throws FrameError
 * for oversized input, non-canonical CBOR, a non-map or a missing/invalid `t`.
 * Type-specific validation is up to the caller (ClientFrame, ServerFrame or a
 * feature's own schema).
 */
export function decodeFrame(bytes: Uint8Array): RawFrame {
	if (!(bytes instanceof Uint8Array) || bytes.length > MAX_FRAME_BYTES) {
		throw new FrameError("frame too large");
	}
	let value: CborValue;
	try {
		value = decodeCanonical(bytes);
	} catch {
		throw new FrameError("frame is not canonical CBOR");
	}
	if (
		value === null ||
		typeof value !== "object" ||
		Array.isArray(value) ||
		value instanceof Uint8Array
	) {
		throw new FrameError("frame must be a map");
	}
	const t = (value as Record<string, CborValue>).t;
	if (typeof t !== "string" || !FRAME_TYPE_PATTERN.test(t)) {
		throw new FrameError("frame type missing or invalid");
	}
	return value as RawFrame;
}

// ---- HTTP (JSON) ----

export const DeviceDisplayName = singleLine(1, 64);

/** POST /v1/devices body. */
export const DeviceRegistrationRequest = z.strictObject({
	signingPublicKey: Base64UrlPublicKey,
	encryptionPublicKey: Base64UrlPublicKey,
	displayName: DeviceDisplayName,
	supportedVersions: SupportedProtocolVersions,
	/** Unix ms when the proof was made (freshness window DEVICE_REQUEST_MAX_SKEW_MS). */
	timestamp: z.int().min(0).max(Number.MAX_SAFE_INTEGER),
	/** Ed25519 over deviceRegistrationInput(...) of this request. */
	proof: Base64UrlSignature,
});
export type DeviceRegistrationRequest = z.infer<
	typeof DeviceRegistrationRequest
>;

/** Public directory entry of a device (registration response, GET /v1/devices/:id). */
export const DeviceInfo = z.strictObject({
	deviceId: DeviceId,
	signingPublicKey: Base64UrlPublicKey,
	encryptionPublicKey: Base64UrlPublicKey,
	displayName: DeviceDisplayName,
	supportedVersions: SupportedProtocolVersions,
	revoked: z.boolean(),
});
export type DeviceInfo = z.infer<typeof DeviceInfo>;

/**
 * How a contact link was created: `connect` by the connect flow (the clients
 * verified each other's keys with the connect code), `vouched` by the control
 * plane without the connect flow (admin API, auto-linking). Reported by the
 * server, so it protects nothing against a malicious server: a client trusts
 * a `vouched` link only when it was configured locally to trust control-plane
 * vouches; otherwise the contact stays unverified until it is connected with
 * a code.
 */
export const CONTACT_LINKS = ["connect", "vouched"] as const;
export const ContactLink = z.enum(CONTACT_LINKS);
export type ContactLink = z.infer<typeof ContactLink>;

/** GET /v1/contacts response. */
export const ContactList = z.strictObject({
	contacts: z.array(
		z.strictObject({
			device: DeviceInfo,
			/** Server hint only; the own-device label is confirmed by the user. */
			sameAccount: z.boolean(),
			createdAt: z.int().min(0),
			/** Absent from older servers; clients treat absence as `connect`. */
			link: ContactLink.optional(),
		}),
	),
});
export type ContactList = z.infer<typeof ContactList>;

/** Builds a registration request body for a device (client side). */
export function buildDeviceRegistration(
	keys: DeviceKeys,
	input: {
		serverId: string;
		accountId: AccountId;
		displayName: string;
		supportedVersions: readonly number[];
		timestamp: number;
	},
): DeviceRegistrationRequest {
	const pub = devicePublicKeys(keys);
	const deviceId = deviceIdFromSigningKey(pub.signing);
	const proof = sign(
		keys,
		deviceRegistrationInput({
			serverId: input.serverId,
			accountId: input.accountId,
			deviceId,
			encryptionPublicKey: pub.encryption,
			displayName: input.displayName,
			supportedVersions: input.supportedVersions,
			timestamp: input.timestamp,
		}),
	);
	return {
		signingPublicKey: base64UrlEncode(pub.signing),
		encryptionPublicKey: base64UrlEncode(pub.encryption),
		displayName: input.displayName,
		supportedVersions: [...input.supportedVersions],
		timestamp: input.timestamp,
		proof: base64UrlEncode(proof),
	};
}
