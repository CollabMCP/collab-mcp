import {
	CryptoError,
	type DeviceKeys,
	deviceIdFromSigningKey,
	devicePublicKeys,
	open,
	seal,
	sign,
	verify,
} from "@collabmcp/crypto";
import { z } from "zod";
import { type CborValue, decodeCanonical, encodeCanonical } from "./cbor.ts";
import { DeliveryClass } from "./delivery.ts";
import type { ErrorCode } from "./errors.ts";
import { DeviceId, ItemId, newId, TaskId } from "./ids.ts";
import {
	ItemPayload,
	isSupportedPayloadKind,
	MAX_INLINE_PAYLOAD_BYTES,
	TaskDeadlines,
	taskRequestHeaderFields,
	taskRequestMatchesHeader,
} from "./payloads.ts";
import type { ReplayGuard } from "./replay.ts";

// Envelope v1. Byte-exact format: spec/envelopes.md.

/** Envelope format version 1 (equal to protocol version 1). */
export const ENVELOPE_V1 = 1;
/** Domain separation label of the sender signature (ASCII). */
export const ENVELOPE_SIGNATURE_DOMAIN = "collab-mcp/v1/envelope-signature";
/** Maximum size of the canonical CBOR header. */
export const MAX_HEADER_BYTES = 512;
/** Upper bound for everything in an envelope except the payload plaintext. */
export const ENVELOPE_OVERHEAD_BYTES = 1024;
/** Envelopes larger than this are rejected before decoding. */
export const MAX_ENVELOPE_BYTES =
	MAX_INLINE_PAYLOAD_BYTES + ENVELOPE_OVERHEAD_BYTES;
export const ENVELOPE_ENC_LENGTH = 32;
export const ENVELOPE_TAG_LENGTH = 16;
export const ENVELOPE_SIGNATURE_LENGTH = 64;
/** Largest created timestamp (48-bit milliseconds, like UUIDv7). */
export const MAX_CREATED_MS = 2 ** 48 - 1;

/** Server-visible item kind used for routing and retention. */
export const ENVELOPE_KINDS = [
	"message",
	"task_event",
	"result",
	"signal",
] as const;
export const EnvelopeKind = z.enum(ENVELOPE_KINDS);
export type EnvelopeKind = z.infer<typeof EnvelopeKind>;

/**
 * Plaintext header. Visible to the server, authenticated as HPKE AAD and by
 * the sender signature. Structural rules (enforceable without decrypting):
 * - kind `message` / `signal`: no taskId, no deadlines.
 * - kind `task_event` / `result`: taskId required.
 * - deadlines only with kind `task_event`. They are mandatory on a task_request
 *   (the empty map when the payload sets none) and forbidden on every other
 *   payload kind; sealEnvelope and openEnvelope enforce this, since the payload
 *   kind is not visible here. The server treats a task_event with deadlines as
 *   a submission.
 */
export const EnvelopeHeader = z
	.strictObject({
		v: z.int().min(1).max(65535),
		from: DeviceId,
		to: DeviceId,
		itemId: ItemId,
		createdMs: z.int().min(0).max(MAX_CREATED_MS),
		kind: EnvelopeKind,
		deliveryClass: DeliveryClass,
		taskId: TaskId.optional(),
		deadlines: TaskDeadlines.optional(),
	})
	.superRefine((h, ctx) => {
		const taskKind = h.kind === "task_event" || h.kind === "result";
		if (!taskKind && h.taskId !== undefined) {
			ctx.addIssue({
				code: "custom",
				message: "message and signal items carry no taskId",
				path: ["taskId"],
			});
		}
		if (taskKind && h.taskId === undefined) {
			ctx.addIssue({
				code: "custom",
				message: "task items require a taskId",
				path: ["taskId"],
			});
		}
		if (h.kind !== "task_event" && h.deadlines !== undefined) {
			ctx.addIssue({
				code: "custom",
				message: "deadlines are only allowed on task_event items",
				path: ["deadlines"],
			});
		}
	});
export type EnvelopeHeader = z.infer<typeof EnvelopeHeader>;

export type EnvelopeErrorReason =
	| "too_large"
	| "malformed"
	| "unsupported_version"
	| "invalid_argument"
	| "wrong_recipient"
	| "wrong_sender"
	| "bad_signature"
	| "clock_skew"
	| "decrypt_failed"
	| "invalid_payload"
	| "header_mismatch"
	| "replay";

