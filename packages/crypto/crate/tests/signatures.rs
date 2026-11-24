//! Device keys, device IDs and Ed25519 signatures through the public API:
//! vectors, exhaustive negative tests of spec/crypto.md section 3.1, properties.

// These tests use the fixed-randomness helpers: `cargo test --features unsafe-testing`.
#![cfg(feature = "unsafe-testing")]

mod common;

use collab_mcp_crypto::{
    constant_time_equal, device_id_from_signing_key, generate_device_keys, random_bytes, sign,
    verify, CryptoErrorCode, DEVICE_ID_PREFIX, KEY_LENGTH, MAX_RANDOM_BYTES, SIGNATURE_LENGTH,
};
use common::{
    add_le, hex, hex32, keys, keys_from, non_canonical_points, vectors, GROUP_ORDER_LE,
    SMALL_ORDER_POINTS,
};
use ed25519_dalek::Verifier;
use proptest::prelude::*;

#[test]
fn constants() {
    assert_eq!(KEY_LENGTH, 32);
    assert_eq!(SIGNATURE_LENGTH, 64);
    assert_eq!(MAX_RANDOM_BYTES, 1_048_576);
    assert_eq!(DEVICE_ID_PREFIX, "collab-mcp/v1/device-id");
    assert_eq!(DEVICE_ID_PREFIX.len(), 23);
}

#[test]
fn error_codes_and_display() {
    let e = device_id_from_signing_key(&[]).unwrap_err();
    assert_eq!(e.code(), CryptoErrorCode::InvalidInput);
    assert_eq!(e.code().as_str(), "invalid_input");
    assert_eq!(e.message(), "signingPublicKey must be 32 bytes");
    assert_eq!(
        e.to_string(),
        "invalid_input: signingPublicKey must be 32 bytes"
    );
    let names: Vec<&str> = [
        CryptoErrorCode::InvalidInput,
        CryptoErrorCode::OpenFailed,
        CryptoErrorCode::SealFailed,
        CryptoErrorCode::UnwrapFailed,
        CryptoErrorCode::UnsupportedVersion,
    ]
    .iter()
    .map(|c| c.as_str())
    .collect();
    assert_eq!(
        names,
        [
            "invalid_input",
            "open_failed",
            "seal_failed",
            "unwrap_failed",
            "unsupported_version"
        ]
    );
    // The error is a std error and carries nothing but code and message.
    let boxed: Box<dyn std::error::Error> = Box::new(e);
    assert!(boxed.source().is_none());
}

#[test]
fn helpers() {
    for n in [0usize, 1, 31, 32, 33, 65536, 65537, MAX_RANDOM_BYTES] {
        assert_eq!(random_bytes(n).unwrap().len(), n);
    }
    for n in [MAX_RANDOM_BYTES + 1, usize::MAX] {
        assert_eq!(
            random_bytes(n).unwrap_err().code(),
            CryptoErrorCode::InvalidInput
        );
    }
    // Not all zero, and two draws differ.
    let a = random_bytes(64).unwrap();
    assert!(a.iter().any(|&b| b != 0));
    assert_ne!(a, random_bytes(64).unwrap());

    assert!(constant_time_equal(&[], &[]));
    for len in 1..=70usize {
        let x = vec![0xa5u8; len];
        assert!(constant_time_equal(&x, &x.clone()));
        assert!(!constant_time_equal(&x, &x[..len - 1]));
        for i in 0..len {
            let mut y = x.clone();
            y[i] ^= 0x01;
            assert!(
                !constant_time_equal(&x, &y),
                "difference at byte {i} of {len}"
            );
        }
    }
}

#[test]
fn generated_keys_are_usable_and_distinct() {
    let mut ids = std::collections::HashSet::new();
    for _ in 0..50 {
        let k = generate_device_keys();
        let public = k.public_keys();
        assert_ne!(public.signing, public.encryption);
        assert_eq!(
            k.device_id(),
            device_id_from_signing_key(&public.signing).unwrap()
        );
        assert!(ids.insert(k.device_id()));
        let sig = sign(&k, b"m");
        assert!(verify(&public.signing, b"m", &sig));
        assert_eq!(format!("{k:?}"), format!("[DeviceKeys {}]", k.device_id()));
    }
}

