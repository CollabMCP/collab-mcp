//! Encrypted blobs: the MLS identity (the device's MLS signature key and its binding) and
//! the state of a group or of a pending join (OpenMLS's storage map). Both leave the crate
//! only encrypted (`spec/groups.md`, "Device state").
//!
//! ```text
//! blob      = version (1) = 0x01 || nonce (24) || XChaCha20-Poly1305 ciphertext
//! AEAD key  = HKDF-SHA256(ikm = MLS key, salt = empty, info = label, L = 32)
//! AAD       = label || 0x00 || version || context
//! ```
//!
//! The MLS key is a 32-byte key the caller derives from its keychain root secret with its
//! own label (`collab-mcp/v1/group-state`), never the device-key wrapping key
//! (`spec/crypto.md` 5). The state plaintext is the storage map with its entries sorted
//! by key: `count (4) || (key len (4) || key || value len (4) || value)*`.

use std::collections::HashMap;
use std::sync::RwLock;

use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{XChaCha20Poly1305, XNonce};
use hkdf::Hkdf;
use openmls_memory_storage::MemoryStorage;
use sha2::Sha256;
use zeroize::Zeroizing;

use crate::bytes::fill_random;
use crate::errors::{CryptoError, CryptoErrorCode};

const VERSION: u8 = 0x01;
const NONCE_LENGTH: usize = 24;
const TAG_LENGTH: usize = 16;
/// Length of the caller's MLS key.
pub const MLS_KEY_LENGTH: usize = 32;
/// Label of group state blobs.
pub const STATE_LABEL: &str = "collab-mcp/v1/mls-state";
/// Label of pending-join state blobs (a key package's private keys).
pub const PENDING_LABEL: &str = "collab-mcp/v1/mls-pending";
/// Label of the MLS identity blob.
pub const IDENTITY_LABEL: &str = "collab-mcp/v1/mls-identity";
/// Largest state the crate accepts (a group of tens of devices is far smaller).
const MAX_STATE_LENGTH: usize = 16 * 1024 * 1024;

/// HKDF `info` deriving the MLS key from the keychain root secret (crypto.md 5a).
pub const GROUP_STATE_LABEL: &str = "collab-mcp/v1/group-state";

/// The MLS key: HKDF-SHA256(ikm = root, salt = "", info = "collab-mcp/v1/group-state").
pub fn mls_key_from_root(root: &[u8]) -> Result<Zeroizing<[u8; 32]>, CryptoError> {
    let root: &[u8; 32] = root
        .try_into()
        .map_err(|_| CryptoError::invalid_input("root must be 32 bytes"))?;
    let mut out = Zeroizing::new([0u8; 32]);
    Hkdf::<Sha256>::new(None, root)
        .expand(GROUP_STATE_LABEL.as_bytes(), &mut out[..])
        .expect("32 bytes is within the HKDF limit");
    Ok(out)
}

fn key(mls_key: &[u8], label: &str) -> Result<Zeroizing<[u8; 32]>, CryptoError> {
    let mls_key: &[u8; MLS_KEY_LENGTH] = mls_key
        .try_into()
        .map_err(|_| CryptoError::invalid_input("mlsKey must be 32 bytes"))?;
    let mut out = Zeroizing::new([0u8; 32]);
    Hkdf::<Sha256>::new(None, mls_key)
        .expand(label.as_bytes(), &mut out[..])
        .expect("32 bytes is within the HKDF limit");
    Ok(out)
}

fn aad(label: &str, context: &[u8]) -> Vec<u8> {
    let mut out = label.as_bytes().to_vec();
    out.push(0);
    out.push(VERSION);
    out.extend_from_slice(context);
    out
}

/// Encrypts `plaintext` for `label` and `context`.
pub(crate) fn seal_blob(
    mls_key: &[u8],
    label: &str,
    context: &[u8],
    plaintext: &[u8],
) -> Result<Vec<u8>, CryptoError> {
    let k = key(mls_key, label)?;
    let cipher = XChaCha20Poly1305::new_from_slice(&k[..]).expect("key is 32 bytes");
    let mut nonce = [0u8; NONCE_LENGTH];
    fill_random(&mut nonce);
    let ct = cipher
        .encrypt(
            &XNonce::from(nonce),
            Payload {
                msg: plaintext,
                aad: &aad(label, context),
            },
        )
        .map_err(|_| CryptoError::new(CryptoErrorCode::SealFailed, "state seal failed"))?;
    let mut out = Vec::with_capacity(1 + NONCE_LENGTH + ct.len());
    out.push(VERSION);
    out.extend_from_slice(&nonce);
    out.extend_from_slice(&ct);
    Ok(out)
}

