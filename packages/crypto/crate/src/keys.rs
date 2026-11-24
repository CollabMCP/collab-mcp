//! Device keys and device ID (`spec/crypto.md` sections 1 and 2).

use core::fmt;

use ed25519_dalek::SigningKey;
use sha2::{Digest, Sha256};
use x25519_dalek::{x25519, X25519_BASEPOINT_BYTES};
use zeroize::Zeroizing;

use crate::bytes::{base64url_nopad, fill_random};
use crate::errors::CryptoError;

/// Length of an Ed25519 secret seed, Ed25519 public key, X25519 secret and public key.
pub const KEY_LENGTH: usize = 32;

/// Domain separation prefix for device IDs (ASCII, no terminator).
pub const DEVICE_ID_PREFIX: &str = "collab-mcp/v1/device-id";

/// The public half of a device identity.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DevicePublicKeys {
    /// Ed25519 public key.
    pub signing: [u8; KEY_LENGTH],
    /// X25519 public key.
    pub encryption: [u8; KEY_LENGTH],
}

/// Opaque handle to one device's private keys (Ed25519 signing and X25519 encryption).
///
/// The secrets are private fields, are zeroized when the handle is dropped, and no
/// method, `Debug` output or conversion exposes them. The handle is deliberately neither
/// `Clone` nor `Copy`. The only way to get the secrets out of the crate is
/// [`crate::wrap_device_keys`] (encrypted).
pub struct DeviceKeys {
    /// Ed25519 key; holds the 32-byte seed and zeroizes it on drop.
    signing: SigningKey,
    /// X25519 secret as generated (unclamped; clamping happens inside X25519).
    encryption_secret: Zeroizing<[u8; KEY_LENGTH]>,
    public: DevicePublicKeys,
}

impl DeviceKeys {
    /// Builds a handle from raw secrets. Production callers: key generation and unwrap.
    pub(crate) fn from_secrets(
        signing_seed: &[u8; KEY_LENGTH],
        encryption_secret: &[u8; KEY_LENGTH],
    ) -> Self {
        let signing = SigningKey::from_bytes(signing_seed);
        let encryption_secret = Zeroizing::new(*encryption_secret);
        let public = DevicePublicKeys {
            signing: signing.verifying_key().to_bytes(),
            encryption: x25519(*encryption_secret, X25519_BASEPOINT_BYTES),
        };
        Self {
            signing,
            encryption_secret,
            public,
        }
    }

    /// The device's public keys.
    pub fn public_keys(&self) -> DevicePublicKeys {
        self.public
    }

    /// The device ID of this identity.
    pub fn device_id(&self) -> String {
        device_id(&self.public.signing)
    }

    pub(crate) fn signing_key(&self) -> &SigningKey {
        &self.signing
    }

    pub(crate) fn signing_seed(&self) -> Zeroizing<[u8; KEY_LENGTH]> {
        Zeroizing::new(self.signing.to_bytes())
    }

    pub(crate) fn encryption_secret(&self) -> &[u8; KEY_LENGTH] {
        &self.encryption_secret
    }
}

impl fmt::Debug for DeviceKeys {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "[DeviceKeys {}]", self.device_id())
    }
}

/// Creates a new device identity with fresh, independent random Ed25519 and X25519 keys.
pub fn generate_device_keys() -> DeviceKeys {
    let mut signing_seed = Zeroizing::new([0u8; KEY_LENGTH]);
    let mut encryption_secret = Zeroizing::new([0u8; KEY_LENGTH]);
    fill_random(&mut signing_seed[..]);
    fill_random(&mut encryption_secret[..]);
    DeviceKeys::from_secrets(&signing_seed, &encryption_secret)
}

fn device_id(signing_public_key: &[u8; KEY_LENGTH]) -> String {
    let digest = Sha256::new()
        .chain_update(DEVICE_ID_PREFIX.as_bytes())
        .chain_update(signing_public_key)
        .finalize();
    base64url_nopad(&digest[..16])
}

