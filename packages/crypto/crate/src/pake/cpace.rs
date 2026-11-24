//! CPace (draft-irtf-cfrg-cpace-21), cipher suite CPACE-RISTR255-SHA512,
//! initiator-responder setting (`transcript_ir`). Internal core: the public API is the
//! role-bound session objects in `session.rs`.
//!
//! ```text
//! A (initiator) -> B (responder): MSGa = lv_cat(Ya, ADa)
//! B (responder) -> A (initiator): MSGb = lv_cat(Yb, ADb)
//! ISK = SHA-512(lv_cat(DSI || "_ISK", sid, K) || MSGa || MSGb)
//! ```

use curve25519_dalek::ristretto::{CompressedRistretto, RistrettoPoint};
use curve25519_dalek::scalar::Scalar;
use curve25519_dalek::traits::IsIdentity;
use sha2::{Digest, Sha512};
use subtle::ConstantTimeEq;
use zeroize::{Zeroize, Zeroizing};

use super::encoding::{generator_string, lv_cat, read_lv};
use super::errors::{CpaceError, CpaceErrorCode};
use crate::bytes::fill_random;

/// Cipher suite name as used in the draft (Section 5).
pub const CPACE_SUITE: &str = "CPACE-RISTR255-SHA512";
/// Draft revision this implementation follows and whose test vectors it passes.
pub const CPACE_DRAFT: &str = "draft-irtf-cfrg-cpace-21";

/// `G_Ristretto255.DSI`
const DSI: &[u8] = b"CPaceRistretto255";
/// `G.DSI || b"_ISK"`
const DSI_ISK: &[u8] = b"CPaceRistretto255_ISK";
/// `H.s_in_bytes` for SHA-512.
const SHA512_BLOCK_BYTES: usize = 128;
/// `G_Ristretto255.field_size_bytes`
pub(crate) const FIELD_SIZE_BYTES: usize = 32;
/// Size of the ISK (`H.b_in_bytes` for SHA-512).
pub(crate) const ISK_LENGTH: usize = 64;

/// Input limits (local policy, not from the draft): bound work on untrusted input.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CpaceLimits {
    /// Minimum sid length.
    pub min_sid_length: usize,
    /// Maximum sid length.
    pub max_sid_length: usize,
    /// Maximum CI length.
    pub max_ci_length: usize,
    /// Minimum AD length, own and peer: an empty AD is never valid in this application.
    pub min_ad_length: usize,
    /// Maximum AD length, own and peer.
    pub max_ad_length: usize,
    /// Maximum password length.
    pub max_password_length: usize,
}

/// The limits enforced by this module.
pub const CPACE_LIMITS: CpaceLimits = CpaceLimits {
    min_sid_length: 16,
    max_sid_length: 1024,
    max_ci_length: 4096,
    min_ad_length: 1,
    max_ad_length: 4096,
    max_password_length: 1024,
};

/// Inputs both parties supply; each side passes its own associated data in `ad`.
#[derive(Clone, Copy)]
pub struct CpaceParams<'a> {
    /// PRS: the shared low-entropy secret (see `connect_secret_to_password`).
    pub password: &'a [u8],
    /// Session identifier; must be identical on both sides.
    pub sid: &'a [u8],
    /// Channel identifier; must be identical on both sides. Not sent on the wire.
    pub ci: &'a [u8],
    /// This party's associated data (ADa for the initiator, ADb for the responder). Sent
    /// in clear.
    pub ad: &'a [u8],
}

/// A CPace secret scalar in `[1, group_order)`, zeroized on drop.
pub(crate) type SecretScalar = Zeroizing<Scalar>;

/// Raw outcome of a CPace run, before key confirmation. Never part of the public API.
pub(crate) struct RawResult {
    /// Intermediate session key.
    pub(crate) isk: Zeroizing<[u8; ISK_LENGTH]>,
    /// The peer's associated data (ADb for the initiator, ADa for the responder).
    pub(crate) peer_ad: Vec<u8>,
    /// MSGa = lv_cat(Ya, ADa)
    pub(crate) initiator_message: Vec<u8>,
    /// MSGb = lv_cat(Yb, ADb)
    pub(crate) responder_message: Vec<u8>,
}

