//! Wrapped device keys through the public API: vectors, exhaustive negative tests,
//! properties.

// These tests use the fixed-randomness helpers: `cargo test --features unsafe-testing`.
#![cfg(feature = "unsafe-testing")]

mod common;

use collab_mcp_crypto::testing::unsafe_wrap_device_keys_with_nonce;
use collab_mcp_crypto::{
    generate_device_keys, sign, unwrap_device_keys, wrap_device_keys, CryptoError, CryptoErrorCode,
    DeviceKeys, WRAPPED_LENGTH, WRAPPING_KEY_LENGTH, WRAP_AAD_LABEL, WRAP_KEY_LABEL,
    WRAP_NONCE_LENGTH, WRAP_VERSION,
};
use common::{hex, hex32, keys, keys_from, vectors};
use proptest::prelude::*;

fn code(result: Result<DeviceKeys, CryptoError>) -> CryptoErrorCode {
    result.unwrap_err().code()
}

const FAILED: CryptoErrorCode = CryptoErrorCode::UnwrapFailed;
const VERSION: CryptoErrorCode = CryptoErrorCode::UnsupportedVersion;
const INVALID: CryptoErrorCode = CryptoErrorCode::InvalidInput;

#[test]
fn constants() {
    assert_eq!(WRAP_VERSION, 1);
    assert_eq!(WRAPPED_LENGTH, 105);
    assert_eq!(WRAPPING_KEY_LENGTH, 32);
    assert_eq!(WRAP_NONCE_LENGTH, 24);
    assert_eq!(WRAP_AAD_LABEL, "collab-mcp/v1/wrapped-device-keys");
    assert_eq!(WRAP_KEY_LABEL, "collab-mcp/v1/wrap-key");
}

#[test]
fn crypto_json_vector() {
    let v = vectors("crypto.json");
    let alice = keys(
        hex32(v["deviceKeys"][0]["signingSeed"].as_str().unwrap()),
        hex32(v["deviceKeys"][0]["encryptionSecret"].as_str().unwrap()),
    );
    let w = &v["wrappedDeviceKeys"];
    let s = |name: &str| hex(w[name].as_str().unwrap());
    let wrapped =
        unsafe_wrap_device_keys_with_nonce(&alice, &s("wrappingKey"), &s("nonce")).unwrap();
    assert_eq!(wrapped, s("wrapped"));
    let unwrapped = unwrap_device_keys(&s("wrapped"), &s("wrappingKey")).unwrap();
    assert_eq!(unwrapped.public_keys(), alice.public_keys());
    // The derived AEAD key is not a wrapping key.
    assert_eq!(
        code(unwrap_device_keys(&s("wrapped"), &s("aeadKey"))),
        FAILED
    );
}

#[test]
fn layout() {
    let k = keys_from(1, 2);
    let nonce = [0xabu8; 24];
    let wrapped = unsafe_wrap_device_keys_with_nonce(&k, &[3; 32], &nonce).unwrap();
    assert_eq!(wrapped.len(), 105);
    assert_eq!(wrapped[0], 0x01);
    assert_eq!(wrapped[1..25], nonce);
    // The secrets do not appear in the blob.
    assert!(!wrapped.windows(8).any(|w| w == [1u8; 8] || w == [2u8; 8]));
}

#[test]
fn every_single_bit_flip_fails() {
    let k = generate_device_keys();
    let key = [0x42u8; 32];
    let wrapped = wrap_device_keys(&k, &key).unwrap();
    for i in 0..wrapped.len() * 8 {
        let mut bad = wrapped.clone();
        bad[i / 8] ^= 1 << (i % 8);
        let expected = if i < 8 { VERSION } else { FAILED };
        assert_eq!(
            code(unwrap_device_keys(&bad, &key)),
            expected,
            "blob bit {i}"
        );
    }
    for i in 0..32 * 8 {
        let mut bad = key;
        bad[i / 8] ^= 1 << (i % 8);
        assert_eq!(
            code(unwrap_device_keys(&wrapped, &bad)),
            FAILED,
            "key bit {i}"
        );
    }
}

#[test]
fn every_version_byte_and_every_length() {
    let k = generate_device_keys();
    let key = [0x42u8; 32];
    let wrapped = wrap_device_keys(&k, &key).unwrap();
    for version in 0..=255u8 {
        let mut blob = wrapped.clone();
        blob[0] = version;
        let r = unwrap_device_keys(&blob, &key);
        if version == 1 {
            assert_eq!(r.unwrap().public_keys(), k.public_keys());
        } else {
            assert_eq!(code(r), VERSION, "version {version}");
        }
        // The version is checked before the length.
        for len in [1usize, 2, 104] {
            let r = unwrap_device_keys(&blob[..len], &key);
            assert_eq!(code(r), if version == 1 { FAILED } else { VERSION });
        }
    }
    let long = [wrapped.as_slice(), &[0u8; 200]].concat();
    for len in (0..=300usize).filter(|&l| l != 105) {
        assert_eq!(
            code(unwrap_device_keys(&long[..len], &key)),
            FAILED,
            "length {len}"
        );
    }
    assert_eq!(code(unwrap_device_keys(&[], &key)), FAILED);
}

