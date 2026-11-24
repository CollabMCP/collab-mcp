// CPace (draft-irtf-cfrg-cpace-21, CPACE-RISTR255-SHA512) with explicit key
// confirmation: role-bound, single-use session objects (spec/pake.md).
// Implemented in Rust (packages/crypto/crate/src/pake); this file validates
// argument types, mirrors the object model of the TypeScript implementation and
// translates errors.
//
//   initiator (types the code)                 responder (window owner)
//   a = cpaceInitiator(params)
//   a.message (MSGa)            -------->
//                                              b = cpaceResponder(params, MSGa)
//                               <--------      b.message (MSGb), b.confirmationTag (Tb)
//   a.receive(MSGb, Tb)  verifies Tb first,
//   and only then returns Ta
//   Ta                          -------->
//                                              b.verify(Ta)
//
// The ISK never leaves the WebAssembly module.

import { isBytes } from "./bytes.ts";
import { CpaceError, callCpace, toCpaceError } from "./errors.ts";
import type {
	CpaceInitiatorHandle,
	CpaceResponderHandle,
} from "./generated/prod/collab_crypto.js";
import { raw } from "./wasm.ts";

/** Cipher suite name as used in the draft (Section 5). */
export const CPACE_SUITE = "CPACE-RISTR255-SHA512";
/** Draft revision this implementation follows and whose test vectors it passes. */
export const CPACE_DRAFT = "draft-irtf-cfrg-cpace-21";

/** Length of a confirmation tag (HMAC-SHA-512 output). */
export const CONFIRMATION_TAG_LENGTH = 64;

/** Number of secret digits in a connect code (e.g. `8741` in `bob#25-8741`). */
export const CONNECT_SECRET_DIGITS = 4;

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

/** Result of CpaceInitiator.receive. */
export type CpaceInitiatorResult =
	| {
			readonly ok: true;
			/** Ta: send it to the responder. Only produced after Tb was verified. */
			readonly confirmationTag: Uint8Array;
			/** ADb, authenticated by the run. Parse strictly and check it is not your own. */
			readonly peerAd: Uint8Array;
	  }
	| { readonly ok: false; readonly error: CpaceError };

/** Result of CpaceResponder.verify. */
export type CpaceResponderResult =
	| {
			readonly ok: true;
			/** ADa, authenticated by the run. Parse strictly and check it is not your own. */
			readonly peerAd: Uint8Array;
	  }
	| { readonly ok: false };

/**
 * Converts the secret part of a connect code into the CPace password (PRS).
 * Accepts exactly 4 ASCII digits and returns their ASCII bytes (which is also
 * their RFC 8265 OpaqueString encoding). Any other input is rejected.
 */
export function connectSecretToPassword(digits: string): Uint8Array {
	// The length is checked here so that an oversized string is never copied
	// into the WebAssembly module; the Rust code checks the content.
	if (typeof digits !== "string" || digits.length !== CONNECT_SECRET_DIGITS) {
		throw new CpaceError(
			"INVALID_PARAMS",
			`connect secret must be exactly ${CONNECT_SECRET_DIGITS} ASCII digits`,
		);
	}
	return callCpace(() => raw.connectSecretToPassword(digits));
}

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

/**
 * Validates caller parameters in the order of the TypeScript implementation.
 * The Rust code checks the lengths again; the type checks can only happen here.
 */
function checkParams(params: CpaceParams): CpaceParams {
	if (typeof params !== "object" || params === null) {
		throw new CpaceError("INVALID_PARAMS", "params must be an object");
	}
	const L = CPACE_LIMITS;
	return {
		password: checkBytes(params.password, "password", 1, L.maxPasswordLength),
		sid: checkBytes(params.sid, "sid", L.minSidLength, L.maxSidLength),
		ci: checkBytes(params.ci, "ci", 0, L.maxCiLength),
		ad: checkBytes(params.ad, "ad", L.minAdLength, L.maxAdLength),
	};
}

