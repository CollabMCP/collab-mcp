//! String utilities from draft-irtf-cfrg-cpace-21, Section 6.3 and Appendix A.

use zeroize::Zeroizing;

use super::errors::CpaceError;

/// Appends the LEB128 encoding of a length (draft A.1.1).
fn push_leb128(mut length: usize, out: &mut Vec<u8>) {
    loop {
        if length < 128 {
            out.push(length as u8);
        } else {
            out.push((length & 0x7f) as u8 | 0x80);
        }
        length >>= 7;
        if length == 0 {
            break;
        }
    }
}

/// Number of bytes of `prepend_len(data)` for data of the given length.
fn prepend_len_size(length: usize) -> usize {
    let mut prefix = 1;
    let mut rest = length >> 7;
    while rest != 0 {
        prefix += 1;
        rest >>= 7;
    }
    prefix + length
}

/// Appends `prepend_len(data)`: `LEB128(len(data)) || data`.
pub(crate) fn push_prepend_len(data: &[u8], out: &mut Vec<u8>) {
    push_leb128(data.len(), out);
    out.extend_from_slice(data);
}

/// `lv_cat(a0, a1, ...)`: concatenation of `prepend_len(ai)`.
pub(crate) fn lv_cat(parts: &[&[u8]]) -> Vec<u8> {
    let size = parts.iter().map(|p| prepend_len_size(p.len())).sum();
    let mut out = Vec::with_capacity(size);
    for part in parts {
        push_prepend_len(part, &mut out);
    }
    out
}

/// `generator_string(DSI, PRS, CI, sid, s_in_bytes)` (draft Section 8.1 / A.2):
/// `lv_cat(DSI, PRS, zero_bytes(len_zpad), CI, sid)` with
/// `len_zpad = max(0, s_in_bytes - 1 - len(prepend_len(PRS)) - len(prepend_len(DSI)))`.
///
/// The result contains the password. It is allocated once with its exact size (so no
/// reallocation leaves a copy behind) and zeroized on drop.
pub(crate) fn generator_string(
    dsi: &[u8],
    prs: &[u8],
    ci: &[u8],
    sid: &[u8],
    s_in_bytes: usize,
) -> Zeroizing<Vec<u8>> {
    let len_zpad = s_in_bytes
        .saturating_sub(1)
        .saturating_sub(prepend_len_size(prs.len()))
        .saturating_sub(prepend_len_size(dsi.len()));
    let size = prepend_len_size(dsi.len())
        + prepend_len_size(prs.len())
        + prepend_len_size(len_zpad)
        + prepend_len_size(ci.len())
        + prepend_len_size(sid.len());
    let mut out = Zeroizing::new(Vec::with_capacity(size));
    push_prepend_len(dsi, &mut out);
    push_prepend_len(prs, &mut out);
    push_leb128(len_zpad, &mut out);
    let zpad_end = out.len() + len_zpad;
    out.resize(zpad_end, 0);
    push_prepend_len(ci, &mut out);
    push_prepend_len(sid, &mut out);
    debug_assert_eq!(out.len(), size);
    out
}

