//! HPKE Auth mode through the public API: vectors, exhaustive negative tests, properties.

// These tests use the fixed-randomness helpers: `cargo test --features unsafe-testing`.
#![cfg(feature = "unsafe-testing")]

mod common;

use collab_mcp_crypto::testing::{unsafe_open_with_info, unsafe_seal_with_ikm_e};
use collab_mcp_crypto::{
    generate_device_keys, open, seal, CryptoError, CryptoErrorCode, HPKE_AEAD_ID, HPKE_ENC_LENGTH,
    HPKE_INFO, HPKE_KDF_ID, HPKE_KEM_ID, HPKE_TAG_LENGTH,
};
use common::{hex, hex32, keys, keys_from, vectors, LOW_ORDER_U};
use proptest::prelude::*;

fn code<T: std::fmt::Debug>(result: Result<T, CryptoError>) -> CryptoErrorCode {
    result.unwrap_err().code()
}

const OPEN_FAILED: CryptoErrorCode = CryptoErrorCode::OpenFailed;

#[test]
fn constants() {
    assert_eq!(
        (HPKE_KEM_ID, HPKE_KDF_ID, HPKE_AEAD_ID),
        (0x0020, 0x0001, 0x0003)
    );
    assert_eq!(HPKE_INFO, "collab-mcp/v1/hpke-auth/message");
    assert_eq!((HPKE_ENC_LENGTH, HPKE_TAG_LENGTH), (32, 16));
}

#[test]
fn rfc9180_a_2_3_through_the_testing_api() {
    let file = vectors("rfc9180-auth-x25519-sha256-chacha20poly1305.json");
    let v = &file["vector"];
    let s = |name: &str| hex(v[name].as_str().unwrap());
    let sender = keys([1; 32], hex32(v["skSm"].as_str().unwrap()));
    let recipient = keys([2; 32], hex32(v["skRm"].as_str().unwrap()));
    assert_eq!(sender.public_keys().encryption[..], s("pkSm")[..]);
    assert_eq!(recipient.public_keys().encryption[..], s("pkRm")[..]);
    let encryptions = v["encryptions"].as_array().unwrap();
    let e0 = &encryptions[0];
    let (pt, aad) = (
        hex(e0["pt"].as_str().unwrap()),
        hex(e0["aad"].as_str().unwrap()),
    );
    let sealed =
        unsafe_seal_with_ikm_e(&sender, &s("pkRm"), &pt, &aad, &s("info"), &s("ikmE")).unwrap();
    assert_eq!(sealed.enc[..], s("enc")[..]);
    assert_eq!(sealed.ciphertext, hex(e0["ct"].as_str().unwrap()));
    let opened = unsafe_open_with_info(
        &recipient,
        &s("pkSm"),
        &sealed.enc,
        &sealed.ciphertext,
        &aad,
        &s("info"),
    )
    .unwrap();
    assert_eq!(opened, pt);
    // The later encryptions of the vector use sequence numbers above 0: they are not
    // single-shot ciphertexts and must not open.
    for e in &encryptions[1..] {
        let r = unsafe_open_with_info(
            &recipient,
            &s("pkSm"),
            &s("enc"),
            &hex(e["ct"].as_str().unwrap()),
            &hex(e["aad"].as_str().unwrap()),
            &s("info"),
        );
        assert_eq!(code(r), OPEN_FAILED);
    }
}

#[test]
fn crypto_json_seal_vector() {
    let v = vectors("crypto.json");
    let key = |i: usize| {
        keys(
            hex32(v["deviceKeys"][i]["signingSeed"].as_str().unwrap()),
            hex32(v["deviceKeys"][i]["encryptionSecret"].as_str().unwrap()),
        )
    };
    let (alice, bob) = (key(0), key(1));
    let h = &v["hpkeAuthSeal"];
    let s = |name: &str| hex(h[name].as_str().unwrap());
    let sealed = unsafe_seal_with_ikm_e(
        &alice,
        &bob.public_keys().encryption,
        &s("plaintext"),
        &s("aad"),
        &s("info"),
        &s("ikmE"),
    )
    .unwrap();
    assert_eq!(sealed.enc[..], s("enc")[..]);
    assert_eq!(sealed.ciphertext, s("ciphertext"));
    assert_eq!(
        open(
            &bob,
            &alice.public_keys().encryption,
            &s("enc"),
            &s("ciphertext"),
            &s("aad")
        )
        .unwrap(),
        s("plaintext")
    );
}