const REASON_CODES: Record<EnvelopeErrorReason, ErrorCode> = {
	too_large: "payload_too_large",
	malformed: "invalid",
	unsupported_version: "unsupported_version",
	invalid_argument: "invalid",
	wrong_recipient: "forbidden",
	wrong_sender: "unauthorized",
	bad_signature: "unauthorized",
	clock_skew: "expired",
	decrypt_failed: "unauthorized",
	invalid_payload: "invalid",
	header_mismatch: "invalid",
	replay: "conflict",
};

/** The only error thrown by the envelope functions. `code` is the protocol ErrorCode. */
export class EnvelopeError extends Error {
	readonly reason: EnvelopeErrorReason;
	readonly code: ErrorCode;

	constructor(reason: EnvelopeErrorReason, message: string) {
		super(message);
		this.name = "EnvelopeError";
		this.reason = reason;
		this.code = REASON_CODES[reason];
	}
}

function fail(reason: EnvelopeErrorReason, message: string): never {
	throw new EnvelopeError(reason, message);
}

/**
 * Server kind for a payload kind: task_result -> result, other task_* ->
 * task_event, message -> message, receipt and signal -> signal. Undefined for
 * unsupported kinds.
 */
export function envelopeKindForPayloadKind(
	kind: string,
): EnvelopeKind | undefined {
	if (!isSupportedPayloadKind(kind)) return undefined;
	if (kind === "message" || kind === "group_invite" || kind === "group_join")
		return "message";
	if (kind === "receipt" || kind === "signal") return "signal";
	if (kind === "task_result") return "result";
	if (kind.startsWith("task_")) return "task_event";
	return undefined;
}

/** Bytes signed by the sender: canonical CBOR [domain, header, enc, ct]. */
export function envelopeSignatureInput(
	headerBytes: Uint8Array,
	enc: Uint8Array,
	ciphertext: Uint8Array,
): Uint8Array {
	return encodeCanonical([
		ENVELOPE_SIGNATURE_DOMAIN,
		headerBytes,
		enc,
		ciphertext,
	]);
}

/** Canonical header bytes (also the HPKE AAD). Validates the header. */
export function encodeEnvelopeHeader(header: EnvelopeHeader): Uint8Array {
	const parsed = EnvelopeHeader.safeParse(header);
	if (!parsed.success) fail("invalid_argument", "invalid envelope header");
	const bytes = encodeCanonical(withoutUndefined(parsed.data));
	if (bytes.length > MAX_HEADER_BYTES) {
		fail("invalid_argument", "envelope header too large");
	}
	return bytes;
}

/** Removes object properties whose value is undefined (recursively). */
function withoutUndefined(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(withoutUndefined);
	if (
		value !== null &&
		typeof value === "object" &&
		!(value instanceof Uint8Array)
	) {
		const out: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(value)) {
			if (v !== undefined) out[k] = withoutUndefined(v);
		}
		return out;
	}
	return value;
}

// ---- decoding (no keys needed) ----

/** Structurally validated envelope, before any cryptographic check. */
export interface DecodedEnvelope {
	v: number;
	header: EnvelopeHeader;
	/** Exact header bytes as received (HPKE AAD, signed). */
	headerBytes: Uint8Array;
	enc: Uint8Array;
	ciphertext: Uint8Array;
	signature: Uint8Array;
}

/**
 * Strict reader for one CBOR head (initial byte plus argument) at `pos`, in
 * shortest form only (RFC 8949 4.2.1). Used by the hand-written outer
 * envelope parser, which never runs the generic decoder on untrusted bytes.
 */
interface Head {
	major: number;
	arg: number;
	next: number;
}

function readHead(bytes: Uint8Array, pos: number): Head {
	if (pos >= bytes.length) return fail("malformed", "truncated envelope");
	const initial = bytes[pos] as number;
	const major = initial >> 5;
	const info = initial & 0x1f;
	if (info < 24) return { major, arg: info, next: pos + 1 };
	if (info > 27) {
		return fail("malformed", "indefinite or reserved length in envelope");
	}
	const size = 1 << (info - 24);
	if (pos + 1 + size > bytes.length) {
		return fail("malformed", "truncated envelope");
	}
	let arg = 0;
	for (let i = 0; i < size; i++)
		arg = arg * 256 + (bytes[pos + 1 + i] as number);
	// Shortest form: the value must not fit the next smaller encoding.
	const min = size === 1 ? 24 : 2 ** (4 * size);
	if (arg < min || !Number.isSafeInteger(arg)) {
		return fail("malformed", "non-canonical CBOR head in envelope");
	}
	return { major, arg, next: pos + 1 + size };
}

