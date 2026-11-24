//! Wrapped device keys, storage format version 1 (`spec/crypto.md` section 5).
//!
//! ```text
//! version (1) = 0x01 || nonce (24) || XChaCha20-Poly1305 ciphertext (64 + 16 tag)
//!
//! AEAD key  = HKDF-SHA256(ikm = wrapping key, salt = empty, info = WRAP_KEY_LABEL, L = 32)
//! plaintext = Ed25519 seed (32) || X25519 secret (32)
//! AAD       = ASCII WRAP_AAD_LABEL || version byte
//! ```
//!
//! Total length: 105 bytes.

use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{XChaCha20Poly1305, XNonce};
use hkdf::Hkdf;
use sha2::Sha256;
use zeroize::Zeroizing;

use crate::bytes::fill_random;
use crate::errors::{CryptoError, CryptoErrorCode};
use crate::keys::{DeviceKeys, KEY_LENGTH};

/// Format version byte.
pub const WRAP_VERSION: u8 = 0x01;
/// Label of the AEAD associated data (followed by the version byte).
pub const WRAP_AAD_LABEL: &str = "collab-mcp/v1/wrapped-device-keys";
/// HKDF `info` for deriving the AEAD key from the wrapping key.
pub const WRAP_KEY_LABEL: &str = "collab-mcp/v1/wrap-key";
/// Length of the caller-supplied wrapping key.
pub const WRAPPING_KEY_LENGTH: usize = 32;
/// Length of the XChaCha20-Poly1305 nonce.
pub const WRAP_NONCE_LENGTH: usize = 24;
const WRAP_TAG_LENGTH: usize = 16;
const WRAP_PLAINTEXT_LENGTH: usize = 2 * KEY_LENGTH;
/// Total length of a version 1 wrapped blob.
pub const WRAPPED_LENGTH: usize = 1 + WRAP_NONCE_LENGTH + WRAP_PLAINTEXT_LENGTH + WRAP_TAG_LENGTH;

/// `WRAP_AAD_LABEL || WRAP_VERSION`.
const AAD_V1: &[u8] = b"collab-mcp/v1/wrapped-device-keys\x01";

fn check_wrapping_key(wrapping_key: &[u8]) -> Result<&[u8; WRAPPING_KEY_LENGTH], CryptoError> {
    wrapping_key
        .try_into()
        .map_err(|_| CryptoError::invalid_input("wrappingKey must be 32 bytes"))
}

/// The XChaCha20-Poly1305 key derived from the wrapping key (spec section 5).
fn aead_key(wrapping_key: &[u8; WRAPPING_KEY_LENGTH]) -> Zeroizing<[u8; 32]> {
    let mut key = Zeroizing::new([0u8; 32]);
    Hkdf::<Sha256>::new(None, wrapping_key)
        .expand(WRAP_KEY_LABEL.as_bytes(), &mut key[..])
        .expect("32 bytes is within the HKDF limit");
    key
}

/// Encrypts the device's private keys under a caller-provided 32-byte wrapping key with a
/// fresh random nonce. The wrapping key must be uniformly random (for example from the OS
/// keychain; not a password) and must be used only for wrapping device keys.
pub fn wrap_device_keys(keys: &DeviceKeys, wrapping_key: &[u8]) -> Result<Vec<u8>, CryptoError> {
    let wrapping_key = check_wrapping_key(wrapping_key)?;
    let mut nonce = [0u8; WRAP_NONCE_LENGTH];
    fill_random(&mut nonce);
    Ok(wrap_with_nonce(keys, wrapping_key, &nonce))
}

