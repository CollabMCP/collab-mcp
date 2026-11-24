// String utilities from draft-irtf-cfrg-cpace-21, Section 6.3 and Appendix A.
// Internal module: not re-exported from the package entry point.

import { concatBytes } from "@noble/hashes/utils.js";
import { CpaceError } from "./errors.ts";

/** LEB128 encoding of a non-negative integer length (draft A.1.1). */
export function leb128(length: number): Uint8Array {
	if (!Number.isSafeInteger(length) || length < 0) {
		throw new CpaceError("INVALID_PARAMS", "invalid length");
	}
	const out: number[] = [];
	let n = length;
	while (true) {
		if (n < 128) {
			out.push(n);
		} else {
			out.push((n & 0x7f) + 0x80);
		}
		n = Math.floor(n / 128);
		if (n === 0) break;
	}
	return Uint8Array.from(out);
}

/** prepend_len(data): LEB128(len(data)) || data. */
export function prependLen(data: Uint8Array): Uint8Array {
	return concatBytes(leb128(data.length), data);
}

/** lv_cat(a0, a1, ...): concatenation of prepend_len(ai). */
export function lvCat(...args: Uint8Array[]): Uint8Array {
	return concatBytes(...args.map(prependLen));
}

/** transcript_ir(Ya, ADa, Yb, ADb) = lv_cat(Ya, ADa) || lv_cat(Yb, ADb). */
export function transcriptIr(
	ya: Uint8Array,
	adA: Uint8Array,
	yb: Uint8Array,
	adB: Uint8Array,
): Uint8Array {
	return concatBytes(lvCat(ya, adA), lvCat(yb, adB));
}

/** zero_bytes(n). */
export function zeroBytes(n: number): Uint8Array {
	return new Uint8Array(n);
}

/**
 * generator_string(DSI, PRS, CI, sid, s_in_bytes) (draft Section 8.1 / A.2):
 * lv_cat(DSI, PRS, zero_bytes(len_zpad), CI, sid) with
 * len_zpad = max(0, s_in_bytes - 1 - len(prepend_len(PRS)) - len(prepend_len(DSI))).
 */
export function generatorString(
	dsi: Uint8Array,
	prs: Uint8Array,
	ci: Uint8Array,
	sid: Uint8Array,
	sInBytes: number,
): Uint8Array {
	const lenZpad = Math.max(
		0,
		sInBytes -
			1 -
			(leb128(prs.length).length + prs.length) -
			(leb128(dsi.length).length + dsi.length),
	);
	return lvCat(dsi, prs, zeroBytes(lenZpad), ci, sid);
}

/**
 * Strict decoder for one prepend_len field at `offset`. Rejects truncated input,
 * non-minimal LEB128 encodings and lengths above `maxLength`, so every accepted
 * byte string has exactly one parse and re-encodes to itself.
 */
export function readLv(
	bytes: Uint8Array,
	offset: number,
	maxLength: number,
): { value: Uint8Array; next: number } {
	let length = 0;
	let shift = 0;
	let pos = offset;
	while (true) {
		if (pos >= bytes.length) {
			throw new CpaceError("INVALID_MESSAGE", "truncated length prefix");
		}
		const b = bytes[pos] as number;
		pos += 1;
		// Lengths are bounded far below 2^28, so at most 4 LEB128 bytes are accepted.
		if (shift > 21) {
			throw new CpaceError("INVALID_MESSAGE", "length prefix too long");
		}
		length += (b & 0x7f) * 2 ** shift;
		if ((b & 0x80) === 0) {
			// Minimal encoding: a continuation byte must not be followed by a zero final byte.
			if (b === 0 && shift > 0) {
				throw new CpaceError("INVALID_MESSAGE", "non-minimal length prefix");
			}
			break;
		}
		shift += 7;
	}
	if (length > maxLength) {
		throw new CpaceError("INVALID_MESSAGE", "field too long");
	}
	if (pos + length > bytes.length) {
		throw new CpaceError("INVALID_MESSAGE", "truncated field");
	}
	return { value: bytes.slice(pos, pos + length), next: pos + length };
}