#[test]
fn every_wrapping_key_length() {
    let k = generate_device_keys();
    let wrapped = wrap_device_keys(&k, &[1; 32]).unwrap();
    let long = [1u8; 100];
    for len in (0..=100usize).filter(|&l| l != 32) {
        assert_eq!(
            wrap_device_keys(&k, &long[..len]).unwrap_err().code(),
            INVALID
        );
        assert_eq!(code(unwrap_device_keys(&wrapped, &long[..len])), INVALID);
        // The key length comes first, whatever the blob is.
        assert_eq!(code(unwrap_device_keys(&[], &long[..len])), INVALID);
        assert_eq!(code(unwrap_device_keys(&[2], &long[..len])), INVALID);
        assert_eq!(
            unsafe_wrap_device_keys_with_nonce(&k, &long[..len], &[0; 24])
                .unwrap_err()
                .code(),
            INVALID
        );
    }
    for len in (0..=60usize).filter(|&l| l != 24) {
        assert_eq!(
            unsafe_wrap_device_keys_with_nonce(&k, &[1; 32], &long[..len])
                .unwrap_err()
                .code(),
            INVALID
        );
    }
}

#[test]
fn blobs_are_not_interchangeable() {
    let (a, b) = (keys_from(1, 2), keys_from(3, 4));
    let key = [9u8; 32];
    let wa = unsafe_wrap_device_keys_with_nonce(&a, &key, &[1; 24]).unwrap();
    let wb = unsafe_wrap_device_keys_with_nonce(&b, &key, &[2; 24]).unwrap();
    // Splicing nonce, ciphertext or tag of one blob into another fails.
    for (start, end) in [(1usize, 25usize), (25, 89), (89, 105), (25, 57), (57, 89)] {
        let mut spliced = wa.clone();
        spliced[start..end].copy_from_slice(&wb[start..end]);
        assert_eq!(
            code(unwrap_device_keys(&spliced, &key)),
            FAILED,
            "{start}..{end}"
        );
    }
    assert_eq!(
        unwrap_device_keys(&wa, &key).unwrap().public_keys(),
        a.public_keys()
    );
    assert_eq!(
        unwrap_device_keys(&wb, &key).unwrap().public_keys(),
        b.public_keys()
    );
}

#[test]
fn random_nonce_per_wrap() {
    let k = generate_device_keys();
    let mut nonces = std::collections::HashSet::new();
    for _ in 0..100 {
        let wrapped = wrap_device_keys(&k, &[5; 32]).unwrap();
        assert!(nonces.insert(wrapped[1..25].to_vec()));
    }
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(128))]

    #[test]
    fn wrap_unwrap_round_trip(seed in any::<[u8; 32]>(), secret in any::<[u8; 32]>(), key in any::<[u8; 32]>()) {
        let k = keys(seed, secret);
        let wrapped = wrap_device_keys(&k, &key).unwrap();
        prop_assert_eq!(wrapped.len(), WRAPPED_LENGTH);
        let again = unwrap_device_keys(&wrapped, &key).unwrap();
        prop_assert_eq!(again.public_keys(), k.public_keys());
        prop_assert_eq!(again.device_id(), k.device_id());
        prop_assert_eq!(sign(&again, b"m"), sign(&k, b"m"));
        // Both secrets survive exactly: wrapping the copy with the same nonce gives the
        // same blob.
        let nonce: [u8; 24] = wrapped[1..25].try_into().unwrap();
        prop_assert_eq!(unsafe_wrap_device_keys_with_nonce(&again, &key, &nonce).unwrap(), wrapped);
    }

    #[test]
    fn a_wrong_key_never_unwraps(seed in any::<[u8; 32]>(), key in any::<[u8; 32]>(), other in any::<[u8; 32]>()) {
        prop_assume!(key != other);
        let wrapped = wrap_device_keys(&keys(seed, [1; 32]), &key).unwrap();
        prop_assert_eq!(code(unwrap_device_keys(&wrapped, &other)), FAILED);
    }

    #[test]
    fn unwrap_never_panics_on_random_input(blob in proptest::collection::vec(any::<u8>(), 0..220), key in proptest::collection::vec(any::<u8>(), 31..34)) {
        let r = unwrap_device_keys(&blob, &key);
        let expected = if key.len() != 32 {
            INVALID
        } else if blob.is_empty() {
            FAILED
        } else if blob[0] != 1 {
            VERSION
        } else {
            FAILED
        };
        prop_assert_eq!(code(r), expected);
    }

    #[test]
    fn random_blobs_with_the_right_shape_fail(body in proptest::collection::vec(any::<u8>(), 104), key in any::<[u8; 32]>()) {
        let blob = [&[1u8][..], &body].concat();
        prop_assert_eq!(code(unwrap_device_keys(&blob, &key)), FAILED);
    }
}