/**
 * Bounds on what is copied into the WebAssembly module for untrusted peer
 * input. A valid message is at most 1 + 32 + 2 + 4096 bytes and every parse
 * decision is made within that prefix, so a longer message fails the same way
 * when only its first bytes are passed on ("trailing bytes" at the latest). A
 * tag of any length other than 64 never matches.
 */
const MAX_MESSAGE_BYTES_PASSED = 4200;
const MAX_TAG_BYTES_PASSED = CONFIRMATION_TAG_LENGTH + 1;

function bounded(bytes: Uint8Array, max: number): Uint8Array {
	return bytes.length > max ? bytes.subarray(0, max) : bytes;
}

const TOKEN = Symbol("CpaceSession");
const INSPECT = Symbol.for("nodejs.util.inspect.custom");
const EMPTY = new Uint8Array(0);

function checkToken(token: symbol, name: string): void {
	if (token !== TOKEN) {
		throw new CpaceError(
			"INVALID_PARAMS",
			`${name} cannot be constructed directly`,
		);
	}
}

/**
 * Initiator side of one CPace run (the device whose user types the code).
 * Opaque: the secret scalar lives only in WebAssembly memory and is never
 * serialized or printed. Single use: the first receive() call removes and
 * zeroizes the scalar, whether it succeeds or fails, so each object allows one
 * guess.
 */
export class CpaceInitiator {
	#handle: CpaceInitiatorHandle | undefined;
	readonly #message: Uint8Array;

	/** @internal Use cpaceInitiator. */
	constructor(token: symbol, handle: CpaceInitiatorHandle) {
		checkToken(token, "CpaceInitiator");
		this.#handle = handle;
		this.#message = handle.message();
	}

	/** MSGa = lv_cat(Ya, ADa), to send to the responder. Returns a copy. */
	get message(): Uint8Array {
		return this.#message.slice();
	}

	/** True once receive() has been called. */
	get consumed(): boolean {
		return this.#handle === undefined;
	}

	/**
	 * Processes the responder's MSGb and confirmation tag Tb. Verifies Tb first;
	 * only on success computes and returns this side's tag Ta and the peer's AD.
	 * Never throws on bad peer input: any failure (malformed message, invalid
	 * point, reflection, wrong tag, second call) returns { ok: false, error }.
	 */
	receive(
		responderMessage: Uint8Array,
		responderTag: Uint8Array,
	): CpaceInitiatorResult {
		const handle = this.#handle;
		if (handle === undefined) {
			return {
				ok: false,
				error: new CpaceError(
					"STATE_CONSUMED",
					"CpaceInitiator was already used",
				),
			};
		}
		this.#handle = undefined;
		try {
			if (!isBytes(responderMessage)) {
				handle.discard();
				return {
					ok: false,
					error: new CpaceError(
						"INVALID_MESSAGE",
						"message must be a Uint8Array",
					),
				};
			}
			// A tag that is not a byte array can never match; an empty one fails the
			// same way, after the message has been processed.
			const tag = isBytes(responderTag) ? responderTag : EMPTY;
			const out = handle.receive(
				bounded(responderMessage, MAX_MESSAGE_BYTES_PASSED),
				bounded(tag, MAX_TAG_BYTES_PASSED),
			);
			return {
				ok: true,
				confirmationTag: out.slice(0, CONFIRMATION_TAG_LENGTH),
				peerAd: out.slice(CONFIRMATION_TAG_LENGTH),
			};
		} catch (thrown) {
			const error = toCpaceError(thrown);
			if (error === undefined) throw thrown;
			return { ok: false, error };
		} finally {
			// Releases the WebAssembly object now instead of at garbage collection.
			handle.free();
		}
	}

	toJSON(): string {
		return "[CpaceInitiator]";
	}

	toString(): string {
		return "[CpaceInitiator]";
	}

	[INSPECT](): string {
		return "[CpaceInitiator]";
	}
}