/// Decrypts a blob made by [`seal_blob`] with the same label and context.
pub(crate) fn open_blob(
    mls_key: &[u8],
    label: &str,
    context: &[u8],
    blob: &[u8],
) -> Result<Zeroizing<Vec<u8>>, CryptoError> {
    let k = key(mls_key, label)?;
    let failed = || {
        CryptoError::new(
            CryptoErrorCode::UnwrapFailed,
            "state could not be decrypted",
        )
    };
    if blob.len() < 1 + NONCE_LENGTH + TAG_LENGTH || blob.len() > MAX_STATE_LENGTH {
        return Err(failed());
    }
    if blob[0] != VERSION {
        return Err(CryptoError::new(
            CryptoErrorCode::UnsupportedVersion,
            "unknown state version",
        ));
    }
    let cipher = XChaCha20Poly1305::new_from_slice(&k[..]).expect("key is 32 bytes");
    let nonce = XNonce::try_from(&blob[1..1 + NONCE_LENGTH]).map_err(|_| failed())?;
    cipher
        .decrypt(
            &nonce,
            Payload {
                msg: &blob[1 + NONCE_LENGTH..],
                aad: &aad(label, context),
            },
        )
        .map(Zeroizing::new)
        .map_err(|_| failed())
}

/// Serializes OpenMLS's storage map, entries sorted by key (deterministic).
pub(crate) fn serialize_storage(storage: &MemoryStorage) -> Zeroizing<Vec<u8>> {
    let values = storage.values.read().expect("storage lock");
    let mut entries: Vec<(&Vec<u8>, &Vec<u8>)> = values.iter().collect();
    entries.sort_by(|a, b| a.0.cmp(b.0));
    let mut out = Zeroizing::new(Vec::new());
    out.extend_from_slice(&(entries.len() as u32).to_be_bytes());
    for (k, v) in entries {
        out.extend_from_slice(&(k.len() as u32).to_be_bytes());
        out.extend_from_slice(k);
        out.extend_from_slice(&(v.len() as u32).to_be_bytes());
        out.extend_from_slice(v);
    }
    out
}

/// Restores a storage map; `None` for malformed input.
pub(crate) fn deserialize_storage(bytes: &[u8]) -> Option<MemoryStorage> {
    let mut at = 0usize;
    let mut take = |n: usize| -> Option<&[u8]> {
        let end = at.checked_add(n)?;
        let out = bytes.get(at..end)?;
        at = end;
        Some(out)
    };
    let count = u32::from_be_bytes(take(4)?.try_into().ok()?);
    let mut map = HashMap::new();
    for _ in 0..count {
        let kl = u32::from_be_bytes(take(4)?.try_into().ok()?) as usize;
        let k = take(kl)?.to_vec();
        let vl = u32::from_be_bytes(take(4)?.try_into().ok()?) as usize;
        let v = take(vl)?.to_vec();
        if map.insert(k, v).is_some() {
            return None;
        }
    }
    if at != bytes.len() {
        return None;
    }
    Some(MemoryStorage {
        values: RwLock::new(map),
    })
}

/// Encrypts a storage map as a state blob for `context` (the group id, or a pending join
/// id).
pub(crate) fn save_state(
    storage: &MemoryStorage,
    mls_key: &[u8],
    context: &[u8],
) -> Result<Vec<u8>, CryptoError> {
    seal_blob(mls_key, STATE_LABEL, context, &serialize_storage(storage))
}

/// Encrypts the storage of a pending join (a key package's private keys).
pub(crate) fn save_pending(
    storage: &MemoryStorage,
    mls_key: &[u8],
    context: &[u8],
) -> Result<Vec<u8>, CryptoError> {
    seal_blob(mls_key, PENDING_LABEL, context, &serialize_storage(storage))
}

/// Decrypts a pending-join blob for `context`.
pub(crate) fn load_pending(
    blob: &[u8],
    mls_key: &[u8],
    context: &[u8],
) -> Result<MemoryStorage, CryptoError> {
    let plaintext = open_blob(mls_key, PENDING_LABEL, context, blob)?;
    deserialize_storage(&plaintext).ok_or(CryptoError::new(
        CryptoErrorCode::UnwrapFailed,
        "malformed state",
    ))
}

/// Decrypts a state blob for `context`.
pub(crate) fn load_state(
    blob: &[u8],
    mls_key: &[u8],
    context: &[u8],
) -> Result<MemoryStorage, CryptoError> {
    let plaintext = open_blob(mls_key, STATE_LABEL, context, blob)?;
    deserialize_storage(&plaintext).ok_or(CryptoError::new(
        CryptoErrorCode::UnwrapFailed,
        "malformed state",
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn storage_round_trip_is_deterministic_and_bound() {
        let s = MemoryStorage::default();
        s.values
            .write()
            .unwrap()
            .insert(b"b".to_vec(), b"2".to_vec());
        s.values
            .write()
            .unwrap()
            .insert(b"a".to_vec(), b"1".to_vec());
        let one = serialize_storage(&s);
        let back = deserialize_storage(&one).unwrap();
        assert_eq!(serialize_storage(&back)[..], one[..]);
        let key = [9u8; 32];
        let blob = save_state(&s, &key, b"group-1").unwrap();
        assert!(load_state(&blob, &key, b"group-1").is_ok());
        assert!(load_state(&blob, &key, b"group-2").is_err());
        assert!(load_state(&blob, &[8u8; 32], b"group-1").is_err());
        let mut t = blob.clone();
        *t.last_mut().unwrap() ^= 1;
        assert!(load_state(&t, &key, b"group-1").is_err());
        assert!(deserialize_storage(&one[..one.len() - 1]).is_none());
    }
}