fn check_length(
    value: &[u8],
    min: usize,
    max: usize,
    message: &'static str,
) -> Result<(), CpaceError> {
    if value.len() < min || value.len() > max {
        return Err(CpaceError::invalid_params(message));
    }
    Ok(())
}

/// Validates caller parameters (same order and messages as the TypeScript module).
pub(crate) fn check_params(params: &CpaceParams<'_>) -> Result<(), CpaceError> {
    let l = CPACE_LIMITS;
    check_length(
        params.password,
        1,
        l.max_password_length,
        "password length must be in [1, 1024]",
    )?;
    check_length(
        params.sid,
        l.min_sid_length,
        l.max_sid_length,
        "sid length must be in [16, 1024]",
    )?;
    check_length(
        params.ci,
        0,
        l.max_ci_length,
        "ci length must be in [0, 4096]",
    )?;
    check_length(
        params.ad,
        l.min_ad_length,
        l.max_ad_length,
        "ad length must be in [1, 4096]",
    )
}

/// `G.calculate_generator(H, PRS, CI, sid)` for ristretto255 (draft Section 8.3). The
/// generator is equivalent to the password, so it is zeroized on drop like the generator
/// string and its hash.
fn calculate_generator(prs: &[u8], ci: &[u8], sid: &[u8]) -> Zeroizing<RistrettoPoint> {
    let gen_str = generator_string(DSI, prs, ci, sid, SHA512_BLOCK_BYTES);
    let mut hash = Sha512::digest(&gen_str[..]);
    let mut uniform = Zeroizing::new([0u8; 2 * FIELD_SIZE_BYTES]);
    uniform.copy_from_slice(&hash);
    hash.as_mut_slice().zeroize();
    Zeroizing::new(RistrettoPoint::from_uniform_bytes(&uniform))
}

/// `G.sample_scalar()` as recommended in draft Section 8.3: 32 random bytes with the bits
/// above `group_size_bits` (252) cleared, read little-endian. The result is always below
/// the group order; zero is resampled.
pub(crate) fn sample_scalar() -> SecretScalar {
    loop {
        let mut bytes = Zeroizing::new([0u8; 32]);
        fill_random(&mut bytes[..]);
        bytes[31] &= 0x0f;
        if let Ok(scalar) = scalar_from_bytes(&bytes[..]) {
            return scalar;
        }
    }
}

/// Little-endian 32-byte scalar; must be in `[1, group_order)`.
pub(crate) fn scalar_from_bytes(bytes: &[u8]) -> Result<SecretScalar, CpaceError> {
    let bytes: &[u8; 32] = bytes
        .try_into()
        .map_err(|_| CpaceError::invalid_params("scalar must be 32 bytes"))?;
    let out_of_range = CpaceError::invalid_params("scalar out of range");
    let scalar = Zeroizing::new(
        Option::<Scalar>::from(Scalar::from_canonical_bytes(*bytes)).ok_or(out_of_range)?,
    );
    if bool::from(scalar.ct_eq(&Scalar::ZERO)) {
        return Err(out_of_range);
    }
    Ok(scalar)
}

/// `G.scalar_mult(y, g)`: `encode(y * g)`. Constant time in `y` and `g`.
fn scalar_mult(y: &Scalar, g: &RistrettoPoint) -> [u8; FIELD_SIZE_BYTES] {
    (g * y).compress().to_bytes()
}

/// `G.scalar_mult_vfy(y, X)`: decodes `X` and returns `encode(y * decode(X))`. Where the
/// draft returns `G.I` (invalid encoding or identity result), this fails with
/// `INVALID_POINT` so the caller aborts.
fn scalar_mult_vfy(
    y: &Scalar,
    x: &[u8; FIELD_SIZE_BYTES],
) -> Result<Zeroizing<[u8; FIELD_SIZE_BYTES]>, CpaceError> {
    let point = CompressedRistretto(*x)
        .decompress()
        .ok_or(CpaceError::invalid_point("invalid ristretto255 encoding"))?;
    let k = Zeroizing::new(point * y);
    if k.is_identity() {
        return Err(CpaceError::invalid_point("identity element"));
    }
    Ok(Zeroizing::new(k.compress().to_bytes()))
}