#[test]
fn device_id_vectors_and_every_wrong_length() {
    let v = vectors("crypto.json");
    for c in v["deviceId"]["cases"].as_array().unwrap() {
        let id = device_id_from_signing_key(&hex(c["signingPublicKey"].as_str().unwrap())).unwrap();
        assert_eq!(id, c["deviceId"].as_str().unwrap());
    }
    let connect = vectors("connect.json");
    let ad = &connect["encodings"]["ad"];
    assert_eq!(
        device_id_from_signing_key(&hex(ad["signingPublicKey"].as_str().unwrap())).unwrap(),
        ad["deviceId"].as_str().unwrap()
    );
    for len in (0..=100usize).filter(|&l| l != 32) {
        let e = device_id_from_signing_key(&vec![1u8; len]).unwrap_err();
        assert_eq!(e.code(), CryptoErrorCode::InvalidInput, "length {len}");
    }
    // Not checked to be a curve point: any 32 bytes give an ID.
    for point in non_canonical_points() {
        assert_eq!(device_id_from_signing_key(&point).unwrap().len(), 22);
    }
}

#[test]
fn rfc8032_and_crypto_json_signatures() {
    let v = vectors("rfc8032-ed25519.json");
    for c in v["vectors"].as_array().unwrap() {
        let k = keys(hex32(c["secretKey"].as_str().unwrap()), [9; 32]);
        let message = hex(c["message"].as_str().unwrap());
        assert_eq!(
            k.public_keys().signing[..],
            hex(c["publicKey"].as_str().unwrap())[..]
        );
        let sig = sign(&k, &message);
        assert_eq!(sig[..], hex(c["signature"].as_str().unwrap())[..]);
        assert!(verify(&k.public_keys().signing, &message, &sig));
    }
    let v = vectors("crypto.json");
    let alice = keys(
        hex32(v["deviceKeys"][0]["signingSeed"].as_str().unwrap()),
        hex32(v["deviceKeys"][0]["encryptionSecret"].as_str().unwrap()),
    );
    let sig = sign(&alice, &hex(v["signature"]["message"].as_str().unwrap()));
    assert_eq!(
        sig[..],
        hex(v["signature"]["signature"].as_str().unwrap())[..]
    );
}

#[test]
fn edge_case_vectors_one_by_one() {
    let v = vectors("ed25519-edge-cases.json");
    let cases = v["cases"].as_array().unwrap();
    assert_eq!(cases.len(), 15);
    let mut accepted = 0;
    for c in cases {
        let ok = verify(
            &hex(c["publicKey"].as_str().unwrap()),
            &hex(c["message"].as_str().unwrap()),
            &hex(c["signature"].as_str().unwrap()),
        );
        assert_eq!(
            ok,
            c["valid"].as_bool().unwrap(),
            "case {}: {}",
            c["id"],
            c["reason"]
        );
        accepted += usize::from(ok);
    }
    // Cases 2, 3, 4, 5 and 12 are the accepted ones.
    assert_eq!(accepted, 5);
}

#[test]
fn step_1_every_wrong_length_is_rejected() {
    let k = keys_from(1, 2);
    let public = k.public_keys().signing;
    let sig = sign(&k, b"message");
    assert!(verify(&public, b"message", &sig));
    let long_key = [public.as_slice(), &[0u8; 100]].concat();
    let long_sig = [sig.as_slice(), &[0u8; 100]].concat();
    for len in (0..=132usize).filter(|&l| l != 32) {
        assert!(
            !verify(&long_key[..len], b"message", &sig),
            "key length {len}"
        );
    }
    for len in (0..=164usize).filter(|&l| l != 64) {
        assert!(
            !verify(&public, b"message", &long_sig[..len]),
            "signature length {len}"
        );
    }
    assert!(!verify(&[], b"", &[]));
}

#[test]
fn every_single_bit_flip_is_rejected() {
    let k = keys_from(3, 4);
    let public = k.public_keys().signing;
    let message = b"a message of some length to flip bits in".to_vec();
    let sig = sign(&k, &message);
    for i in 0..64 * 8 {
        let mut bad = sig;
        bad[i / 8] ^= 1 << (i % 8);
        assert!(!verify(&public, &message, &bad), "signature bit {i}");
    }
    for i in 0..32 * 8 {
        let mut bad = public;
        bad[i / 8] ^= 1 << (i % 8);
        assert!(!verify(&bad, &message, &sig), "key bit {i}");
    }
    for i in 0..message.len() * 8 {
        let mut bad = message.clone();
        bad[i / 8] ^= 1 << (i % 8);
        assert!(!verify(&public, &bad, &sig), "message bit {i}");
    }
    // Truncated and extended messages.
    assert!(!verify(&public, &message[..message.len() - 1], &sig));
    assert!(!verify(&public, &[message.as_slice(), &[0]].concat(), &sig));
    assert!(!verify(&public, b"", &sig));
}

