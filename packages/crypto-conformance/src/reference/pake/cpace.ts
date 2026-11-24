// CPace (draft-irtf-cfrg-cpace-21), cipher suite CPACE-RISTR255-SHA512,
// initiator-responder setting (transcript_ir). Internal core: the public API
// is the role-bound session objects in session.ts.
//
// A (initiator) -> B (responder): MSGa = lv_cat(Ya, ADa)
// B (responder) -> A (initiator): MSGb = lv_cat(Yb, ADb)
// ISK = SHA-512(lv_cat(DSI || "_ISK", sid, K) || MSGa || MSGb)

import { ristretto255, ristretto255_hasher } from "@noble/curves/ed25519.js";
import { sha512 } from "@noble/hashes/sha2.js";
import {
	clean,
	concatBytes,
	isBytes,
	randomBytes,
} from "@noble/hashes/utils.js";
import { generatorString, lvCat, readLv } from "./encoding.ts";
import { CpaceError } from "./errors.ts";

type RistrettoPoint = InstanceType<typeof ristretto255.Point>;

/** Cipher suite name as used in the draft (Section 5). */
export const CPACE_SUITE = "CPACE-RISTR255-SHA512";
/** Draft revision this implementation follows and whose test vectors it passes. */
export const CPACE_DRAFT = "draft-irtf-cfrg-cpace-21";

const encoder = new TextEncoder();
/** G_Ristretto255.DSI */
export const DSI = encoder.encode("CPaceRistretto255");
/** G.DSI || b"_ISK" */
export const DSI_ISK = encoder.encode("CPaceRistretto255_ISK");
/** H.s_in_bytes for SHA-512. */
const SHA512_BLOCK_BYTES = 128;
/** G_Ristretto255.field_size_bytes */
const FIELD_SIZE_BYTES = 32;
/** Size of the ISK (H.b_in_bytes for SHA-512). */
export const ISK_LENGTH = 64;

/** Input limits (local policy, not from the draft): bound work on untrusted input. */
export const CPACE_LIMITS = Object.freeze({
	minSidLength: 16,
	maxSidLength: 1024,
	maxCiLength: 4096,
	/** Minimum AD length, own and peer: an empty AD is never valid in this application. */
	minAdLength: 1,
	maxAdLength: 4096,
	maxPasswordLength: 1024,
});

/** Inputs both parties supply; each side passes its own associated data in `ad`. */
export interface CpaceParams {
	/** PRS: the shared low-entropy secret (see connectSecretToPassword). */
	readonly password: Uint8Array;
	/** Session identifier; must be identical on both sides. */
	readonly sid: Uint8Array;
	/** Channel identifier; must be identical on both sides. Not sent on the wire. */
	readonly ci: Uint8Array;
	/** This party's associated data (ADa for the initiator, ADb for the responder). Sent in clear. */
	readonly ad: Uint8Array;
}

/** @internal The two CPace messages plus sid; input to key confirmation. */
export interface CpaceTranscript {
	readonly sid: Uint8Array;
	/** MSGa = lv_cat(Ya, ADa) */
	readonly initiatorMessage: Uint8Array;
	/** MSGb = lv_cat(Yb, ADb) */
	readonly responderMessage: Uint8Array;
}

/**
 * @internal Raw outcome of a CPace run, before key confirmation. Never returned
 * by the public API (see session.ts); used by the session objects and by tests.
 */
export interface CpaceRawResult {
	/** Intermediate session key (64 bytes). */
	readonly isk: Uint8Array;
	/** The peer's associated data (ADb for the initiator, ADa for the responder). */
	readonly peerAd: Uint8Array;
	readonly transcript: CpaceTranscript;
}

/** @internal */
export type CpaceRole = "initiator" | "responder";

function checkBytes(
	value: unknown,
	name: string,
	min: number,
	max: number,
): Uint8Array {
	if (!isBytes(value)) {
		throw new CpaceError("INVALID_PARAMS", `${name} must be a Uint8Array`);
	}
	if (value.length < min || value.length > max) {
		throw new CpaceError(
			"INVALID_PARAMS",
			`${name} length must be in [${min}, ${max}]`,
		);
	}
	return value;
}