/// UNSAFE outside of [`wrap_device_keys`]: wrap with a caller-chosen nonce. Reusing a nonce
/// under the same wrapping key breaks XChaCha20-Poly1305. The only production caller passes
/// a fresh random nonce; the test-only `testing` module uses it to reproduce vectors.
pub(crate) fn wrap_with_nonce(
    keys: &DeviceKeys,
    wrapping_key: &[u8; WRAPPING_KEY_LENGTH],
    nonce: &[u8; WRAP_NONCE_LENGTH],
) -> Vec<u8> {
    let mut plaintext = Zeroizing::new([0u8; WRAP_PLAINTEXT_LENGTH]);
    plaintext[..KEY_LENGTH].copy_from_slice(&keys.signing_seed()[..]);
    plaintext[KEY_LENGTH..].copy_from_slice(keys.encryption_secret());
    let key = aead_key(wrapping_key);
    let cipher = XChaCha20Poly1305::new_from_slice(&key[..]).expect("key is 32 bytes");
    let ciphertext = cipher
        .encrypt(
            <&XNonce>::from(nonce),
            Payload {
                msg: &plaintext[..],
                aad: AAD_V1,
            },
        )
        .expect("a 64-byte plaintext is within the AEAD limit");
    let mut out = Vec::with_capacity(WRAPPED_LENGTH);
    out.push(WRAP_VERSION);
    out.extend_from_slice(nonce);
    out.extend_from_slice(&ciphertext);
    debug_assert_eq!(out.len(), WRAPPED_LENGTH);
    out
}