#[test]
fn every_tampered_bit_fails() {
    let (alice, bob) = (keys_from(1, 2), keys_from(3, 4));
    let (a_pub, b_pub) = (alice.public_keys().encryption, bob.public_keys().encryption);
    let sealed = seal(&alice, &b_pub, b"twenty bytes of text", b"aad").unwrap();
    let (enc, ct) = (sealed.enc, sealed.ciphertext);
    assert_eq!(
        open(&bob, &a_pub, &enc, &ct, b"aad").unwrap(),
        b"twenty bytes of text"
    );
    for i in 0..ct.len() * 8 {
        let mut bad = ct.clone();
        bad[i / 8] ^= 1 << (i % 8);
        assert_eq!(
            code(open(&bob, &a_pub, &enc, &bad, b"aad")),
            OPEN_FAILED,
            "ct bit {i}"
        );
    }
    for i in 0..32 * 8 {
        // Bit 255 of a u-coordinate is ignored by X25519, but enc is bound by the KEM
        // context, so flipping it fails as well.
        let mut bad = enc;
        bad[i / 8] ^= 1 << (i % 8);
        assert_eq!(
            code(open(&bob, &a_pub, &bad, &ct, b"aad")),
            OPEN_FAILED,
            "enc bit {i}"
        );
        let mut bad = a_pub;
        bad[i / 8] ^= 1 << (i % 8);
        assert_eq!(
            code(open(&bob, &bad, &enc, &ct, b"aad")),
            OPEN_FAILED,
            "pkS bit {i}"
        );
    }
    for i in 0..3 * 8 {
        let mut bad = *b"aad";
        bad[i / 8] ^= 1 << (i % 8);
        assert_eq!(
            code(open(&bob, &a_pub, &enc, &ct, &bad)),
            OPEN_FAILED,
            "aad bit {i}"
        );
    }
    for aad in [&b""[..], b"aa", b"aad\0", b"AAD"] {
        assert_eq!(code(open(&bob, &a_pub, &enc, &ct, aad)), OPEN_FAILED);
    }
}

#[test]
fn every_wrong_length_fails_with_the_right_code() {
    let (alice, bob) = (keys_from(1, 2), keys_from(3, 4));
    let (a_pub, b_pub) = (alice.public_keys().encryption, bob.public_keys().encryption);
    let sealed = seal(&alice, &b_pub, b"plaintext", b"").unwrap();
    let (enc, ct) = (sealed.enc, sealed.ciphertext);
    let long = vec![7u8; 200];
    // Recipient and sender key lengths: invalid_input.
    for len in (0..=100usize).filter(|&l| l != 32) {
        assert_eq!(
            code(seal(&alice, &long[..len], b"x", b"")),
            CryptoErrorCode::InvalidInput
        );
        assert_eq!(
            code(open(&bob, &long[..len], &enc, &ct, b"")),
            CryptoErrorCode::InvalidInput
        );
        // ... also when enc and the ciphertext are malformed too.
        assert_eq!(
            code(open(&bob, &long[..len], &[], &[], b"")),
            CryptoErrorCode::InvalidInput
        );
    }
    // enc length: open_failed.
    let long_enc = [enc.as_slice(), &long].concat();
    for len in (0..=100usize).filter(|&l| l != 32) {
        assert_eq!(
            code(open(&bob, &a_pub, &long_enc[..len], &ct, b"")),
            OPEN_FAILED
        );
    }
    // Every truncation and some extensions of the ciphertext: open_failed.
    for len in 0..ct.len() {
        assert_eq!(
            code(open(&bob, &a_pub, &enc, &ct[..len], b"")),
            OPEN_FAILED,
            "ct length {len}"
        );
    }
    for extra in 1..=20usize {
        let longer = [ct.as_slice(), &long[..extra]].concat();
        assert_eq!(code(open(&bob, &a_pub, &enc, &longer, b"")), OPEN_FAILED);
    }
    // A bare tag (empty plaintext) under another key.
    assert_eq!(code(open(&bob, &a_pub, &enc, &[0u8; 16], b"")), OPEN_FAILED);
}