/** @internal Validates caller parameters and returns copies of sid and ad. */
export function checkParams(params: CpaceParams): CpaceParams {
	if (typeof params !== "object" || params === null) {
		throw new CpaceError("INVALID_PARAMS", "params must be an object");
	}
	const L = CPACE_LIMITS;
	return {
		password: checkBytes(params.password, "password", 1, L.maxPasswordLength),
		sid: checkBytes(params.sid, "sid", L.minSidLength, L.maxSidLength).slice(),
		ci: checkBytes(params.ci, "ci", 0, L.maxCiLength),
		ad: checkBytes(params.ad, "ad", L.minAdLength, L.maxAdLength).slice(),
	};
}

/** G.calculate_generator(H, PRS, CI, sid) for ristretto255 (draft Section 8.3). */
export function calculateGenerator(
	prs: Uint8Array,
	ci: Uint8Array,
	sid: Uint8Array,
): RistrettoPoint {
	const derive = ristretto255_hasher.deriveToCurve;
	if (typeof derive !== "function") {
		throw new CpaceError(
			"INTERNAL",
			"ristretto255 element derivation unavailable",
		);
	}
	const genStr = generatorString(DSI, prs, ci, sid, SHA512_BLOCK_BYTES);
	const genStrHash = sha512(genStr).subarray(0, 2 * FIELD_SIZE_BYTES);
	const g = derive(genStrHash);
	clean(genStr, genStrHash);
	return g;
}

/**
 * G.sample_scalar() as recommended in draft Section 8.3: 32 random bytes with
 * the bits above group_size_bits (252) cleared, read little-endian. The result
 * is always below the group order; zero is resampled.
 */
export function sampleScalar(): bigint {
	while (true) {
		const bytes = randomBytes(32);
		bytes[31] = (bytes[31] as number) & 0x0f;
		const s = bytesToScalar(bytes);
		clean(bytes);
		if (s !== 0n) return s;
	}
}

/** Little-endian 32-byte scalar to bigint; must be in [1, group_order). */
export function bytesToScalar(bytes: Uint8Array): bigint {
	if (!isBytes(bytes) || bytes.length !== 32) {
		throw new CpaceError("INVALID_PARAMS", "scalar must be 32 bytes");
	}
	let s = 0n;
	for (let i = 31; i >= 0; i--) {
		s = (s << 8n) | BigInt(bytes[i] as number);
	}
	return s;
}

/** @internal Throws INVALID_PARAMS unless s is in [1, group_order). */
export function assertScalar(s: bigint): void {
	if (!ristretto255.Point.Fn.isValidNot0(s)) {
		throw new CpaceError("INVALID_PARAMS", "scalar out of range");
	}
}

/** G.scalar_mult(y, _g): encode(y * _g). */
export function scalarMult(y: bigint, g: RistrettoPoint): Uint8Array {
	assertScalar(y);
	return g.multiply(y).toBytes();
}

/**
 * G.scalar_mult_vfy(y, X): decodes X and returns encode(y * decode(X)).
 * Where the draft returns G.I (invalid encoding or identity result), this
 * throws INVALID_POINT so the caller aborts.
 */
export function scalarMultVfy(y: bigint, x: Uint8Array): Uint8Array {
	assertScalar(y);
	let point: RistrettoPoint;
	try {
		point = ristretto255.Point.fromBytes(x);
	} catch {
		throw new CpaceError("INVALID_POINT", "invalid ristretto255 encoding");
	}
	const k = point.multiply(y);
	if (k.is0()) {
		throw new CpaceError("INVALID_POINT", "identity element");
	}
	return k.toBytes();
}

/**
 * Parses MSG = lv_cat(Y, AD) strictly (canonical, no trailing bytes, point of
 * exactly 32 bytes, AD of 1..maxAdLength bytes).
 */
export function parseMessage(message: Uint8Array): {
	y: Uint8Array;
	ad: Uint8Array;
} {
	if (!isBytes(message)) {
		throw new CpaceError("INVALID_MESSAGE", "message must be a Uint8Array");
	}
	const first = readLv(message, 0, FIELD_SIZE_BYTES);
	if (first.value.length !== FIELD_SIZE_BYTES) {
		throw new CpaceError("INVALID_MESSAGE", "point must be 32 bytes");
	}
	const second = readLv(message, first.next, CPACE_LIMITS.maxAdLength);
	if (second.next !== message.length) {
		throw new CpaceError("INVALID_MESSAGE", "trailing bytes");
	}
	if (second.value.length < CPACE_LIMITS.minAdLength) {
		throw new CpaceError("INVALID_MESSAGE", "empty associated data");
	}
	return { y: first.value, ad: second.value };
}