#[test]
fn step_2_non_canonical_encodings_of_a_and_r_are_rejected() {
    let k = keys_from(5, 6);
    let public = k.public_keys().signing;
    let sig = sign(&k, b"m");
    // With R = identity and S = 0 the equation holds for a small-order A, so only the
    // decoding rule can reject a non-canonical encoding of one.
    let mut identity_sig = [0u8; 64];
    identity_sig[0] = 1;
    for point in non_canonical_points() {
        assert!(!verify(&point, b"m", &sig), "A = {point:02x?}");
        assert!(!verify(&point, b"m", &identity_sig), "A = {point:02x?}");
        let mut bad = sig;
        bad[..32].copy_from_slice(&point);
        assert!(!verify(&public, b"m", &bad), "R = {point:02x?}");
        let mut both = identity_sig;
        both[..32].copy_from_slice(&point);
        assert!(!verify(&point, b"m", &both));
    }
    // y not on the curve.
    for y in [2u8, 7, 8, 11] {
        let mut point = [0u8; 32];
        point[0] = y;
        let on_curve = curve25519_dalek::edwards::CompressedEdwardsY(point)
            .decompress()
            .is_some();
        if !on_curve {
            assert!(!verify(&point, b"m", &sig));
            let mut bad = sig;
            bad[..32].copy_from_slice(&point);
            assert!(!verify(&public, b"m", &bad));
        }
    }
}

#[test]
fn step_3_s_must_be_below_the_group_order() {
    let k = keys_from(7, 8);
    let public = k.public_keys().signing;
    let sig = sign(&k, b"m");
    let s: [u8; 32] = sig[32..].try_into().unwrap();
    let with_s = |s: &[u8; 32]| {
        let mut out = sig;
        out[32..].copy_from_slice(s);
        out
    };
    // S + L and S + 2L ... as long as they fit in 256 bits: same scalar, non-canonical.
    let mut current = s;
    let mut steps = 0;
    loop {
        let (next, overflow) = add_le(&current, &GROUP_ORDER_LE);
        if overflow {
            break;
        }
        current = next;
        steps += 1;
        assert!(!verify(&public, b"m", &with_s(&current)), "S + {steps}L");
    }
    assert!(steps >= 14, "2^256 / L is about 16");
    // S = L, L + 1, 2^255 - 1, 2^256 - 1.
    assert!(!verify(&public, b"m", &with_s(&GROUP_ORDER_LE)));
    let mut l_plus_1 = GROUP_ORDER_LE;
    l_plus_1[0] += 1;
    assert!(!verify(&public, b"m", &with_s(&l_plus_1)));
    assert!(!verify(&public, b"m", &with_s(&[0xff; 32])));
    // Canonical but wrong S values are rejected by the equation: 0, 1, L - 1.
    let mut l_minus_1 = GROUP_ORDER_LE;
    l_minus_1[0] -= 1;
    let mut one = [0u8; 32];
    one[0] = 1;
    for wrong in [[0u8; 32], one, l_minus_1] {
        assert!(!verify(&public, b"m", &with_s(&wrong)));
    }
    assert!(verify(&public, b"m", &sig));
}

#[test]
fn step_4_small_order_a_is_rejected_with_every_r_and_s() {
    let mut scalars = vec![[0u8; 32]];
    let mut one = [0u8; 32];
    one[0] = 1;
    scalars.push(one);
    for a in SMALL_ORDER_POINTS {
        let a = hex32(a);
        for r in SMALL_ORDER_POINTS {
            for s in &scalars {
                let mut sig = [0u8; 64];
                sig[..32].copy_from_slice(&hex32(r));
                sig[32..].copy_from_slice(s);
                for message in [&b""[..], b"m", b"another message"] {
                    assert!(!verify(&a, message, &sig));
                }
            }
        }
    }
}

#[test]
fn step_5_small_order_r_is_accepted_when_the_equation_holds() {
    // Edge cases 2 and 12 have a small-order R and are valid; ed25519-dalek's
    // verify_strict rejects them, which is why the crate does not use it.
    let v = vectors("ed25519-edge-cases.json");
    for id in [2usize, 12] {
        let c = &v["cases"][id];
        let public = hex32(c["publicKey"].as_str().unwrap());
        let message = hex(c["message"].as_str().unwrap());
        let sig: [u8; 64] = hex(c["signature"].as_str().unwrap()).try_into().unwrap();
        assert!(verify(&public, &message, &sig));
        let dalek_key = ed25519_dalek::VerifyingKey::from_bytes(&public).unwrap();
        let dalek_sig = ed25519_dalek::Signature::from_bytes(&sig);
        assert!(dalek_key.verify_strict(&message, &dalek_sig).is_err());
    }
}

