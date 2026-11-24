//! HPKE Auth open on arbitrary input, and on mutations of an honest sealed message.
//!
//! The target treats an accepted arbitrary input as a failure, which is right for
//! inputs found by mutation. Do not seed the corpus with a valid message for the fixed
//! keys of this file: a correct implementation accepts it.
#![no_main]

use std::sync::OnceLock;

use collab_mcp_crypto::testing::{unsafe_device_keys_from_secrets, unsafe_seal_with_ikm_e};
use collab_mcp_crypto::{open, CryptoErrorCode, DeviceKeys, HPKE_INFO};
use libfuzzer_sys::fuzz_target;

fn keys() -> &'static (DeviceKeys, DeviceKeys) {
    static KEYS: OnceLock<(DeviceKeys, DeviceKeys)> = OnceLock::new();
    KEYS.get_or_init(|| {
        (
            unsafe_device_keys_from_secrets(&[1; 32], &[2; 32]).unwrap(),
            unsafe_device_keys_from_secrets(&[3; 32], &[4; 32]).unwrap(),
        )
    })
}

fuzz_target!(|data: &[u8]| {
    let (sender, recipient) = keys();
    let sender_public = sender.public_keys().encryption;

    // 1. Arbitrary sender key, enc, aad and ciphertext.
    if data.len() >= 3 {
        let key_len = usize::from(data[0] % 36).min(data.len() - 3);
        let enc_len = usize::from(data[1] % 36).min(data.len() - 3 - key_len);
        let aad_len = usize::from(data[2] % 16).min(data.len() - 3 - key_len - enc_len);
        let rest = &data[3..];
        let (key, rest) = rest.split_at(key_len);
        let (enc, rest) = rest.split_at(enc_len);
        let (aad, ciphertext) = rest.split_at(aad_len);
        match open(recipient, key, enc, ciphertext, aad) {
            // Forging a message for a fixed key is not something a fuzzer finds.
            Ok(_) => panic!("arbitrary input opened"),
            Err(e) => {
                let expected = if key.len() == 32 {
                    CryptoErrorCode::OpenFailed
                } else {
                    CryptoErrorCode::InvalidInput
                };
                assert_eq!(e.code(), expected);
            }
        }
    }

    // 2. An honest message, deterministic in the input, with an XOR mask applied to
    //    enc || ciphertext || aad: it opens exactly when the mask is all zero.
    let split = data.len() / 2;
    let (plaintext, mask) = data.split_at(split);
    let aad = b"fuzz aad";
    let sealed = unsafe_seal_with_ikm_e(
        sender,
        &recipient.public_keys().encryption,
        plaintext,
        aad,
        HPKE_INFO.as_bytes(),
        &[7; 32],
    )
    .unwrap();
    let mut wire = [&sealed.enc[..], &sealed.ciphertext, aad].concat();
    let mut changed = false;
    for (byte, m) in wire.iter_mut().zip(mask) {
        *byte ^= m;
        changed |= *m != 0;
    }
    let (enc, rest) = wire.split_at(32);
    let (ciphertext, aad) = rest.split_at(sealed.ciphertext.len());
    match open(recipient, &sender_public, enc, ciphertext, aad) {
        Ok(opened) => {
            assert!(!changed, "a modified message opened");
            assert_eq!(opened, plaintext);
        }
        Err(e) => {
            assert!(changed, "an honest message did not open");
            assert_eq!(e.code(), CryptoErrorCode::OpenFailed);
        }
    }
});