/// Parses `MSG = lv_cat(Y, AD)` strictly (canonical, no trailing bytes, point of exactly
/// 32 bytes, AD of 1 to `max_ad_length` bytes).
pub(crate) fn parse_message(
    message: &[u8],
) -> Result<(&[u8; FIELD_SIZE_BYTES], &[u8]), CpaceError> {
    let (y, next) = read_lv(message, 0, FIELD_SIZE_BYTES)?;
    let y: &[u8; FIELD_SIZE_BYTES] = y
        .try_into()
        .map_err(|_| CpaceError::invalid_message("point must be 32 bytes"))?;
    let (ad, end) = read_lv(message, next, CPACE_LIMITS.max_ad_length)?;
    if end != message.len() {
        return Err(CpaceError::invalid_message("trailing bytes"));
    }
    if ad.len() < CPACE_LIMITS.min_ad_length {
        return Err(CpaceError::invalid_message("empty associated data"));
    }
    Ok((y, ad))
}

/// `ISK = SHA-512(lv_cat(DSI || "_ISK", sid, K) || MSGa || MSGb)`. The only buffer that
/// holds a copy of `K` is the prefix, which is allocated with its exact size and zeroized
/// on drop; the messages are streamed into the hash.
fn derive_isk(
    sid: &[u8],
    k: &[u8; FIELD_SIZE_BYTES],
    msg_a: &[u8],
    msg_b: &[u8],
) -> Zeroizing<[u8; ISK_LENGTH]> {
    let prefix = Zeroizing::new(lv_cat(&[DSI_ISK, sid, k]));
    let mut hash = Sha512::new()
        .chain_update(&prefix[..])
        .chain_update(msg_a)
        .chain_update(msg_b)
        .finalize();
    let mut isk = Zeroizing::new([0u8; ISK_LENGTH]);
    isk.copy_from_slice(&hash);
    hash.as_mut_slice().zeroize();
    isk
}

/// Rejects a received point equal to the receiver's own point. This blocks the reflection
/// of MSGa back to the initiator (and the symmetric case on the responder): such a run
/// puts the same point on both sides of the transcript, so the peer's expected
/// confirmation tag would equal the receiver's own tag. Points are public values, so a
/// plain comparison is fine.
fn assert_not_reflected(
    received: &[u8; FIELD_SIZE_BYTES],
    own: &[u8; FIELD_SIZE_BYTES],
) -> Result<(), CpaceError> {
    if received == own {
        return Err(CpaceError::new(
            CpaceErrorCode::Reflection,
            "received point equals own point (reflected message)",
        ));
    }
    Ok(())
}

/// Initiator, first step, with an explicit scalar. Returns MSGa.
pub(crate) fn initiate_raw(
    params: &CpaceParams<'_>,
    scalar: &Scalar,
) -> Result<Vec<u8>, CpaceError> {
    check_params(params)?;
    let g = calculate_generator(params.password, params.ci, params.sid);
    let ya = scalar_mult(scalar, &g);
    Ok(lv_cat(&[&ya, params.ad]))
}

/// Initiator, second step: processes MSGb and returns the raw result (unconfirmed ISK).
/// Fails on invalid input or a reflected message.
pub(crate) fn finish_raw(
    scalar: &Scalar,
    sid: &[u8],
    msg_a: &[u8],
    responder_message: &[u8],
) -> Result<RawResult, CpaceError> {
    let (ya, _) = parse_message(msg_a)?;
    let (yb, ad_b) = parse_message(responder_message)?;
    assert_not_reflected(yb, ya)?;
    let msg_b = lv_cat(&[yb, ad_b]);
    // A MUST abort if K = G.I (scalar_mult_vfy fails).
    let k = scalar_mult_vfy(scalar, yb)?;
    let isk = derive_isk(sid, &k, msg_a, &msg_b);
    Ok(RawResult {
        isk,
        peer_ad: ad_b.to_vec(),
        initiator_message: msg_a.to_vec(),
        responder_message: msg_b,
    })
}