#[test]
fn step_7_the_cofactored_equation_is_used() {
    // Edge cases 4 and 5 satisfy only the cofactored equation: a cofactorless verifier
    // (ed25519-dalek verify) rejects them.
    let v = vectors("ed25519-edge-cases.json");
    for id in [4usize, 5] {
        let c = &v["cases"][id];
        let public = hex32(c["publicKey"].as_str().unwrap());
        let message = hex(c["message"].as_str().unwrap());
        let sig: [u8; 64] = hex(c["signature"].as_str().unwrap()).try_into().unwrap();
        assert!(verify(&public, &message, &sig));
        let dalek_key = ed25519_dalek::VerifyingKey::from_bytes(&public).unwrap();
        assert!(dalek_key
            .verify(&message, &ed25519_dalek::Signature::from_bytes(&sig))
            .is_err());
    }
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(256))]

    #[test]
    fn sign_verify_round_trip(seed in any::<[u8; 32]>(), message in proptest::collection::vec(any::<u8>(), 0..512)) {
        let k = keys(seed, [1; 32]);
        let public = k.public_keys().signing;
        let sig = sign(&k, &message);
        prop_assert!(verify(&public, &message, &sig));
        // Deterministic.
        prop_assert_eq!(sig, sign(&k, &message));
        // Honest signatures are accepted by every verifier: ours, and both of dalek's.
        let dalek_key = ed25519_dalek::VerifyingKey::from_bytes(&public).unwrap();
        let dalek_sig = ed25519_dalek::Signature::from_bytes(&sig);
        prop_assert!(dalek_key.verify(&message, &dalek_sig).is_ok());
        prop_assert!(dalek_key.verify_strict(&message, &dalek_sig).is_ok());
        // The public key is the one dalek derives from the seed.
        prop_assert_eq!(public, ed25519_dalek::SigningKey::from_bytes(&seed).verifying_key().to_bytes());
    }

    #[test]
    fn a_signature_does_not_verify_for_another_message_or_key(
        seed in any::<[u8; 32]>(),
        other_seed in any::<[u8; 32]>(),
        message in proptest::collection::vec(any::<u8>(), 0..128),
        other in proptest::collection::vec(any::<u8>(), 0..128),
    ) {
        prop_assume!(seed != other_seed);
        prop_assume!(message != other);
        let k = keys(seed, [1; 32]);
        let sig = sign(&k, &message);
        prop_assert!(!verify(&k.public_keys().signing, &other, &sig));
        prop_assert!(!verify(&keys(other_seed, [1; 32]).public_keys().signing, &message, &sig));
    }

    #[test]
    fn verify_never_panics_and_rejects_random_input(
        public in proptest::collection::vec(any::<u8>(), 0..40),
        message in proptest::collection::vec(any::<u8>(), 0..64),
        sig in proptest::collection::vec(any::<u8>(), 0..70),
    ) {
        prop_assert!(!verify(&public, &message, &sig));
    }

    #[test]
    fn random_32_and_64_byte_inputs_are_rejected(
        public in any::<[u8; 32]>(),
        r in any::<[u8; 32]>(),
        s in any::<[u8; 32]>(),
        message in proptest::collection::vec(any::<u8>(), 0..32),
    ) {
        let sig = [r, s].concat();
        prop_assert!(!verify(&public, &message, &sig));
    }

    #[test]
    fn device_id_shape(public in any::<[u8; 32]>()) {
        let id = device_id_from_signing_key(&public).unwrap();
        prop_assert_eq!(id.len(), 22);
        prop_assert!(id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'));
        prop_assert!(matches!(id.as_bytes()[21], b'A' | b'Q' | b'g' | b'w'));
        prop_assert_eq!(&id, &device_id_from_signing_key(&public).unwrap());
    }

    #[test]
    fn constant_time_equal_matches_equality(a in proptest::collection::vec(any::<u8>(), 0..40), b in proptest::collection::vec(any::<u8>(), 0..40)) {
        prop_assert_eq!(constant_time_equal(&a, &b), a == b);
        prop_assert!(constant_time_equal(&a, &a.clone()));
    }
}