/** Reads a byte string head and checks its length against [min, max] before slicing. */
function readBytes(
	bytes: Uint8Array,
	pos: number,
	min: number,
	max: number,
	what: string,
	tooLarge: EnvelopeErrorReason = "malformed",
): { value: Uint8Array; next: number } {
	const head = readHead(bytes, pos);
	if (head.major !== 2) fail("malformed", `${what} must be a byte string`);
	if (head.arg < min) fail("malformed", `invalid ${what} size`);
	if (head.arg > max) fail(tooLarge, `invalid ${what} size`);
	if (head.arg > bytes.length - head.next) {
		fail("malformed", "truncated envelope");
	}
	const end = head.next + head.arg;
	return { value: bytes.slice(head.next, end), next: end };
}

/**
 * Decoder for one envelope version. Gets the whole envelope, the array item
 * count and the offset of item 1 (after the version).
 */
type VersionDecoder = (
	bytes: Uint8Array,
	count: number,
	pos: number,
) => DecodedEnvelope;

function decodeV1(
	bytes: Uint8Array,
	count: number,
	pos: number,
): DecodedEnvelope {
	if (count !== 5) fail("malformed", "v1 envelope must have 5 items");
	const header = readBytes(bytes, pos, 1, MAX_HEADER_BYTES, "header");
	const enc = readBytes(
		bytes,
		header.next,
		ENVELOPE_ENC_LENGTH,
		ENVELOPE_ENC_LENGTH,
		"enc",
	);
	const ciphertext = readBytes(
		bytes,
		enc.next,
		ENVELOPE_TAG_LENGTH,
		MAX_INLINE_PAYLOAD_BYTES + ENVELOPE_TAG_LENGTH,
		"ciphertext",
		"too_large",
	);
	const signature = readBytes(
		bytes,
		ciphertext.next,
		ENVELOPE_SIGNATURE_LENGTH,
		ENVELOPE_SIGNATURE_LENGTH,
		"signature",
	);
	if (signature.next !== bytes.length) {
		fail("malformed", "trailing bytes after envelope");
	}
	const headerBytes = header.value;
	let rawHeader: CborValue;
	try {
		rawHeader = decodeCanonical(headerBytes);
	} catch {
		return fail("malformed", "header is not canonical CBOR");
	}
	const parsed = EnvelopeHeader.safeParse(rawHeader);
	if (!parsed.success) return fail("malformed", "invalid envelope header");
	if (parsed.data.v !== ENVELOPE_V1) {
		fail("malformed", "header version does not match envelope version");
	}
	return {
		v: ENVELOPE_V1,
		header: parsed.data,
		headerBytes,
		enc: enc.value,
		ciphertext: ciphertext.value,
		signature: signature.value,
	};
}

/**
 * Decoders by envelope version. Every envelope version is a CBOR array whose
 * first item is the version; a new version adds an entry here.
 *
 * Decodability is deliberately independent of SUPPORTED_PROTOCOL_VERSIONS
 * (the versions this package sends and advertises): spec/versioning.md
 * requires a version to stay decodable for at least MAX_RETENTION_MS after we
 * stop sending it, so an entry stays here as long as stored items of that
 * version can exist, even when it has left the supported list.
 */
const DECODERS: ReadonlyMap<number, VersionDecoder> = new Map([
	[ENVELOPE_V1, decodeV1],
]);

/** Envelope versions this package can decode (a superset of what it sends). */
export const DECODABLE_ENVELOPE_VERSIONS: readonly number[] = [
	...DECODERS.keys(),
];

/**
 * Decodes and structurally validates an envelope without keys: size limit,
 * canonical CBOR, decodable version, field sizes, header schema. Performs no
 * cryptographic check.
 *
 * The outer array is parsed by hand (fixed shape, shortest-form heads, every
 * length checked before slicing); only the header (<= MAX_HEADER_BYTES) goes
 * through the generic decoder. Cost is linear in the input with no
 * per-item allocation, whatever the input claims.
 */
