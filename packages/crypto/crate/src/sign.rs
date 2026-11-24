//! Ed25519 signatures (`spec/crypto.md` section 3).
//!
//! Signing is RFC 8032 PureEdDSA through `ed25519-dalek`. Verification implements the
//! algorithm of section 3.1 step by step on `curve25519-dalek` types. It is NOT
//! `ed25519-dalek`'s `verify` (which accepts non-canonical encodings of small-order points
//! and uses the cofactorless equation) nor `verify_strict` (which also rejects small-order
//! `R` and uses the cofactorless equation): both accept a different set of signatures.

use curve25519_dalek::edwards::{CompressedEdwardsY, EdwardsPoint};
use curve25519_dalek::scalar::Scalar;
use curve25519_dalek::traits::IsIdentity;
use ed25519_dalek::Signer;
use sha2::{Digest, Sha512};

use crate::keys::{DeviceKeys, KEY_LENGTH};

/// Length of an Ed25519 signature.
pub const SIGNATURE_LENGTH: usize = 64;

/// Ed25519 (RFC 8032, pure, no context) signature over `message`.
pub fn sign(keys: &DeviceKeys, message: &[u8]) -> [u8; SIGNATURE_LENGTH] {
    keys.signing_key().sign(message).to_bytes()
}

/// Decodes a point per RFC 8032 5.1.3 and rejects non-canonical encodings (section 3.1
/// step 2): `y >= p`, no square root, or `x = 0` with the sign bit set.
///
/// `curve25519-dalek` reduces `y` modulo `p` and ignores the sign bit when `x = 0`, so the
/// canonical check is done by encoding the decoded point again: the canonical encoding of
/// a point is unique, and it differs from the input exactly in those two cases. All values
/// here are public, so the comparison does not need to be constant time.
fn decode_point_strict(bytes: &[u8; 32]) -> Option<EdwardsPoint> {
    let point = CompressedEdwardsY(*bytes).decompress()?;
    if point.compress().as_bytes() != bytes {
        return None;
    }
    Some(point)
}