function deriveIsk(
	sid: Uint8Array,
	k: Uint8Array,
	msgA: Uint8Array,
	msgB: Uint8Array,
): Uint8Array {
	const prefix = lvCat(DSI_ISK, sid, k);
	const input = concatBytes(prefix, msgA, msgB);
	const isk = sha512(input);
	clean(prefix, input, k);
	return isk;
}

/** Byte equality for public values (not constant time). */
export function publicBytesEqual(a: Uint8Array, b: Uint8Array): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		if (a[i] !== b[i]) return false;
	}
	return true;
}

/**
 * Rejects a received point equal to the receiver's own point. This blocks the
 * reflection of MSGa back to the initiator (and the symmetric case on the
 * responder): such a run puts the same point on both sides of the transcript,
 * so the peer's expected confirmation tag would equal the receiver's own tag.
 * Points are public values, so a plain comparison is fine.
 */
function assertNotReflected(received: Uint8Array, own: Uint8Array): void {
	if (publicBytesEqual(received, own)) {
		throw new CpaceError(
			"REFLECTION",
			"received point equals own point (reflected message)",
		);
	}
}

/**
 * @internal Initiator, first step, with an explicit scalar (scalar injection
 * is for test vectors only). Returns MSGa and a private copy of sid.
 */
export function initiateRaw(
	params: CpaceParams,
	scalar: bigint,
): { message: Uint8Array; sid: Uint8Array } {
	const p = checkParams(params);
	assertScalar(scalar);
	const g = calculateGenerator(p.password, p.ci, p.sid);
	const ya = scalarMult(scalar, g);
	return { message: lvCat(ya, p.ad), sid: p.sid };
}

/**
 * @internal Initiator, second step: processes MSGb and returns the raw result
 * (unconfirmed ISK). Throws CpaceError on invalid input or a reflected message.
 */
export function finishRaw(
	scalar: bigint,
	sid: Uint8Array,
	msgA: Uint8Array,
	responderMessage: Uint8Array,
): CpaceRawResult {
	assertScalar(scalar);
	const { y: ya } = parseMessage(msgA);
	const { y: yb, ad: adB } = parseMessage(responderMessage);
	assertNotReflected(yb, ya);
	const msgB = lvCat(yb, adB);
	// A MUST abort if K = G.I (scalarMultVfy throws).
	const k = scalarMultVfy(scalar, yb);
	const isk = deriveIsk(sid, k, msgA, msgB);
	return {
		isk,
		peerAd: adB,
		transcript: {
			sid: sid.slice(),
			initiatorMessage: msgA.slice(),
			responderMessage: msgB,
		},
	};
}

/**
 * @internal Responder step with an explicit scalar (scalar injection is for
 * test vectors only): processes MSGa and returns MSGb plus the raw result
 * (unconfirmed ISK). Throws CpaceError on invalid input or a reflected message.
 */
export function respondRaw(
	params: CpaceParams,
	initiatorMessage: Uint8Array,
	scalar: bigint,
): CpaceRawResult & { message: Uint8Array } {
	const p = checkParams(params);
	assertScalar(scalar);
	const { y: ya, ad: adA } = parseMessage(initiatorMessage);
	const msgA = lvCat(ya, adA);
	const g = calculateGenerator(p.password, p.ci, p.sid);
	const yb = scalarMult(scalar, g);
	assertNotReflected(ya, yb);
	const msgB = lvCat(yb, p.ad);
	// B MUST abort if K = G.I (scalarMultVfy throws).
	const k = scalarMultVfy(scalar, ya);
	const isk = deriveIsk(p.sid, k, msgA, msgB);
	return {
		message: msgB.slice(),
		isk,
		peerAd: adA,
		transcript: {
			sid: p.sid.slice(),
			initiatorMessage: msgA,
			responderMessage: msgB.slice(),
		},
	};
}