export function decodeEnvelope(bytes: Uint8Array): DecodedEnvelope {
	if (!(bytes instanceof Uint8Array)) {
		fail("invalid_argument", "envelope must be a Uint8Array");
	}
	if (bytes.length > MAX_ENVELOPE_BYTES)
		fail("too_large", "envelope too large");
	const array = readHead(bytes, 0);
	if (array.major !== 4 || array.arg === 0) {
		fail("malformed", "envelope must be a non-empty array");
	}
	const version = readHead(bytes, array.next);
	if (version.major !== 0) fail("malformed", "envelope version missing");
	const decoder = DECODERS.get(version.arg);
	if (decoder === undefined) {
		return fail(
			"unsupported_version",
			`unsupported envelope version ${version.arg}`,
		);
	}
	return decoder(bytes, array.arg, version.next);
}

/**
 * Server-side routing: returns the validated plaintext header. Needs no keys
 * and performs no cryptographic check (see verifyEnvelopeSignature).
 */
export function parseEnvelopeHeader(bytes: Uint8Array): EnvelopeHeader {
	return decodeEnvelope(bytes).header;
}

/** Validates a pinned signing public key and returns its device ID. */
function senderIdOf(senderSigningPublicKey: Uint8Array): string {
	if (
		!(senderSigningPublicKey instanceof Uint8Array) ||
		senderSigningPublicKey.length !== 32
	) {
		return fail("invalid_argument", "invalid sender signing public key");
	}
	try {
		return deviceIdFromSigningKey(senderSigningPublicKey);
	} catch {
		return fail("invalid_argument", "invalid sender signing public key");
	}
}

function checkSignature(
	decoded: DecodedEnvelope,
	senderId: string,
	senderSigningPublicKey: Uint8Array,
): void {
	if (decoded.header.from !== senderId) {
		fail("wrong_sender", "header sender does not match the sender key");
	}
	const input = envelopeSignatureInput(
		decoded.headerBytes,
		decoded.enc,
		decoded.ciphertext,
	);
	if (!verify(senderSigningPublicKey, input, decoded.signature)) {
		fail("bad_signature", "invalid envelope signature");
	}
}

/**
 * Checks that the envelope was signed by the holder of
 * `senderSigningPublicKey` (whose device ID must be the header sender),
 * without decrypting. Returns the header.
 *
 * This does not prove who submitted the envelope: a server must also check
 * that header.from is the device authenticated on the submitting connection
 * (spec/envelopes.md section 8).
 */
export function verifyEnvelopeSignature(
	bytes: Uint8Array,
	senderSigningPublicKey: Uint8Array,
): EnvelopeHeader {
	const senderId = senderIdOf(senderSigningPublicKey);
	const decoded = decodeEnvelope(bytes);
	checkSignature(decoded, senderId, senderSigningPublicKey);
	return decoded.header;
}

// ---- seal ----

export interface SealEnvelopeOptions {
	senderKeys: DeviceKeys;
	/** Must equal the device ID derived from `senderKeys`. */
	senderDeviceId: string;
	recipientDeviceId: string;
	recipientEncryptionPublicKey: Uint8Array;
	payload: ItemPayload;
	/** Must equal payload.deliveryClass for a task_request. */
	deliveryClass: DeliveryClass;
	/** Defaults to a fresh UUIDv7. */
	itemId?: string;
	/** Created timestamp in ms; defaults to Date.now(). */
	now?: number;
}

export interface BuildEnvelopeHeaderOptions {
	senderDeviceId: string;
	recipientDeviceId: string;
	payload: ItemPayload;
	deliveryClass: DeliveryClass;
	itemId?: string;
	now?: number;
}

/**
 * Builds and validates the v1 header for a payload exactly as sealEnvelope
 * does: kind, taskId and (for task_request) deadlines are taken from the
 * payload. Throws EnvelopeError on invalid input or inconsistency.
 */
export function buildEnvelopeHeader(
	options: BuildEnvelopeHeaderOptions,
): EnvelopeHeader {
	const parsedPayload = ItemPayload.safeParse(options.payload);
	if (!parsedPayload.success) fail("invalid_payload", "invalid payload");
	const payload = parsedPayload.data;
	const kind = envelopeKindForPayloadKind(payload.kind);
	if (kind === undefined) {
		return fail("invalid_payload", `unsupported payload kind ${payload.kind}`);
	}
	if (!DeliveryClass.safeParse(options.deliveryClass).success) {
		fail("invalid_argument", "invalid delivery class");
	}
	const header: Record<string, unknown> = {
		v: ENVELOPE_V1,
		from: options.senderDeviceId,
		to: options.recipientDeviceId,
		itemId: options.itemId ?? newId(),
		createdMs: options.now ?? Date.now(),
		kind,
		deliveryClass: options.deliveryClass,
	};
	const taskId = payloadTaskId(payload);
	if (taskId !== undefined) header.taskId = taskId;
	if (payload.kind === "task_request") {
		if (payload.deliveryClass !== options.deliveryClass) {
			fail(
				"invalid_argument",
				"deliveryClass must equal the task request's deliveryClass",
			);
		}
		// Mandatory, possibly empty: the server's signal for a submission.
		header.deadlines = withoutUndefined(
			taskRequestHeaderFields(payload).deadlines,
		);
	}
	const parsed = EnvelopeHeader.safeParse(header);
	if (!parsed.success) {
		return fail("invalid_argument", "invalid envelope header fields");
	}
	return parsed.data;
}