/**
 * Responder side of one CPace run (the device that owns the connect window).
 * Holds no key material: the ISK is erased right after MSGb, Tb and the
 * expected Ta are computed, inside the WebAssembly module. Single use: verify()
 * works once; any later call returns { ok: false }.
 */
export class CpaceResponder {
	#handle: CpaceResponderHandle | undefined;
	readonly #message: Uint8Array;
	readonly #tag: Uint8Array;

	/** @internal Use cpaceResponder. */
	constructor(token: symbol, handle: CpaceResponderHandle) {
		checkToken(token, "CpaceResponder");
		this.#handle = handle;
		this.#message = handle.message();
		this.#tag = handle.confirmationTag();
	}

	/** MSGb = lv_cat(Yb, ADb), to send to the initiator. Returns a copy. */
	get message(): Uint8Array {
		return this.#message.slice();
	}

	/** Tb, to send to the initiator together with MSGb. Returns a copy. */
	get confirmationTag(): Uint8Array {
		return this.#tag.slice();
	}

	/** True once verify() has been called. */
	get consumed(): boolean {
		return this.#handle === undefined;
	}

	/**
	 * Verifies the initiator's tag Ta (constant time). On success returns the
	 * initiator's AD. Single use: a second call returns { ok: false }.
	 */
	verify(initiatorTag: Uint8Array): CpaceResponderResult {
		const handle = this.#handle;
		if (handle === undefined) return { ok: false };
		this.#handle = undefined;
		try {
			// A tag that is not a byte array can never match.
			const peerAd = isBytes(initiatorTag)
				? handle.verify(bounded(initiatorTag, MAX_TAG_BYTES_PASSED))
				: undefined;
			return peerAd === undefined ? { ok: false } : { ok: true, peerAd };
		} finally {
			// Zeroizes the expected tag and releases the WebAssembly object now.
			handle.free();
		}
	}

	toJSON(): string {
		return "[CpaceResponder]";
	}

	toString(): string {
		return "[CpaceResponder]";
	}

	[INSPECT](): string {
		return "[CpaceResponder]";
	}
}

/**
 * Starts a run as initiator (the device whose user typed the code). Send
 * `message` to the responder, then pass its reply to `receive`.
 * Throws CpaceError (INVALID_PARAMS) on malformed params.
 */
export function cpaceInitiator(params: CpaceParams): CpaceInitiator {
	const p = checkParams(params);
	return new CpaceInitiator(
		TOKEN,
		callCpace(() => raw.cpaceInitiator(p.password, p.sid, p.ci, p.ad)),
	);
}

/**
 * Answers a run as responder (the device that owns the connect window): send
 * `message` and `confirmationTag` together to the initiator, then pass the
 * initiator's tag to `verify`. Throws CpaceError on malformed params or an
 * invalid initiator message (abort; the connect window must be closed).
 */
export function cpaceResponder(
	params: CpaceParams,
	initiatorMessage: Uint8Array,
): CpaceResponder {
	const p = checkParams(params);
	if (!isBytes(initiatorMessage)) {
		throw new CpaceError("INVALID_MESSAGE", "message must be a Uint8Array");
	}
	return new CpaceResponder(
		TOKEN,
		callCpace(() =>
			raw.cpaceResponder(
				p.password,
				p.sid,
				p.ci,
				p.ad,
				bounded(initiatorMessage, MAX_MESSAGE_BYTES_PASSED),
			),
		),
	);
}

// ---- module-internal (not exported from index.ts) ----

/** Internal: validated params for the test-only scalar injection helpers. */
export function checkedParams(params: CpaceParams): CpaceParams {
	return checkParams(params);
}

/** Internal: wraps a WebAssembly initiator session (test-only scalar injection). */
export function initiatorFromHandle(
	handle: CpaceInitiatorHandle,
): CpaceInitiator {
	return new CpaceInitiator(TOKEN, handle);
}

/** Internal: wraps a WebAssembly responder session (test-only scalar injection). */
export function responderFromHandle(
	handle: CpaceResponderHandle,
): CpaceResponder {
	return new CpaceResponder(TOKEN, handle);
}