/// Device ID: base64url (no padding) of the first 16 bytes of
/// `SHA-256(DEVICE_ID_PREFIX || signingPublicKey)`. Always 22 characters. The input must be
/// exactly 32 bytes; it is not checked to be a valid curve point.
pub fn device_id_from_signing_key(signing_public_key: &[u8]) -> Result<String, CryptoError> {
    let key: &[u8; KEY_LENGTH] = signing_public_key
        .try_into()
        .map_err(|_| CryptoError::invalid_input("signingPublicKey must be 32 bytes"))?;
    Ok(device_id(key))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::errors::CryptoErrorCode;
    use crate::test_util::{hex, hex32, vectors};

    #[test]
    fn generate_gives_distinct_identities() {
        let a = generate_device_keys();
        let b = generate_device_keys();
        assert_ne!(a.public_keys().signing, b.public_keys().signing);
        assert_ne!(a.public_keys().encryption, b.public_keys().encryption);
        assert_ne!(a.signing_seed()[..], a.encryption_secret()[..]);
    }

    #[test]
    fn crypto_json_device_keys() {
        let v = vectors("crypto.json");
        for k in v["deviceKeys"].as_array().unwrap() {
            let keys = DeviceKeys::from_secrets(
                &hex32(k["signingSeed"].as_str().unwrap()),
                &hex32(k["encryptionSecret"].as_str().unwrap()),
            );
            let public = keys.public_keys();
            assert_eq!(
                public.signing[..],
                hex(k["signingPublicKey"].as_str().unwrap())[..]
            );
            assert_eq!(
                public.encryption[..],
                hex(k["encryptionPublicKey"].as_str().unwrap())[..]
            );
            // The secrets are stored as given (the X25519 secret unclamped).
            assert_eq!(
                keys.signing_seed()[..],
                hex(k["signingSeed"].as_str().unwrap())[..]
            );
            assert_eq!(
                keys.encryption_secret()[..],
                hex(k["encryptionSecret"].as_str().unwrap())[..]
            );
        }
    }

    #[test]
    fn rfc7748_x25519_vectors() {
        // Pins the X25519 function used for the device encryption key and for HPKE.
        let v = vectors("rfc7748-x25519.json");
        let cases = v["scalarMult"].as_array().unwrap();
        assert_eq!(cases.len(), 2);
        for c in cases {
            let out = x25519(
                hex32(c["scalar"].as_str().unwrap()),
                hex32(c["u"].as_str().unwrap()),
            );
            assert_eq!(out[..], hex(c["output"].as_str().unwrap())[..]);
        }
        let dh = &v["diffieHellman"];
        let alice_private = hex32(dh["alicePrivate"].as_str().unwrap());
        let bob_private = hex32(dh["bobPrivate"].as_str().unwrap());
        let alice = DeviceKeys::from_secrets(&[1u8; 32], &alice_private);
        let bob = DeviceKeys::from_secrets(&[2u8; 32], &bob_private);
        let alice_public = alice.public_keys().encryption;
        let bob_public = bob.public_keys().encryption;
        assert_eq!(
            alice_public[..],
            hex(dh["alicePublic"].as_str().unwrap())[..]
        );
        assert_eq!(bob_public[..], hex(dh["bobPublic"].as_str().unwrap())[..]);
        let shared = hex(dh["sharedSecret"].as_str().unwrap());
        assert_eq!(x25519(alice_private, bob_public)[..], shared[..]);
        assert_eq!(x25519(bob_private, alice_public)[..], shared[..]);
    }

    #[test]
    fn crypto_json_device_ids() {
        let v = vectors("crypto.json");
        assert_eq!(v["deviceId"]["prefix"].as_str().unwrap(), DEVICE_ID_PREFIX);
        assert_eq!(
            hex(v["deviceId"]["prefixHex"].as_str().unwrap()),
            DEVICE_ID_PREFIX.as_bytes()
        );
        for c in v["deviceId"]["cases"].as_array().unwrap() {
            let id =
                device_id_from_signing_key(&hex(c["signingPublicKey"].as_str().unwrap())).unwrap();
            assert_eq!(id, c["deviceId"].as_str().unwrap());
            assert_eq!(id.len(), 22);
            assert!(matches!(id.as_bytes()[21], b'A' | b'Q' | b'g' | b'w'));
        }
    }

    #[test]
    fn device_id_rejects_wrong_length() {
        for len in [0usize, 31, 33, 64] {
            let err = device_id_from_signing_key(&vec![0u8; len]).unwrap_err();
            assert_eq!(err.code(), CryptoErrorCode::InvalidInput);
        }
    }

    #[test]
    fn debug_output_has_no_secret_bytes() {
        let seed = [0x11u8; 32];
        let secret = [0x22u8; 32];
        let keys = DeviceKeys::from_secrets(&seed, &secret);
        let text = format!("{keys:?}");
        assert_eq!(text, format!("[DeviceKeys {}]", keys.device_id()));
        assert!(!text.contains("1111"));
        assert!(!text.contains("2222"));
        assert!(!text.contains("17, 17"));
        assert!(!text.contains("34, 34"));
    }
}