/**
 * The task ID the header carries for `payload`: the payload's taskId for
 * task_* kinds. A signal's optional taskId is a reference inside the
 * encrypted payload only and never goes into the header.
 */
function payloadTaskId(payload: ItemPayload): unknown {
	if (!payload.kind.startsWith("task_")) return undefined;
	return (payload as { taskId?: unknown }).taskId;
}

function assembleV1(
	headerBytes: Uint8Array,
	enc: Uint8Array,
	ciphertext: Uint8Array,
	signature: Uint8Array,
): Uint8Array {
	return encodeCanonical([
		ENVELOPE_V1,
		headerBytes,
		enc,
		ciphertext,
		signature,
	]);
}

/**
 * Validates and encodes `payload`, encrypts it to the recipient with HPKE Auth
 * (header bytes as AAD) and signs header, enc and ciphertext with the sender's
 * Ed25519 key. Returns the envelope bytes.
 */
export async function sealEnvelope(
	options: SealEnvelopeOptions,
): Promise<Uint8Array> {
	let senderId: string;
	try {
		senderId = deviceIdFromSigningKey(
			devicePublicKeys(options.senderKeys).signing,
		);
	} catch {
		return fail("invalid_argument", "invalid sender keys");
	}
	if (options.senderDeviceId !== senderId) {
		fail("invalid_argument", "senderDeviceId does not match senderKeys");
	}
	const parsedPayload = ItemPayload.safeParse(options.payload);
	if (!parsedPayload.success) fail("invalid_payload", "invalid payload");
	const payload = parsedPayload.data;
	const header = buildEnvelopeHeader(options);
	const headerBytes = encodeEnvelopeHeader(header);
	const plaintext = encodeCanonical(withoutUndefined(payload));
	if (plaintext.length > MAX_INLINE_PAYLOAD_BYTES) {
		fail("too_large", "payload exceeds the inline size limit");
	}
	let sealed: { enc: Uint8Array; ciphertext: Uint8Array };
	try {
		sealed = await seal(
			options.senderKeys,
			options.recipientEncryptionPublicKey,
			plaintext,
			headerBytes,
		);
	} catch (error) {
		if (error instanceof CryptoError) {
			return fail("invalid_argument", `seal failed (${error.code})`);
		}
		throw error;
	}
	const signature = sign(
		options.senderKeys,
		envelopeSignatureInput(headerBytes, sealed.enc, sealed.ciphertext),
	);
	return assembleV1(headerBytes, sealed.enc, sealed.ciphertext, signature);
}

// ---- open ----

export interface OpenEnvelopeOptions {
	bytes: Uint8Array;
	recipientKeys: DeviceKeys;
	/** Must equal the device ID derived from `recipientKeys`. */
	recipientDeviceId: string;
	/** Pinned keys of the expected sender (from the contact record). */
	senderSigningPublicKey: Uint8Array;
	senderEncryptionPublicKey: Uint8Array;
	/**
	 * Advisory: reject items created more than this many ms in the future.
	 * Non-negative safe integer, else invalid_argument.
	 */
	maxSkewMs?: number;
	/**
	 * Advisory: reject items created more than this many ms ago.
	 * Non-negative safe integer, else invalid_argument.
	 */
	maxAgeMs?: number;
	/** Current time in ms for the skew checks (non-negative safe integer); defaults to Date.now(). */
	now?: number;
	/**
	 * Optional fast replay check, consulted (never written) only after all
	 * other checks pass. The caller records the item with
	 * `replayGuard.remember(header.from, header.itemId)` after it has
	 * committed the item to its store. See ReplayGuard.
	 */
	replayGuard?: ReplayGuard;
}

export interface OpenedEnvelope {
	header: EnvelopeHeader;
	payload: ItemPayload;
}