#[test]
fn wrong_keys_fail() {
    let (alice, bob, eve) = (keys_from(1, 2), keys_from(3, 4), keys_from(5, 6));
    let (a_pub, b_pub, e_pub) = (
        alice.public_keys().encryption,
        bob.public_keys().encryption,
        eve.public_keys().encryption,
    );
    let sealed = seal(&alice, &b_pub, b"x", b"").unwrap();
    let (enc, ct) = (sealed.enc, sealed.ciphertext);
    // Wrong claimed sender, wrong recipient, sender and recipient swapped, the sender
    // itself (no reflection), the signing key in place of the encryption key.
    assert_eq!(code(open(&bob, &e_pub, &enc, &ct, b"")), OPEN_FAILED);
    assert_eq!(code(open(&eve, &a_pub, &enc, &ct, b"")), OPEN_FAILED);
    assert_eq!(code(open(&alice, &b_pub, &enc, &ct, b"")), OPEN_FAILED);
    assert_eq!(code(open(&alice, &a_pub, &enc, &ct, b"")), OPEN_FAILED);
    assert_eq!(code(open(&bob, &b_pub, &enc, &ct, b"")), OPEN_FAILED);
    assert_eq!(
        code(open(&bob, &alice.public_keys().signing, &enc, &ct, b"")),
        OPEN_FAILED
    );
    // The same X25519 secret with another signing key is the same HPKE identity.
    let bob_twin = keys([99; 32], [4; 32]);
    assert_eq!(open(&bob_twin, &a_pub, &enc, &ct, b"").unwrap(), b"x");
}

#[test]
fn low_order_points_fail_closed_everywhere() {
    let (alice, bob) = (keys_from(1, 2), keys_from(3, 4));
    let (a_pub, b_pub) = (alice.public_keys().encryption, bob.public_keys().encryption);
    let sealed = seal(&alice, &b_pub, b"x", b"").unwrap();
    for u in LOW_ORDER_U {
        let u = hex32(u);
        assert_eq!(
            code(seal(&alice, &u, b"x", b"")),
            CryptoErrorCode::SealFailed
        );
        assert_eq!(
            code(unsafe_seal_with_ikm_e(
                &alice, &u, b"x", b"", b"info", &[1; 32]
            )),
            CryptoErrorCode::SealFailed
        );
        assert_eq!(
            code(open(&bob, &a_pub, &u, &sealed.ciphertext, b"")),
            OPEN_FAILED
        );
        assert_eq!(
            code(open(&bob, &u, &sealed.enc, &sealed.ciphertext, b"")),
            OPEN_FAILED
        );
        assert_eq!(
            code(open(&bob, &u, &u, &sealed.ciphertext, b"")),
            OPEN_FAILED
        );
    }
}

#[test]
fn info_is_bound() {
    let (alice, bob) = (keys_from(1, 2), keys_from(3, 4));
    let (a_pub, b_pub) = (alice.public_keys().encryption, bob.public_keys().encryption);
    let infos: [&[u8]; 5] = [
        HPKE_INFO.as_bytes(),
        b"",
        b"collab-mcp/v1/hpke-auth/messagf",
        b"collab-mcp/v2/hpke-auth/message",
        b"collab-mcp/v1/hpke-auth/message\0",
    ];
    for (i, sealing_info) in infos.iter().enumerate() {
        let sealed =
            unsafe_seal_with_ikm_e(&alice, &b_pub, b"x", b"aad", sealing_info, &[7; 32]).unwrap();
        for (j, opening_info) in infos.iter().enumerate() {
            let r = unsafe_open_with_info(
                &bob,
                &a_pub,
                &sealed.enc,
                &sealed.ciphertext,
                b"aad",
                opening_info,
            );
            if i == j {
                assert_eq!(r.unwrap(), b"x");
            } else {
                assert_eq!(code(r), OPEN_FAILED);
            }
        }
        // The public open uses exactly HPKE_INFO.
        let r = open(&bob, &a_pub, &sealed.enc, &sealed.ciphertext, b"aad");
        assert_eq!(r.is_ok(), i == 0);
    }
}

