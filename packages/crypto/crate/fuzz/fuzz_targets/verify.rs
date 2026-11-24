//! Ed25519 verification on arbitrary keys, messages and signatures.
#![no_main]

use collab_mcp_crypto::{device_id_from_signing_key, verify};
use libfuzzer_sys::fuzz_target;

fuzz_target!(|data: &[u8]| {
    // Arbitrary lengths: the first byte splits the input into key, signature and message.
    if let Some((&split, rest)) = data.split_first() {
        let key_len = usize::from(split % 40).min(rest.len());
        let (key, rest) = rest.split_at(key_len);
        let sig_len = 70.min(rest.len());
        let (sig, message) = rest.split_at(sig_len);
        let accepted = verify(key, message, sig);
        assert!(!accepted || (key.len() == 32 && sig.len() == 64));
        assert_eq!(device_id_from_signing_key(key).is_ok(), key.len() == 32);
    }
    // Well-sized input: 32-byte key, 64-byte signature, the rest is the message.
    if data.len() >= 96 {
        let (key, rest) = data.split_at(32);
        let (sig, message) = rest.split_at(64);
        let accepted = verify(key, message, sig);
        // The decision is a pure function of the input.
        assert_eq!(accepted, verify(key, message, sig));
        if accepted {
            // An accepted signature stops verifying when the message changes.
            let mut other = message.to_vec();
            other.push(0);
            assert!(!verify(key, &other, sig));
        }
    }
});