/// Responder step with an explicit scalar: processes MSGa and returns MSGb (in the raw
/// result) plus the unconfirmed ISK. Fails on invalid input or a reflected message.
pub(crate) fn respond_raw(
    params: &CpaceParams<'_>,
    initiator_message: &[u8],
    scalar: &Scalar,
) -> Result<RawResult, CpaceError> {
    check_params(params)?;
    let (ya, ad_a) = parse_message(initiator_message)?;
    let msg_a = lv_cat(&[ya, ad_a]);
    let g = calculate_generator(params.password, params.ci, params.sid);
    let yb = scalar_mult(scalar, &g);
    assert_not_reflected(ya, &yb)?;
    let msg_b = lv_cat(&[&yb, params.ad]);
    // B MUST abort if K = G.I (scalar_mult_vfy fails).
    let k = scalar_mult_vfy(scalar, ya)?;
    let isk = derive_isk(params.sid, &k, &msg_a, &msg_b);
    Ok(RawResult {
        isk,
        peer_ad: ad_a.to_vec(),
        initiator_message: msg_a,
        responder_message: msg_b,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_util::{hex, hex32, vectors};

    fn vector() -> serde_json::Value {
        vectors("cpace-ristretto255-sha512.json")
    }

    fn code<T>(result: Result<T, CpaceError>) -> CpaceErrorCode {
        match result {
            Ok(_) => panic!("expected an error"),
            Err(e) => e.code(),
        }
    }

    struct B3 {
        prs: Vec<u8>,
        ci: Vec<u8>,
        sid: Vec<u8>,
        ad_a: Vec<u8>,
        ad_b: Vec<u8>,
        ya: SecretScalar,
        yb: SecretScalar,
        v: serde_json::Value,
    }

    impl B3 {
        fn load() -> Self {
            let v = vector()["protocol"].clone();
            let s = |name: &str| hex(v[name].as_str().unwrap());
            Self {
                prs: s("PRS"),
                ci: s("CI"),
                sid: s("sid"),
                ad_a: s("ADa"),
                ad_b: s("ADb"),
                ya: scalar_from_bytes(&s("ya")).unwrap(),
                yb: scalar_from_bytes(&s("yb")).unwrap(),
                v,
            }
        }

        fn hex(&self, name: &str) -> Vec<u8> {
            hex(self.v[name].as_str().unwrap())
        }

        fn params_a(&self) -> CpaceParams<'_> {
            CpaceParams {
                password: &self.prs,
                sid: &self.sid,
                ci: &self.ci,
                ad: &self.ad_a,
            }
        }

        fn params_b(&self) -> CpaceParams<'_> {
            CpaceParams {
                ad: &self.ad_b,
                ..self.params_a()
            }
        }
    }

    #[test]
    fn draft_b3_generator() {
        let v = vector();
        let g = &v["generator"];
        let s = |name: &str| hex(g[name].as_str().unwrap());
        let gen_str = generator_string(DSI, &s("PRS"), &s("CI"), &s("sid"), SHA512_BLOCK_BYTES);
        assert_eq!(gen_str[..], s("generatorString")[..]);
        assert_eq!(Sha512::digest(&gen_str[..])[..], s("hashResult")[..]);
        let generator = calculate_generator(&s("PRS"), &s("CI"), &s("sid"));
        assert_eq!(generator.compress().to_bytes()[..], s("g")[..]);
        // len_zpad as listed in the vector
        let zpad = g["zpadLength"].as_u64().unwrap() as usize;
        let prefix = lv_cat(&[DSI, &s("PRS")]);
        assert_eq!(gen_str[prefix.len()] as usize, zpad);
        assert!(gen_str[prefix.len() + 1..prefix.len() + 1 + zpad]
            .iter()
            .all(|&b| b == 0));
    }

    #[test]
    fn draft_b3_messages_k_and_isk() {
        let b3 = B3::load();
        let msg_a = initiate_raw(&b3.params_a(), &b3.ya).unwrap();
        assert_eq!(msg_a, lv_cat(&[&b3.hex("Ya"), &b3.ad_a]));
        let responder = respond_raw(&b3.params_b(), &msg_a, &b3.yb).unwrap();
        assert_eq!(
            responder.responder_message,
            lv_cat(&[&b3.hex("Yb"), &b3.ad_b])
        );
        assert_eq!(responder.initiator_message, msg_a);
        assert_eq!(responder.peer_ad, b3.ad_a);
        assert_eq!(responder.isk[..], b3.hex("ISK_IR")[..]);
        let initiator = finish_raw(&b3.ya, &b3.sid, &msg_a, &responder.responder_message).unwrap();
        assert_eq!(initiator.isk[..], b3.hex("ISK_IR")[..]);
        assert_eq!(initiator.peer_ad, b3.ad_b);
        assert_eq!(initiator.responder_message, responder.responder_message);

        // K and the transcript, as listed in the vector.
        let k = scalar_mult_vfy(&b3.ya, &hex32(b3.v["Yb"].as_str().unwrap())).unwrap();
        assert_eq!(k[..], b3.hex("K")[..]);
        let k2 = scalar_mult_vfy(&b3.yb, &hex32(b3.v["Ya"].as_str().unwrap())).unwrap();
        assert_eq!(k2[..], k[..]);
        let mut transcript = msg_a.clone();
        transcript.extend_from_slice(&responder.responder_message);
        assert_eq!(transcript, b3.hex("transcriptIr"));
        let mut isk_input = lv_cat(&[DSI_ISK, &b3.sid, &k[..]]);
        isk_input.extend_from_slice(&transcript);
        assert_eq!(isk_input, b3.hex("iskInput"));
    }

    #[test]
    fn draft_b3_scalar_mult_and_invalid_points() {
        let v = vector();
        let s = scalar_from_bytes(&hex(v["scalarMult"]["s"].as_str().unwrap())).unwrap();
        let x = hex32(v["scalarMult"]["X"].as_str().unwrap());
        let expected = hex(v["scalarMult"]["result"].as_str().unwrap());
        // scalar_mult(s, decode(X)) and scalar_mult_vfy(s, X) agree (B.3.10)
        let point = CompressedRistretto(x).decompress().unwrap();
        assert_eq!(scalar_mult(&s, &point)[..], expected[..]);
        assert_eq!(scalar_mult_vfy(&s, &x).unwrap()[..], expected[..]);
        // B.3.11: invalid encoding and the identity
        let inv = &v["invalidPoints"];
        let s = scalar_from_bytes(&hex(inv["s"].as_str().unwrap())).unwrap();
        let e1 = scalar_mult_vfy(&s, &hex32(inv["Y_i1"].as_str().unwrap())).unwrap_err();
        assert_eq!(e1.code(), CpaceErrorCode::InvalidPoint);
        assert_eq!(e1.message(), "invalid ristretto255 encoding");
        let e2 = scalar_mult_vfy(&s, &hex32(inv["Y_i2"].as_str().unwrap())).unwrap_err();
        assert_eq!(e2.code(), CpaceErrorCode::InvalidPoint);
        assert_eq!(e2.message(), "identity element");
    }

    #[test]
    fn protocol_aborts_on_invalid_points_and_reflection() {
        let b3 = B3::load();
        let inv = vector()["invalidPoints"].clone();
        let msg_a = initiate_raw(&b3.params_a(), &b3.ya).unwrap();
        for name in ["Y_i1", "Y_i2"] {
            let bad = lv_cat(&[&hex(inv[name].as_str().unwrap()), b"AD"]);
            assert_eq!(
                code(respond_raw(&b3.params_b(), &bad, &b3.yb)),
                CpaceErrorCode::InvalidPoint
            );
            assert_eq!(
                code(finish_raw(&b3.ya, &b3.sid, &msg_a, &bad)),
                CpaceErrorCode::InvalidPoint
            );
        }
        // non-canonical encoding (high bit set)
        let mut high = hex32(b3.v["Ya"].as_str().unwrap());
        high[31] |= 0x80;
        assert_eq!(
            code(respond_raw(
                &b3.params_b(),
                &lv_cat(&[&high, b"AD"]),
                &b3.yb
            )),
            CpaceErrorCode::InvalidPoint
        );
        // the initiator rejects its own MSGa, and its own point with another AD
        assert_eq!(
            code(finish_raw(&b3.ya, &b3.sid, &msg_a, &msg_a)),
            CpaceErrorCode::Reflection
        );
        let own_point_other_ad = lv_cat(&[&b3.hex("Ya"), b"other"]);
        assert_eq!(
            code(finish_raw(&b3.ya, &b3.sid, &msg_a, &own_point_other_ad)),
            CpaceErrorCode::Reflection
        );
        // the responder rejects an MSGa carrying its own point
        let own = lv_cat(&[&b3.hex("Yb"), b"x"]);
        assert_eq!(
            code(respond_raw(&b3.params_b(), &own, &b3.yb)),
            CpaceErrorCode::Reflection
        );
        // reflection is detected before point validity: an invalid own point cannot occur,
        // and a malformed message is reported before either
        assert_eq!(
            code(finish_raw(&b3.ya, &b3.sid, &msg_a, &msg_a[..20])),
            CpaceErrorCode::InvalidMessage
        );
    }

    #[test]
    fn substituted_point_or_ad_changes_the_isk() {
        let b3 = B3::load();
        let msg_a = initiate_raw(&b3.params_a(), &b3.ya).unwrap();
        let honest = respond_raw(&b3.params_b(), &msg_a, &b3.yb).unwrap();
        let other_point = hex(vector()["scalarMult"]["X"].as_str().unwrap());
        let tampered_point = lv_cat(&[&other_point, &b3.ad_a]);
        let r = respond_raw(&b3.params_b(), &tampered_point, &b3.yb).unwrap();
        assert_ne!(r.isk[..], honest.isk[..]);
        let tampered_ad = lv_cat(&[&b3.hex("Ya"), b"ADx"]);
        let r = respond_raw(&b3.params_b(), &tampered_ad, &b3.yb).unwrap();
        assert_ne!(r.isk[..], honest.isk[..]);
    }

    #[test]
    fn malformed_messages_are_rejected() {
        let b3 = B3::load();
        let good = lv_cat(&[&b3.hex("Ya"), &b3.ad_a]);
        let mut trailing = good.clone();
        trailing.push(0);
        let mut non_minimal = good[..33].to_vec();
        non_minimal.extend_from_slice(&[0x83, 0x00, 0x41, 0x44, 0x61]);
        let cases: Vec<Vec<u8>> = vec![
            vec![],
            good[..20].to_vec(),
            good[..good.len() - 1].to_vec(),
            trailing,
            lv_cat(&[&[0u8; 31], b"x"]),
            lv_cat(&[&[0u8; 33], b"x"]),
            non_minimal,
            lv_cat(&[&b3.hex("Ya"), &vec![0u8; CPACE_LIMITS.max_ad_length + 1]]),
            lv_cat(&[&b3.hex("Ya"), b""]),
        ];
        for message in &cases {
            assert_eq!(
                code(respond_raw(&b3.params_b(), message, &b3.yb)),
                CpaceErrorCode::InvalidMessage
            );
            assert_eq!(code(parse_message(message)), CpaceErrorCode::InvalidMessage);
        }
        // peer AD of exactly the maximum length is accepted
        let ad = vec![7u8; CPACE_LIMITS.max_ad_length];
        let message = lv_cat(&[&b3.hex("Ya"), &ad]);
        assert_eq!(parse_message(&message).unwrap().1, &ad[..]);
        assert_eq!(
            respond_raw(&b3.params_b(), &message, &b3.yb)
                .unwrap()
                .peer_ad,
            ad
        );
        // every accepted message re-encodes to itself
        let (y, parsed_ad) = parse_message(&good).unwrap();
        assert_eq!(lv_cat(&[y, parsed_ad]), good);
    }

    #[test]
    fn parameter_limits() {
        let b3 = B3::load();
        let check = |password: &[u8], sid: &[u8], ci: &[u8], ad: &[u8]| {
            initiate_raw(
                &CpaceParams {
                    password,
                    sid,
                    ci,
                    ad,
                },
                &b3.ya,
            )
            .map(|_| ())
        };
        let (prs, sid, ci, ad) = (&b3.prs[..], &b3.sid[..], &b3.ci[..], &b3.ad_a[..]);
        assert!(check(prs, sid, ci, ad).is_ok());
        let invalid = CpaceErrorCode::InvalidParams;
        // sid
        assert_eq!(code(check(prs, &[0; 15], ci, ad)), invalid);
        assert!(check(prs, &[0; 16], ci, ad).is_ok());
        assert!(check(prs, &[0; 1024], ci, ad).is_ok());
        assert_eq!(code(check(prs, &[0; 1025], ci, ad)), invalid);
        // CI
        assert!(check(prs, sid, &[], ad).is_ok());
        assert!(check(prs, sid, &[0; 4096], ad).is_ok());
        assert_eq!(code(check(prs, sid, &[0; 4097], ad)), invalid);
        // password
        assert_eq!(code(check(&[], sid, ci, ad)), invalid);
        assert!(check(&[1; 1024], sid, ci, ad).is_ok());
        assert_eq!(code(check(&[1; 1025], sid, ci, ad)), invalid);
        // own AD
        assert_eq!(code(check(prs, sid, ci, &[])), invalid);
        assert!(check(prs, sid, ci, &[0; 4096]).is_ok());
        assert_eq!(code(check(prs, sid, ci, &[0; 4097])), invalid);
        // the first failing field decides the message
        let e = check(&[], &[], ci, &[]).unwrap_err();
        assert_eq!(e.message(), "password length must be in [1, 1024]");
        let e = check(prs, &[], ci, &[]).unwrap_err();
        assert_eq!(e.message(), "sid length must be in [16, 1024]");
        // params are checked before the message
        assert_eq!(
            code(respond_raw(
                &CpaceParams {
                    password: prs,
                    sid: &[],
                    ci,
                    ad
                },
                &[],
                &b3.yb
            )),
            invalid
        );
    }

    #[test]
    fn scalars_must_be_in_range() {
        const L: [u8; 32] = [
            0xed, 0xd3, 0xf5, 0x5c, 0x1a, 0x63, 0x12, 0x58, 0xd6, 0x9c, 0xf7, 0xa2, 0xde, 0xf9,
            0xde, 0x14, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
            0x00, 0x00, 0x00, 0x10,
        ];
        let invalid = CpaceErrorCode::InvalidParams;
        assert_eq!(code(scalar_from_bytes(&[0u8; 32])), invalid);
        assert_eq!(code(scalar_from_bytes(&L)), invalid);
        assert_eq!(code(scalar_from_bytes(&[0xff; 32])), invalid);
        assert_eq!(code(scalar_from_bytes(&[1u8; 31])), invalid);
        assert_eq!(code(scalar_from_bytes(&[1u8; 33])), invalid);
        let mut l_minus_1 = L;
        l_minus_1[0] -= 1;
        assert!(scalar_from_bytes(&l_minus_1).is_ok());
        let mut one = [0u8; 32];
        one[0] = 1;
        assert!(scalar_from_bytes(&one).is_ok());
        for _ in 0..64 {
            let s = sample_scalar();
            assert!(s.to_bytes()[31] <= 0x0f);
            assert!(scalar_from_bytes(&s.to_bytes()).is_ok());
        }
    }
}