/// Strict Ed25519 verification, exactly the algorithm of `spec/crypto.md` section 3.1.
/// Returns `false` for any invalid or malformed signature or public key, including wrong
/// lengths; it never fails in another way.
///
/// Verification handles only public values, so it uses variable-time arithmetic.
pub fn verify(signing_public_key: &[u8], message: &[u8], signature: &[u8]) -> bool {
    // 1. Lengths.
    let Ok(a_bytes) = <&[u8; KEY_LENGTH]>::try_from(signing_public_key) else {
        return false;
    };
    let Ok(signature) = <&[u8; SIGNATURE_LENGTH]>::try_from(signature) else {
        return false;
    };
    let (r_bytes, s_bytes) = signature.split_at(32);
    let r_bytes: &[u8; 32] = r_bytes.try_into().expect("split at 32 of 64");
    let s_bytes: [u8; 32] = s_bytes.try_into().expect("split at 32 of 64");

    // 2. Decode A and R, rejecting non-canonical encodings.
    let Some(a) = decode_point_strict(a_bytes) else {
        return false;
    };
    let Some(r) = decode_point_strict(r_bytes) else {
        return false;
    };

    // 3. S must be canonical (S < L). S = 0 is allowed.
    let Some(s) = Option::<Scalar>::from(Scalar::from_canonical_bytes(s_bytes)) else {
        return false;
    };

    // 4. Reject a small-order A ([8]A is the identity).
    if a.is_small_order() {
        return false;
    }

    // 5. R is deliberately not checked for small order.

    // 6. k = SHA-512(R_bytes || A_bytes || M) mod L, over the bytes exactly as received.
    let hash = Sha512::new()
        .chain_update(r_bytes)
        .chain_update(a_bytes)
        .chain_update(message)
        .finalize();
    let k = Scalar::from_bytes_mod_order_wide(&hash.into());

    // 7. Cofactored equation: [8]([S]B - R - [k]A) is the identity.
    let sb_minus_ka = EdwardsPoint::vartime_double_scalar_mul_basepoint(&-k, &a, &s);
    (sb_minus_ka - r).mul_by_cofactor().is_identity()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_util::{hex, hex32, vectors};

    /// The group order L, little-endian.
    const L: [u8; 32] = [
        0xed, 0xd3, 0xf5, 0x5c, 0x1a, 0x63, 0x12, 0x58, 0xd6, 0x9c, 0xf7, 0xa2, 0xde, 0xf9, 0xde,
        0x14, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
        0x00, 0x10,
    ];

    fn keys_from_seed(seed: &[u8; 32]) -> DeviceKeys {
        DeviceKeys::from_secrets(seed, &[7u8; 32])
    }

    #[test]
    fn rfc8032_vectors() {
        let v = vectors("rfc8032-ed25519.json");
        let cases = v["vectors"].as_array().unwrap();
        assert_eq!(cases.len(), 3);
        for c in cases {
            let keys = keys_from_seed(&hex32(c["secretKey"].as_str().unwrap()));
            let public = hex(c["publicKey"].as_str().unwrap());
            let message = hex(c["message"].as_str().unwrap());
            let expected = hex(c["signature"].as_str().unwrap());
            assert_eq!(keys.public_keys().signing[..], public[..]);
            let signature = sign(&keys, &message);
            assert_eq!(signature[..], expected[..]);
            assert!(verify(&public, &message, &signature));
        }
    }

    #[test]
    fn crypto_json_signature() {
        let v = vectors("crypto.json");
        let alice = &v["deviceKeys"][0];
        let keys = keys_from_seed(&hex32(alice["signingSeed"].as_str().unwrap()));
        let message = hex(v["signature"]["message"].as_str().unwrap());
        let signature = sign(&keys, &message);
        assert_eq!(
            signature[..],
            hex(v["signature"]["signature"].as_str().unwrap())[..]
        );
        assert!(verify(&keys.public_keys().signing, &message, &signature));
    }

    #[test]
    fn edge_cases_accept_and_reject_exactly_as_specified() {
        let v = vectors("ed25519-edge-cases.json");
        let cases = v["cases"].as_array().unwrap();
        assert_eq!(cases.len(), 15);
        for c in cases {
            let got = verify(
                &hex(c["publicKey"].as_str().unwrap()),
                &hex(c["message"].as_str().unwrap()),
                &hex(c["signature"].as_str().unwrap()),
            );
            assert_eq!(
                got,
                c["valid"].as_bool().unwrap(),
                "edge case {} ({})",
                c["id"],
                c["reason"]
            );
        }
    }

    #[test]
    fn rejects_modified_message_signature_and_key() {
        let keys = keys_from_seed(&[1u8; 32]);
        let public = keys.public_keys().signing;
        let message = b"message".to_vec();
        let signature = sign(&keys, &message);
        assert!(verify(&public, &message, &signature));
        assert!(!verify(&public, b"messagf", &signature));
        for i in 0..64 {
            let mut bad = signature;
            bad[i] ^= 0x01;
            assert!(!verify(&public, &message, &bad), "signature byte {i}");
        }
        for i in 0..32 {
            let mut bad = public;
            bad[i] ^= 0x01;
            assert!(!verify(&bad, &message, &signature), "key byte {i}");
        }
        let other = keys_from_seed(&[2u8; 32]);
        assert!(!verify(&other.public_keys().signing, &message, &signature));
    }

    #[test]
    fn rejects_wrong_lengths_without_failing() {
        let keys = keys_from_seed(&[1u8; 32]);
        let public = keys.public_keys().signing;
        let signature = sign(&keys, b"m");
        assert!(!verify(&public[..31], b"m", &signature));
        assert!(!verify(
            &[public.as_slice(), &[0]].concat(),
            b"m",
            &signature
        ));
        assert!(!verify(&[], b"m", &signature));
        assert!(!verify(&public, b"m", &signature[..63]));
        assert!(!verify(
            &public,
            b"m",
            &[signature.as_slice(), &[0]].concat()
        ));
        assert!(!verify(&public, b"m", &[]));
    }

    #[test]
    fn rejects_non_canonical_s() {
        // S + L encodes the same scalar; a lenient verifier accepts it.
        let keys = keys_from_seed(&[3u8; 32]);
        let public = keys.public_keys().signing;
        let signature = sign(&keys, b"m");
        let mut bad = signature;
        let mut carry = 0u16;
        for i in 0..32 {
            let sum = u16::from(signature[32 + i]) + u16::from(L[i]) + carry;
            bad[32 + i] = sum as u8;
            carry = sum >> 8;
        }
        assert_eq!(carry, 0, "S + L fits in 256 bits");
        assert!(verify(&public, b"m", &signature));
        assert!(!verify(&public, b"m", &bad));
        // S = L exactly (the zero scalar, non-canonical).
        let mut s_is_l = signature;
        s_is_l[32..].copy_from_slice(&L);
        assert!(!verify(&public, b"m", &s_is_l));
    }

    #[test]
    fn rejects_every_small_order_public_key() {
        // The 8 torsion points (canonical encodings). With R = identity and S = 0 the
        // cofactored equation holds for every message, so only step 4 rejects them.
        let small_order = [
            "0100000000000000000000000000000000000000000000000000000000000000",
            "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
            "0000000000000000000000000000000000000000000000000000000000000080",
            "0000000000000000000000000000000000000000000000000000000000000000",
            "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a",
            "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03fa",
            "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05",
            "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc85",
        ];
        let mut signature = [0u8; 64];
        signature[0] = 1;
        for key in small_order {
            let key = hex32(key);
            let point = decode_point_strict(&key).expect("canonical small-order encoding");
            assert!(point.is_small_order());
            assert!(!verify(&key, b"any message", &signature));
        }
    }

    #[test]
    fn decode_rejects_non_canonical_encodings() {
        // y = p, p + 1 (>= p), and x = 0 with the sign bit set, for both x = 0 points.
        let non_canonical = [
            "edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
            "eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
            "edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
            "0100000000000000000000000000000000000000000000000000000000000080",
            "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
        ];
        for encoding in non_canonical {
            assert!(
                decode_point_strict(&hex32(encoding)).is_none(),
                "{encoding}"
            );
        }
        // y = 2 is not on the curve.
        let mut not_on_curve = [0u8; 32];
        not_on_curve[0] = 2;
        assert!(decode_point_strict(&not_on_curve).is_none());
    }
}