function checkHeaderMatchesPayload(
	header: EnvelopeHeader,
	payload: ItemPayload,
): void {
	if (envelopeKindForPayloadKind(payload.kind) !== header.kind) {
		fail("header_mismatch", "header kind does not match payload kind");
	}
	const taskId = payloadTaskId(payload);
	if (payload.kind.startsWith("task_") && typeof taskId !== "string") {
		fail("header_mismatch", "task payload without taskId");
	}
	if (header.taskId !== taskId) {
		fail("header_mismatch", "header taskId does not match payload");
	}
	if (payload.kind === "task_request") {
		// taskId presence was checked above; deliveryClass and deadlines here
		// (deadlines must be present in the header, possibly empty).
		if (
			header.taskId === undefined ||
			!taskRequestMatchesHeader(payload, {
				taskId: header.taskId,
				deliveryClass: header.deliveryClass,
				deadlines: header.deadlines,
			})
		) {
			fail("header_mismatch", "header task fields do not match payload");
		}
	} else if (header.deadlines !== undefined) {
		fail("header_mismatch", "deadlines on a non task_request item");
	}
}

function optionalMs(value: number | undefined, name: string): void {
	if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
		fail("invalid_argument", `${name} must be a non-negative safe integer`);
	}
}

/**
 * Opens an envelope from a known sender. Checks the caller arguments first,
 * then, in order: size and structure, decodable version, recipient, sender key
 * binding and signature, optional timestamp skew, decryption (HPKE Auth,
 * header as AAD), payload schema, header/payload consistency, optional replay
 * guard (check only). Throws EnvelopeError.
 *
 * A `replay` error means "seen in this process", not "stored": never ack an
 * item on `replay` unless the store confirms it holds (from, itemId).
 */
export async function openEnvelope(
	options: OpenEnvelopeOptions,
): Promise<OpenedEnvelope> {
	optionalMs(options.maxSkewMs, "maxSkewMs");
	optionalMs(options.maxAgeMs, "maxAgeMs");
	optionalMs(options.now, "now");
	const senderId = senderIdOf(options.senderSigningPublicKey);
	if (
		!(options.senderEncryptionPublicKey instanceof Uint8Array) ||
		options.senderEncryptionPublicKey.length !== 32
	) {
		fail("invalid_argument", "invalid sender encryption public key");
	}
	let ownId: string;
	try {
		ownId = deviceIdFromSigningKey(
			devicePublicKeys(options.recipientKeys).signing,
		);
	} catch {
		return fail("invalid_argument", "invalid recipient keys");
	}
	if (options.recipientDeviceId !== ownId) {
		fail("invalid_argument", "recipientDeviceId does not match recipientKeys");
	}

	const decoded = decodeEnvelope(options.bytes);
	const { header } = decoded;
	if (header.to !== options.recipientDeviceId) {
		fail("wrong_recipient", "envelope is addressed to another device");
	}
	checkSignature(decoded, senderId, options.senderSigningPublicKey);

	const now = options.now ?? Date.now();
	if (
		options.maxSkewMs !== undefined &&
		header.createdMs > now + options.maxSkewMs
	) {
		fail("clock_skew", "envelope created in the future");
	}
	if (
		options.maxAgeMs !== undefined &&
		header.createdMs < now - options.maxAgeMs
	) {
		fail("clock_skew", "envelope too old");
	}

	let plaintext: Uint8Array;
	try {
		plaintext = await open(
			options.recipientKeys,
			options.senderEncryptionPublicKey,
			decoded.enc,
			decoded.ciphertext,
			decoded.headerBytes,
		);
	} catch (error) {
		if (error instanceof CryptoError && error.code === "invalid_input") {
			return fail("invalid_argument", "invalid sender encryption public key");
		}
		return fail("decrypt_failed", "envelope could not be decrypted");
	}

	let rawPayload: CborValue;
	try {
		rawPayload = decodeCanonical(plaintext);
	} catch {
		return fail("invalid_payload", "payload is not canonical CBOR");
	}
	const parsed = ItemPayload.safeParse(rawPayload);
	if (!parsed.success) fail("invalid_payload", "invalid payload");
	const payload = parsed.data;
	if (!isSupportedPayloadKind(payload.kind)) {
		fail("invalid_payload", `unsupported payload kind ${payload.kind}`);
	}
	checkHeaderMatchesPayload(header, payload);

	// Check only: the caller records the item after its store commit.
	if (options.replayGuard?.seen(header.from, header.itemId)) {
		fail("replay", "item already received");
	}
	return { header, payload };
}