#[test]
fn a_fresh_ephemeral_key_per_seal() {
    let (alice, bob) = (generate_device_keys(), generate_device_keys());
    let b_pub = bob.public_keys().encryption;
    let mut encs = std::collections::HashSet::new();
    for _ in 0..100 {
        let sealed = seal(&alice, &b_pub, b"same", b"same").unwrap();
        assert!(encs.insert(sealed.enc));
    }
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(128))]

    #[test]
    fn seal_open_round_trip(
        a in any::<[u8; 32]>(),
        b in any::<[u8; 32]>(),
        plaintext in proptest::collection::vec(any::<u8>(), 0..2048),
        aad in proptest::collection::vec(any::<u8>(), 0..256),
    ) {
        let (alice, bob) = (keys([1; 32], a), keys([2; 32], b));
        let sealed = seal(&alice, &bob.public_keys().encryption, &plaintext, &aad).unwrap();
        prop_assert_eq!(sealed.ciphertext.len(), plaintext.len() + HPKE_TAG_LENGTH);
        let opened = open(&bob, &alice.public_keys().encryption, &sealed.enc, &sealed.ciphertext, &aad).unwrap();
        prop_assert_eq!(opened, plaintext);
    }

    #[test]
    fn deterministic_seal_is_a_function_of_its_inputs(
        a in any::<[u8; 32]>(),
        b in any::<[u8; 32]>(),
        ikm in proptest::collection::vec(any::<u8>(), 0..64),
        info in proptest::collection::vec(any::<u8>(), 0..64),
        plaintext in proptest::collection::vec(any::<u8>(), 0..128),
        aad in proptest::collection::vec(any::<u8>(), 0..32),
    ) {
        let (alice, bob) = (keys([1; 32], a), keys([2; 32], b));
        let b_pub = bob.public_keys().encryption;
        let one = unsafe_seal_with_ikm_e(&alice, &b_pub, &plaintext, &aad, &info, &ikm).unwrap();
        let two = unsafe_seal_with_ikm_e(&alice, &b_pub, &plaintext, &aad, &info, &ikm).unwrap();
        prop_assert_eq!(&one, &two);
        let opened = unsafe_open_with_info(&bob, &alice.public_keys().encryption, &one.enc, &one.ciphertext, &aad, &info).unwrap();
        prop_assert_eq!(opened, plaintext);
    }

    #[test]
    fn a_mutated_message_never_opens(
        plaintext in proptest::collection::vec(any::<u8>(), 0..128),
        aad in proptest::collection::vec(any::<u8>(), 0..32),
        position in any::<prop::sample::Index>(),
        bit in 0u8..8,
        target in 0u8..4,
    ) {
        let (alice, bob) = (keys_from(1, 2), keys_from(3, 4));
        let a_pub = alice.public_keys().encryption;
        let sealed = seal(&alice, &bob.public_keys().encryption, &plaintext, &aad).unwrap();
        let (mut enc, mut ct, mut aad2, mut pk) = (sealed.enc.to_vec(), sealed.ciphertext, aad.clone(), a_pub.to_vec());
        let buffer = match target {
            0 => &mut enc,
            1 => &mut ct,
            2 if !aad2.is_empty() => &mut aad2,
            2 => { aad2.push(0); &mut aad2 }
            _ => &mut pk,
        };
        let i = position.index(buffer.len());
        if target != 2 || !aad.is_empty() {
            buffer[i] ^= 1 << bit;
        }
        prop_assert_eq!(code(open(&bob, &pk, &enc, &ct, &aad2)), OPEN_FAILED);
    }

    #[test]
    fn open_never_panics_on_random_input(
        pk in proptest::collection::vec(any::<u8>(), 30..35),
        enc in proptest::collection::vec(any::<u8>(), 30..35),
        ct in proptest::collection::vec(any::<u8>(), 0..64),
        aad in proptest::collection::vec(any::<u8>(), 0..8),
    ) {
        let bob = keys_from(3, 4);
        let r = open(&bob, &pk, &enc, &ct, &aad);
        let expected = if pk.len() != 32 { CryptoErrorCode::InvalidInput } else { OPEN_FAILED };
        prop_assert_eq!(code(r), expected);
    }
}
