// Explicit key confirmation, as recommended in draft-irtf-cfrg-cpace-21 Section 10.4:
//   mac_key = H.hash(b"CPaceMac" || sid || ISK)
//   Ta = MAC(mac_key, lv_cat(Ya, ADa))   (= MSGa, sent by the initiator)
//   Tb = MAC(mac_key, lv_cat(Yb, ADb))   (= MSGb, sent by the responder)
// with H = SHA-512 and MAC = HMAC-SHA-512.
//
// Each party MACs the message it sent, so Ta and Tb differ only as long as
// MSGa and MSGb differ. If an attacker reflects MSGa back as MSGb, the two tags
// are equal and a reflected Ta would pass as Tb. Three independent checks
// prevent this: the receiver rejects a message carrying its own point
// (cpace.ts, REFLECTION), the functions below refuse a transcript with
// MSGa == MSGb, and the message order (session.ts) makes the initiator verify
// Tb before it ever sends Ta.
//
// Internal module: callers use the role-bound session objects in session.ts,
// which choose the peer role themselves.

import { hmac } from "@noble/hashes/hmac.js";
import { sha512 } from "@noble/hashes/sha2.js";
import { clean, concatBytes, isBytes } from "@noble/hashes/utils.js";
import {
	type CpaceRole,
	type CpaceTranscript,
	ISK_LENGTH,
	publicBytesEqual,
} from "./cpace.ts";
import { CpaceError } from "./errors.ts";

/** Length of a confirmation tag (HMAC-SHA-512 output). */
export const CONFIRMATION_TAG_LENGTH = 64;

const MAC_LABEL = new TextEncoder().encode("CPaceMac");

function checkInputs(
	isk: Uint8Array,
	role: CpaceRole,
	transcript: CpaceTranscript,
): void {
	if (!isBytes(isk) || isk.length !== ISK_LENGTH) {
		throw new CpaceError("INVALID_PARAMS", "isk must be 64 bytes");
	}
	if (role !== "initiator" && role !== "responder") {
		throw new CpaceError(
			"INVALID_PARAMS",
			"role must be initiator or responder",
		);
	}
	if (
		typeof transcript !== "object" ||
		transcript === null ||
		!isBytes(transcript.sid) ||
		!isBytes(transcript.initiatorMessage) ||
		!isBytes(transcript.responderMessage)
	) {
		throw new CpaceError("INVALID_PARAMS", "invalid transcript");
	}
	if (
		publicBytesEqual(transcript.initiatorMessage, transcript.responderMessage)
	) {
		throw new CpaceError("REFLECTION", "MSGa and MSGb are identical");
	}
}

/**
 * @internal Computes the confirmation tag sent by the party with `role`: the
 * initiator sends confirmationTag(isk, "initiator", t), the responder sends
 * confirmationTag(isk, "responder", t). Throws REFLECTION if MSGa == MSGb.
 */
export function confirmationTag(
	isk: Uint8Array,
	role: CpaceRole,
	transcript: CpaceTranscript,
): Uint8Array {
	checkInputs(isk, role, transcript);
	const keyInput = concatBytes(MAC_LABEL, transcript.sid, isk);
	const macKey = sha512(keyInput);
	const message =
		role === "initiator"
			? transcript.initiatorMessage
			: transcript.responderMessage;
	const tag = hmac(sha512, macKey, message);
	clean(keyInput, macKey);
	return tag;
}

/** Constant-time equality for byte strings (length is not secret). */
export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
	if (!isBytes(a) || !isBytes(b) || a.length !== b.length) return false;
	let diff = 0;
	for (let i = 0; i < a.length; i++) {
		diff |= (a[i] as number) ^ (b[i] as number);
	}
	return diff === 0;
}

/**
 * @internal Verifies a tag received from the peer whose role is `peerRole`.
 * Returns false on any mismatch (including wrong length) and on a transcript
 * with MSGa == MSGb (reflection).
 */
export function verifyConfirmation(
	isk: Uint8Array,
	peerRole: CpaceRole,
	transcript: CpaceTranscript,
	tag: Uint8Array,
): boolean {
	let expected: Uint8Array;
	try {
		expected = confirmationTag(isk, peerRole, transcript);
	} catch (e) {
		if (e instanceof CpaceError && e.code === "REFLECTION") return false;
		throw e;
	}
	const ok = constantTimeEqual(expected, tag);
	clean(expected);
	return ok;
}