/// Strict decoder for one `prepend_len` field at `offset`. Rejects truncated input,
/// non-minimal LEB128 encodings and lengths above `max_length`, so every accepted byte
/// string has exactly one parse and re-encodes to itself. Returns the field and the offset
/// after it.
pub(crate) fn read_lv(
    bytes: &[u8],
    offset: usize,
    max_length: usize,
) -> Result<(&[u8], usize), CpaceError> {
    let mut length: usize = 0;
    let mut shift: u32 = 0;
    let mut pos = offset;
    loop {
        let Some(&b) = bytes.get(pos) else {
            return Err(CpaceError::invalid_message("truncated length prefix"));
        };
        pos += 1;
        // Lengths are bounded far below 2^28, so at most 4 LEB128 bytes are accepted.
        if shift > 21 {
            return Err(CpaceError::invalid_message("length prefix too long"));
        }
        length += usize::from(b & 0x7f) << shift;
        if b & 0x80 == 0 {
            // Minimal encoding: a continuation byte must not be followed by a zero final byte.
            if b == 0 && shift > 0 {
                return Err(CpaceError::invalid_message("non-minimal length prefix"));
            }
            break;
        }
        shift += 7;
    }
    if length > max_length {
        return Err(CpaceError::invalid_message("field too long"));
    }
    // `pos <= bytes.len()` and `length < 2^28`, so the sum cannot overflow.
    let end = pos + length;
    let Some(value) = bytes.get(pos..end) else {
        return Err(CpaceError::invalid_message("truncated field"));
    };
    Ok((value, end))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pake::errors::CpaceErrorCode;
    use crate::test_util::{hex, vectors};

    fn prepend_len(data: &[u8]) -> Vec<u8> {
        let mut out = Vec::new();
        push_prepend_len(data, &mut out);
        out
    }

    #[test]
    fn draft_vectors_prepend_len_lv_cat_transcript() {
        let v = vectors("cpace-ristretto255-sha512.json");
        let e = &v["encoding"];
        for c in e["prependLen"].as_array().unwrap() {
            if let Some(input) = c["input"].as_str() {
                assert_eq!(prepend_len(&hex(input)), hex(c["output"].as_str().unwrap()));
            } else {
                let n = c["inputRange"].as_u64().unwrap() as usize;
                let data: Vec<u8> = (0..n).map(|i| i as u8).collect();
                let prefix = hex(c["outputPrefix"].as_str().unwrap());
                let out = prepend_len(&data);
                assert_eq!(out.len(), prepend_len_size(n));
                assert_eq!(out[..prefix.len()], prefix[..]);
                assert_eq!(out[prefix.len()..], data[..]);
            }
        }
        let inputs: Vec<Vec<u8>> = e["lvCat"]["inputs"]
            .as_array()
            .unwrap()
            .iter()
            .map(|s| hex(s.as_str().unwrap()))
            .collect();
        let parts: Vec<&[u8]> = inputs.iter().map(Vec::as_slice).collect();
        assert_eq!(lv_cat(&parts), hex(e["lvCat"]["output"].as_str().unwrap()));
        for c in e["transcriptIr"].as_array().unwrap() {
            let s = |name: &str| hex(c[name].as_str().unwrap());
            // transcript_ir(Ya, ADa, Yb, ADb) = lv_cat(Ya, ADa) || lv_cat(Yb, ADb)
            let mut transcript = lv_cat(&[&s("Ya"), &s("ADa")]);
            transcript.extend(lv_cat(&[&s("Yb"), &s("ADb")]));
            assert_eq!(transcript, s("output"));
        }
    }

    #[test]
    fn leb128_boundaries_round_trip() {
        for n in [0usize, 1, 127, 128, 129, 16383, 16384, 2097151, 2097152] {
            let data = vec![0xabu8; n];
            let encoded = prepend_len(&data);
            assert_eq!(encoded.len(), prepend_len_size(n));
            let (value, next) = read_lv(&encoded, 0, usize::MAX >> 4).unwrap();
            assert_eq!(value, &data[..]);
            assert_eq!(next, encoded.len());
        }
    }

    #[test]
    fn read_lv_is_strict() {
        let err = |bytes: &[u8], max: usize| {
            let e = read_lv(bytes, 0, max).unwrap_err();
            assert_eq!(e.code(), CpaceErrorCode::InvalidMessage);
            e.message()
        };
        assert_eq!(err(&[], 10), "truncated length prefix");
        assert_eq!(err(&[0x80], 10), "truncated length prefix");
        assert_eq!(err(&[0x05, 1, 2], 10), "truncated field");
        assert_eq!(err(&[0x0b], 10), "field too long");
        assert_eq!(err(&[0x80, 0x00], 10), "non-minimal length prefix");
        assert_eq!(err(&[0x83, 0x00, 1, 2, 3], 10), "non-minimal length prefix");
        assert_eq!(
            err(&[0xff, 0xff, 0xff, 0xff, 0x01], 1_000_000_000),
            "length prefix too long"
        );
        // A single zero byte is the minimal encoding of an empty field.
        assert_eq!(read_lv(&[0x00], 0, 10).unwrap(), (&[][..], 1));
        // Offsets past the end are a truncated prefix, not a panic.
        assert_eq!(
            read_lv(&[0x00], 5, 10).unwrap_err().message(),
            "truncated length prefix"
        );
    }
}