/// Decrypts wrapped device keys. Fails closed, in this order (spec section 5):
/// wrapping key not 32 bytes: `invalid_input`; empty input: `unwrap_failed`; unknown
/// version byte: `unsupported_version`; wrong length, wrong key or any modified byte:
/// `unwrap_failed`.
pub fn unwrap_device_keys(wrapped: &[u8], wrapping_key: &[u8]) -> Result<DeviceKeys, CryptoError> {
    let wrapping_key = check_wrapping_key(wrapping_key)?;
    let failed = || {
        CryptoError::new(
            CryptoErrorCode::UnwrapFailed,
            "could not unwrap device keys",
        )
    };
    let Some(&version) = wrapped.first() else {
        return Err(CryptoError::new(
            CryptoErrorCode::UnwrapFailed,
            "wrapped device keys are empty",
        ));
    };
    if version != WRAP_VERSION {
        return Err(CryptoError::new(
            CryptoErrorCode::UnsupportedVersion,
            "unsupported wrapped device keys version",
        ));
    }
    if wrapped.len() != WRAPPED_LENGTH {
        return Err(failed());
    }
    let (nonce, ciphertext) = wrapped[1..]
        .split_first_chunk::<WRAP_NONCE_LENGTH>()
        .ok_or_else(failed)?;
    let key = aead_key(wrapping_key);
    let cipher = XChaCha20Poly1305::new_from_slice(&key[..]).expect("key is 32 bytes");
    let plaintext = Zeroizing::new(
        cipher
            .decrypt(
                <&XNonce>::from(nonce),
                Payload {
                    msg: ciphertext,
                    aad: AAD_V1,
                },
            )
            .map_err(|_| failed())?,
    );
    // The AEAD authenticated exactly 64 bytes; anything else is a closed failure.
    let (signing_seed, encryption_secret) = plaintext
        .split_first_chunk::<KEY_LENGTH>()
        .ok_or_else(failed)?;
    let encryption_secret: &[u8; KEY_LENGTH] =
        encryption_secret.try_into().map_err(|_| failed())?;
    Ok(DeviceKeys::from_secrets(signing_seed, encryption_secret))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::keys::generate_device_keys;
    use crate::sign::{sign, verify};
    use crate::test_util::{hex, hex32, vectors};

    fn code(result: Result<DeviceKeys, CryptoError>) -> CryptoErrorCode {
        result.unwrap_err().code()
    }

    #[test]
    fn constants() {
        assert_eq!(WRAPPED_LENGTH, 105);
        assert_eq!(
            AAD_V1,
            [WRAP_AAD_LABEL.as_bytes(), &[WRAP_VERSION]].concat()
        );
        assert_eq!(
            hex("636f6c6c61622d6d63702f76312f777261702d6b6579"),
            WRAP_KEY_LABEL.as_bytes()
        );
        assert_eq!(
            hex("636f6c6c61622d6d63702f76312f777261707065642d6465766963652d6b65797301"),
            AAD_V1
        );
    }

    #[test]
    fn crypto_json_wrapped_device_keys() {
        let v = vectors("crypto.json");
        let alice = &v["deviceKeys"][0];
        let keys = DeviceKeys::from_secrets(
            &hex32(alice["signingSeed"].as_str().unwrap()),
            &hex32(alice["encryptionSecret"].as_str().unwrap()),
        );
        let w = &v["wrappedDeviceKeys"];
        let s = |name: &str| hex(w[name].as_str().unwrap());
        assert_eq!(w["version"], u64::from(WRAP_VERSION));
        assert_eq!(w["keyLabel"].as_str().unwrap(), WRAP_KEY_LABEL);
        assert_eq!(s("aad"), AAD_V1);
        let wrapping_key: [u8; 32] = s("wrappingKey").try_into().unwrap();
        let nonce: [u8; 24] = s("nonce").try_into().unwrap();
        assert_eq!(aead_key(&wrapping_key)[..], s("aeadKey")[..]);
        assert_eq!(wrap_with_nonce(&keys, &wrapping_key, &nonce), s("wrapped"));

        let unwrapped = unwrap_device_keys(&s("wrapped"), &wrapping_key).unwrap();
        assert_eq!(unwrapped.public_keys(), keys.public_keys());
        assert_eq!(unwrapped.signing_seed()[..], keys.signing_seed()[..]);
        assert_eq!(unwrapped.encryption_secret(), keys.encryption_secret());
    }

    #[test]
    fn round_trip_preserves_both_keys() {
        let keys = generate_device_keys();
        let wrapping_key = [0x42u8; 32];
        let wrapped = wrap_device_keys(&keys, &wrapping_key).unwrap();
        assert_eq!(wrapped.len(), WRAPPED_LENGTH);
        assert_eq!(wrapped[0], WRAP_VERSION);
        let unwrapped = unwrap_device_keys(&wrapped, &wrapping_key).unwrap();
        assert_eq!(unwrapped.public_keys(), keys.public_keys());
        let signature = sign(&unwrapped, b"m");
        assert!(verify(&keys.public_keys().signing, b"m", &signature));
        // random nonce: wrapping twice differs
        assert_ne!(wrapped, wrap_device_keys(&keys, &wrapping_key).unwrap());
    }

    #[test]
    fn unwrap_fails_closed() {
        let keys = generate_device_keys();
        let wrapping_key = [0x42u8; 32];
        let wrapped = wrap_device_keys(&keys, &wrapping_key).unwrap();
        let failed = CryptoErrorCode::UnwrapFailed;

        // wrong key
        assert_eq!(code(unwrap_device_keys(&wrapped, &[0x43u8; 32])), failed);
        // any flipped bit (byte 0 is the version)
        for i in 0..wrapped.len() {
            for bit in 0..8 {
                let mut bad = wrapped.clone();
                bad[i] ^= 1 << bit;
                let expected = if i == 0 {
                    CryptoErrorCode::UnsupportedVersion
                } else {
                    failed
                };
                assert_eq!(code(unwrap_device_keys(&bad, &wrapping_key)), expected);
            }
        }
        // empty, truncation, extension
        assert_eq!(code(unwrap_device_keys(&[], &wrapping_key)), failed);
        assert_eq!(
            code(unwrap_device_keys(&wrapped[..1], &wrapping_key)),
            failed
        );
        assert_eq!(
            code(unwrap_device_keys(&wrapped[..104], &wrapping_key)),
            failed
        );
        let mut longer = wrapped.clone();
        longer.push(0);
        assert_eq!(code(unwrap_device_keys(&longer, &wrapping_key)), failed);
        // unknown version, whatever the length
        for bad in [&[0x00u8][..], &[0x02], &[0xff; 105]] {
            assert_eq!(
                code(unwrap_device_keys(bad, &wrapping_key)),
                CryptoErrorCode::UnsupportedVersion
            );
        }
    }

    #[test]
    fn wrapping_key_must_be_32_bytes() {
        let keys = generate_device_keys();
        let wrapped = wrap_device_keys(&keys, &[1u8; 32]).unwrap();
        for len in [0usize, 16, 31, 33, 64] {
            let key = vec![1u8; len];
            assert_eq!(
                wrap_device_keys(&keys, &key).unwrap_err().code(),
                CryptoErrorCode::InvalidInput
            );
            assert_eq!(
                code(unwrap_device_keys(&wrapped, &key)),
                CryptoErrorCode::InvalidInput
            );
            // The key length is checked before the blob.
            assert_eq!(
                code(unwrap_device_keys(&[], &key)),
                CryptoErrorCode::InvalidInput
            );
        }
    }
}
