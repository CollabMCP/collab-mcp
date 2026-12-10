//! collab-mcp encryption core.
//!
//! Rust implementation of `spec/crypto.md` (device keys, device ID, Ed25519 signatures with
//! the strict verification rules of section 3.1, HPKE Auth mode, wrapped key storage) and
//! `spec/pake.md` (CPace with explicit key confirmation). It is byte-compatible with the
//! TypeScript reference implementation kept for differential tests in
//! `packages/crypto-conformance/src/reference` and reproduces
//! `spec/test-vectors/*.json`.
//!
//! Rules of this crate:
//!
//! - No I/O. Randomness comes from the platform CSPRNG through `getrandom`.
//! - Primitives come only from the dalek and RustCrypto crates; nothing is hand-rolled.
//!   OpenMLS (audited) provides the MLS protocol logic (`mls`), on this crate's primitives.
//! - Private keys live in opaque handles and leave the crate only wrapped (encrypted).
//! - Secrets are zeroized on drop and compared in constant time.
//! - All untrusted input is validated; every failure is closed (an error, never a
//!   partially valid result). Error messages never contain key material.

#![deny(unsafe_code)]
#![deny(missing_docs)]

mod bytes;
mod errors;
mod hpke;
mod keys;
pub mod mls;
pub mod pake;
mod sign;
#[cfg(test)]
mod test_util;
#[cfg(any(test, feature = "unsafe-testing"))]
pub mod testing;
#[cfg(target_arch = "wasm32")]
pub(crate) mod wasm;
mod wrap;

pub use bytes::{constant_time_equal, random_bytes, MAX_RANDOM_BYTES};
pub use errors::{CryptoError, CryptoErrorCode};
pub use hpke::{
    open, seal, SealedMessage, HPKE_AEAD_ID, HPKE_ENC_LENGTH, HPKE_INFO, HPKE_KDF_ID, HPKE_KEM_ID,
    HPKE_TAG_LENGTH,
};
pub use keys::{
    device_id_from_signing_key, generate_device_keys, DeviceKeys, DevicePublicKeys,
    DEVICE_ID_PREFIX, KEY_LENGTH,
};
pub use sign::{sign, verify, SIGNATURE_LENGTH};
pub use wrap::{
    unwrap_device_keys, wrap_device_keys, WRAPPED_LENGTH, WRAPPING_KEY_LENGTH, WRAP_AAD_LABEL,
    WRAP_KEY_LABEL, WRAP_NONCE_LENGTH, WRAP_VERSION,
};
