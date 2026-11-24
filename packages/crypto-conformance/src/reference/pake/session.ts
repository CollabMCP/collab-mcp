// Role-bound, single-use CPace sessions with explicit key confirmation.
// This is the public API of the PAKE module. Message flow (see spec/pake.md):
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
// The ISK never leaves this module: each object picks the correct peer role for
// verification itself, and returns only the authenticated peer AD on success.

import { clean } from "@noble/hashes/utils.js";
import { confirmationTag, constantTimeEqual } from "./confirm.ts";
import {
	type CpaceParams,
	finishRaw,
	initiateRaw,
	respondRaw,
	sampleScalar,
} from "./cpace.ts";
import { CpaceError } from "./errors.ts";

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

const TOKEN = Symbol("CpaceSession");
const INSPECT = Symbol.for("nodejs.util.inspect.custom");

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
 * Opaque: the secret scalar sits in a private field and is never serialized or
 * printed. Single use: the first receive() call removes the scalar from the
 * object, whether it succeeds or fails, so each object allows one guess. The
 * scalar only becomes unreachable; memory is not wiped (spec/crypto.md section 9).
 */
export class CpaceInitiator {
	#scalar: bigint | undefined;
	readonly #sid: Uint8Array;
	readonly #message: Uint8Array;

	/** @internal Use cpaceInitiator. */
	constructor(
		token: symbol,
		scalar: bigint,
		sid: Uint8Array,
		message: Uint8Array,
	) {
		checkToken(token, "CpaceInitiator");
		this.#scalar = scalar;
		this.#sid = sid;
		this.#message = message;
	}

	/** MSGa = lv_cat(Ya, ADa), to send to the responder. Returns a copy. */
	get message(): Uint8Array {
		return this.#message.slice();
	}

	/** True once receive() has been called. */
	get consumed(): boolean {
		return this.#scalar === undefined;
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
		const scalar = this.#scalar;
		if (scalar === undefined) {
			return {
				ok: false,
				error: new CpaceError(
					"STATE_CONSUMED",
					"CpaceInitiator was already used",
				),
			};
		}
		this.#scalar = undefined;
		let isk: Uint8Array | undefined;
		let expected: Uint8Array | undefined;
		try {
			const raw = finishRaw(scalar, this.#sid, this.#message, responderMessage);
			isk = raw.isk;
			// The peer is the responder: its tag MACs MSGb.
			expected = confirmationTag(isk, "responder", raw.transcript);
			if (!constantTimeEqual(expected, responderTag)) {
				return {
					ok: false,
					error: new CpaceError(
						"CONFIRMATION_FAILED",
						"responder confirmation tag is invalid",
					),
				};
			}
			const tag = confirmationTag(isk, "initiator", raw.transcript);
			return { ok: true, confirmationTag: tag, peerAd: raw.peerAd };
		} catch (e) {
			if (e instanceof CpaceError) return { ok: false, error: e };
			throw e;
		} finally {
			if (isk) clean(isk);
			if (expected) clean(expected);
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
 * expected Ta are computed. Single use: verify() works once; any later call
 * returns { ok: false }.
 */
export class CpaceResponder {
	readonly #message: Uint8Array;
	readonly #tag: Uint8Array;
	#expectedPeerTag: Uint8Array | undefined;
	readonly #peerAd: Uint8Array;

	/** @internal Use cpaceResponder. */
	constructor(
		token: symbol,
		message: Uint8Array,
		tag: Uint8Array,
		expectedPeerTag: Uint8Array,
		peerAd: Uint8Array,
	) {
		checkToken(token, "CpaceResponder");
		this.#message = message;
		this.#tag = tag;
		this.#expectedPeerTag = expectedPeerTag;
		this.#peerAd = peerAd;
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
		return this.#expectedPeerTag === undefined;
	}

	/**
	 * Verifies the initiator's tag Ta (constant time). On success returns the
	 * initiator's AD. Single use: a second call returns { ok: false }.
	 */
	verify(initiatorTag: Uint8Array): CpaceResponderResult {
		const expected = this.#expectedPeerTag;
		if (expected === undefined) return { ok: false };
		this.#expectedPeerTag = undefined;
		const ok = constantTimeEqual(expected, initiatorTag);
		clean(expected);
		return ok ? { ok: true, peerAd: this.#peerAd.slice() } : { ok: false };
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

/** @internal Scalar injection is for test vectors only. */
export function cpaceInitiatorWithScalar(
	params: CpaceParams,
	scalar: bigint,
): CpaceInitiator {
	const { message, sid } = initiateRaw(params, scalar);
	return new CpaceInitiator(TOKEN, scalar, sid, message);
}

/** @internal Scalar injection is for test vectors only. */
export function cpaceResponderWithScalar(
	params: CpaceParams,
	initiatorMessage: Uint8Array,
	scalar: bigint,
): CpaceResponder {
	const raw = respondRaw(params, initiatorMessage, scalar);
	try {
		const tag = confirmationTag(raw.isk, "responder", raw.transcript);
		// The peer is the initiator: its tag MACs MSGa.
		const expected = confirmationTag(raw.isk, "initiator", raw.transcript);
		return new CpaceResponder(TOKEN, raw.message, tag, expected, raw.peerAd);
	} finally {
		clean(raw.isk);
	}
}

/**
 * Starts a run as initiator (the device whose user typed the code). Send
 * `message` to the responder, then pass its reply to `receive`.
 * Throws CpaceError (INVALID_PARAMS) on malformed params.
 */
export function cpaceInitiator(params: CpaceParams): CpaceInitiator {
	return cpaceInitiatorWithScalar(params, sampleScalar());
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
	return cpaceResponderWithScalar(params, initiatorMessage, sampleScalar());
}
