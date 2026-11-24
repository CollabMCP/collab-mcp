//! Unwrapping arbitrary blobs, and mutations of an honest blob.
//!
//! The target treats an accepted arbitrary input as a failure, which is right for
//! inputs found by mutation. Do not seed the corpus with a valid blob for the fixed
//! keys of this file: a correct implementation accepts it.
#![no_main]

use std::sync::OnceLock;

use collab_mcp_crypto::testing::{
    unsafe_device_keys_from_secrets, unsafe_wrap_device_keys_with_nonce,
};
use collab_mcp_crypto::{unwrap_device_keys, CryptoErrorCode, DeviceKeys};
use libfuzzer_sys::fuzz_target;

const WRAPPING_KEY: [u8; 32] = [0x42; 32];

fn honest() -> &'static (DeviceKeys, Vec<u8>) {
    static HONEST: OnceLock<(DeviceKeys, Vec<u8>)> = OnceLock::new();
    HONEST.get_or_init(|| {
        let keys = unsafe_device_keys_from_secrets(&[1; 32], &[2; 32]).unwrap();
        let blob = unsafe_wrap_device_keys_with_nonce(&keys, &WRAPPING_KEY, &[9; 24]).unwrap();
        (keys, blob)
    })
}

fuzz_target!(|data: &[u8]| {
    // 1. Arbitrary blob under the fixed key, and arbitrary key lengths.
    match unwrap_device_keys(data, &WRAPPING_KEY) {
        Ok(_) => panic!("arbitrary blob unwrapped"),
        Err(e) => {
            let expected = match data.first() {
                None | Some(1) => CryptoErrorCode::UnwrapFailed,
                Some(_) => CryptoErrorCode::UnsupportedVersion,
            };
            assert_eq!(e.code(), expected);
        }
    }
    if let Some((&n, rest)) = data.split_first() {
        let key_len = usize::from(n % 40).min(rest.len());
        let (key, blob) = rest.split_at(key_len);
        if key.len() != 32 {
            assert_eq!(
                unwrap_device_keys(blob, key).unwrap_err().code(),
                CryptoErrorCode::InvalidInput
            );
        } else {
            let _ = unwrap_device_keys(blob, key);
        }
    }

    // 2. The honest blob with an XOR mask: it unwraps exactly when the mask is zero.
    let (keys, blob) = honest();
    let mut mutated = blob.clone();
    let mut changed = false;
    for (byte, m) in mutated.iter_mut().zip(data) {
        *byte ^= m;
        changed |= *m != 0;
    }
    match unwrap_device_keys(&mutated, &WRAPPING_KEY) {
        Ok(unwrapped) => {
            assert!(!changed, "a modified blob unwrapped");
            assert_eq!(unwrapped.public_keys(), keys.public_keys());
        }
        Err(_) => assert!(changed, "the honest blob did not unwrap"),
    }
});
