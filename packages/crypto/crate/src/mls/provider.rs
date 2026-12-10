//! The OpenMLS provider of this crate: cryptography on the primitives the crate already
//! uses (`spec/groups.md`, "MLS profile"), the platform CSPRNG, and OpenMLS's in-memory
//! storage, which `super::state` saves and restores as an encrypted blob.
//!
//! Only cipher suite 0x0003 (MLS_128_DHKEMX25519_CHACHA20POLY1305_SHA256_Ed25519) is
//! supported; every other algorithm fails closed. Ed25519 verification is the strict
//! algorithm of `spec/crypto.md` 3.1 (`crate::sign::verify`), not a library default.

use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{ChaCha20Poly1305, Nonce};
use ed25519_dalek::Signer as _;
use hkdf::Hkdf;
use hmac::{Hmac, Mac};
use openmls::prelude::tls_codec::SecretVLBytes;
use openmls_memory_storage::MemoryStorage;
use openmls_traits::crypto::OpenMlsCrypto;
use openmls_traits::random::OpenMlsRand;
use openmls_traits::types::{
    AeadType, Ciphersuite, CryptoError, ExporterSecret, HashType, HpkeAeadType, HpkeCiphertext,
    HpkeConfig, HpkeKdfType, HpkeKemType, HpkeKeyPair, KemOutput, SignatureScheme,
};
use openmls_traits::OpenMlsProvider;
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

use crate::bytes::fill_random;
use crate::mls::hpke_base;

/// The only supported cipher suite.
pub const CIPHERSUITE: Ciphersuite =
    Ciphersuite::MLS_128_DHKEMX25519_CHACHA20POLY1305_SHA256_Ed25519;

const SHA256_LENGTH: usize = 32;
const AEAD_KEY_LENGTH: usize = 32;
const AEAD_NONCE_LENGTH: usize = 12;
const ED25519_LENGTH: usize = 32;

/// Cryptography for OpenMLS.
#[derive(Debug, Default)]
pub struct CollabCrypto;

fn check_hash(hash_type: HashType) -> Result<(), CryptoError> {
    match hash_type {
        HashType::Sha2_256 => Ok(()),
        _ => Err(CryptoError::UnsupportedHashAlgorithm),
    }
}

fn check_hpke(config: &HpkeConfig) -> Result<(), CryptoError> {
    match config {
        HpkeConfig(
            HpkeKemType::DhKem25519,
            HpkeKdfType::HkdfSha256,
            HpkeAeadType::ChaCha20Poly1305,
        ) => Ok(()),
        _ => Err(CryptoError::UnsupportedCiphersuite),
    }
}

fn aead(alg: AeadType, key: &[u8], nonce: &[u8]) -> Result<(ChaCha20Poly1305, Nonce), CryptoError> {
    if alg != AeadType::ChaCha20Poly1305 {
        return Err(CryptoError::UnsupportedAeadAlgorithm);
    }
    if key.len() != AEAD_KEY_LENGTH || nonce.len() != AEAD_NONCE_LENGTH {
        return Err(CryptoError::InvalidLength);
    }
    let cipher = ChaCha20Poly1305::new_from_slice(key).map_err(|_| CryptoError::InvalidLength)?;
    let nonce = Nonce::try_from(nonce).map_err(|_| CryptoError::InvalidLength)?;
    Ok((cipher, nonce))
}

impl OpenMlsCrypto for CollabCrypto {
    fn supports(&self, ciphersuite: Ciphersuite) -> Result<(), CryptoError> {
        if ciphersuite == CIPHERSUITE {
            Ok(())
        } else {
            Err(CryptoError::UnsupportedCiphersuite)
        }
    }

    fn supported_ciphersuites(&self) -> Vec<Ciphersuite> {
        vec![CIPHERSUITE]
    }

    fn hkdf_extract(
        &self,
        hash_type: HashType,
        salt: &[u8],
        ikm: &[u8],
    ) -> Result<SecretVLBytes, CryptoError> {
        check_hash(hash_type)?;
        let (prk, _) = Hkdf::<Sha256>::extract(Some(salt), ikm);
        let out = SecretVLBytes::from(prk.to_vec());
        Ok(out)
    }

    fn hmac(
        &self,
        hash_type: HashType,
        key: &[u8],
        message: &[u8],
    ) -> Result<SecretVLBytes, CryptoError> {
        check_hash(hash_type)?;
        let mut mac = <Hmac<Sha256> as hmac::KeyInit>::new_from_slice(key)
            .map_err(|_| CryptoError::CryptoLibraryError)?;
        mac.update(message);
        Ok(SecretVLBytes::from(mac.finalize().into_bytes().to_vec()))
    }

    fn hkdf_expand(
        &self,
        hash_type: HashType,
        prk: &[u8],
        info: &[u8],
        okm_len: usize,
    ) -> Result<SecretVLBytes, CryptoError> {
        check_hash(hash_type)?;
        if prk.len() != SHA256_LENGTH {
            return Err(CryptoError::InvalidLength);
        }
        let hkdf = Hkdf::<Sha256>::from_prk(prk).map_err(|_| CryptoError::InvalidLength)?;
        let mut okm = Zeroizing::new(vec![0u8; okm_len]);
        hkdf.expand(info, &mut okm[..])
            .map_err(|_| CryptoError::HkdfOutputLengthInvalid)?;
        Ok(SecretVLBytes::from(okm.to_vec()))
    }

    fn hash(&self, hash_type: HashType, data: &[u8]) -> Result<Vec<u8>, CryptoError> {
        check_hash(hash_type)?;
        Ok(Sha256::digest(data).to_vec())
    }

    fn aead_encrypt(
        &self,
        alg: AeadType,
        key: &[u8],
        data: &[u8],
        nonce: &[u8],
        aad: &[u8],
    ) -> Result<Vec<u8>, CryptoError> {
        let (cipher, nonce) = aead(alg, key, nonce)?;
        cipher
            .encrypt(&nonce, Payload { msg: data, aad })
            .map_err(|_| CryptoError::CryptoLibraryError)
    }

    fn aead_decrypt(
        &self,
        alg: AeadType,
        key: &[u8],
        ct_tag: &[u8],
        nonce: &[u8],
        aad: &[u8],
    ) -> Result<Vec<u8>, CryptoError> {
        let (cipher, nonce) = aead(alg, key, nonce)?;
        cipher
            .decrypt(&nonce, Payload { msg: ct_tag, aad })
            .map_err(|_| CryptoError::AeadDecryptionError)
    }

    fn signature_key_gen(&self, alg: SignatureScheme) -> Result<(Vec<u8>, Vec<u8>), CryptoError> {
        if alg != SignatureScheme::ED25519 {
            return Err(CryptoError::UnsupportedSignatureScheme);
        }
        let mut seed = Zeroizing::new([0u8; ED25519_LENGTH]);
        fill_random(&mut seed[..]);
        let key = ed25519_dalek::SigningKey::from_bytes(&seed);
        Ok((seed.to_vec(), key.verifying_key().to_bytes().to_vec()))
    }

    fn verify_signature(
        &self,
        alg: SignatureScheme,
        data: &[u8],
        pk: &[u8],
        signature: &[u8],
    ) -> Result<(), CryptoError> {
        if alg != SignatureScheme::ED25519 {
            return Err(CryptoError::UnsupportedSignatureScheme);
        }
        if crate::sign::verify(pk, data, signature) {
            Ok(())
        } else {
            Err(CryptoError::InvalidSignature)
        }
    }

    fn sign(&self, alg: SignatureScheme, data: &[u8], key: &[u8]) -> Result<Vec<u8>, CryptoError> {
        if alg != SignatureScheme::ED25519 {
            return Err(CryptoError::UnsupportedSignatureScheme);
        }
        let seed: &[u8; ED25519_LENGTH] = key.try_into().map_err(|_| CryptoError::InvalidLength)?;
        let key = ed25519_dalek::SigningKey::from_bytes(seed);
        Ok(key.sign(data).to_bytes().to_vec())
    }

    fn hpke_seal(
        &self,
        config: HpkeConfig,
        pk_r: &[u8],
        info: &[u8],
        aad: &[u8],
        ptxt: &[u8],
    ) -> Result<HpkeCiphertext, CryptoError> {
        check_hpke(&config)?;
        let (enc, ct) =
            hpke_base::seal(pk_r, info, aad, ptxt).map_err(|_| CryptoError::CryptoLibraryError)?;
        Ok(HpkeCiphertext {
            kem_output: enc.into(),
            ciphertext: ct.into(),
        })
    }

    fn hpke_open(
        &self,
        config: HpkeConfig,
        input: &HpkeCiphertext,
        sk_r: &[u8],
        info: &[u8],
        aad: &[u8],
    ) -> Result<Vec<u8>, CryptoError> {
        check_hpke(&config)?;
        hpke_base::open(
            input.kem_output.as_slice(),
            sk_r,
            info,
            aad,
            input.ciphertext.as_slice(),
        )
        .map_err(|_| CryptoError::HpkeDecryptionError)
    }

    fn hpke_setup_sender_and_export(
        &self,
        config: HpkeConfig,
        pk_r: &[u8],
        info: &[u8],
        exporter_context: &[u8],
        exporter_length: usize,
    ) -> Result<(KemOutput, ExporterSecret), CryptoError> {
        check_hpke(&config)?;
        let (enc, secret) = hpke_base::sender_export(pk_r, info, exporter_context, exporter_length)
            .map_err(|_| CryptoError::SenderSetupError)?;
        Ok((enc, ExporterSecret::from(secret.to_vec())))
    }

    fn hpke_setup_receiver_and_export(
        &self,
        config: HpkeConfig,
        enc: &[u8],
        sk_r: &[u8],
        info: &[u8],
        exporter_context: &[u8],
        exporter_length: usize,
    ) -> Result<ExporterSecret, CryptoError> {
        check_hpke(&config)?;
        let secret = hpke_base::receiver_export(enc, sk_r, info, exporter_context, exporter_length)
            .map_err(|_| CryptoError::ReceiverSetupError)?;
        Ok(ExporterSecret::from(secret.to_vec()))
    }

    fn derive_hpke_keypair(
        &self,
        config: HpkeConfig,
        ikm: &[u8],
    ) -> Result<HpkeKeyPair, CryptoError> {
        check_hpke(&config)?;
        let (sk, pk) = hpke_base::derive_key_pair(ikm);
        Ok(HpkeKeyPair {
            private: sk.to_vec().into(),
            public: pk.to_vec(),
        })
    }
}

/// The platform CSPRNG for OpenMLS.
#[derive(Debug, Default)]
pub struct CollabRand;

/// Never returned: a missing CSPRNG panics (see `crate::bytes::fill_random`).
#[derive(Debug)]
pub struct RandError;

impl core::fmt::Display for RandError {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        f.write_str("randomness unavailable")
    }
}

impl std::error::Error for RandError {}

impl OpenMlsRand for CollabRand {
    type Error = RandError;

    fn random_array<const N: usize>(&self) -> Result<[u8; N], Self::Error> {
        let mut out = [0u8; N];
        fill_random(&mut out);
        Ok(out)
    }

    fn random_vec(&self, len: usize) -> Result<Vec<u8>, Self::Error> {
        let mut out = vec![0u8; len];
        fill_random(&mut out);
        Ok(out)
    }
}

/// Crypto, randomness and the in-memory storage of one operation.
#[derive(Debug, Default)]
pub struct CollabProvider {
    crypto: CollabCrypto,
    rand: CollabRand,
    pub(crate) storage: MemoryStorage,
}

impl CollabProvider {
    pub(crate) fn with_storage(storage: MemoryStorage) -> Self {
        Self {
            crypto: CollabCrypto,
            rand: CollabRand,
            storage,
        }
    }
}

impl OpenMlsProvider for CollabProvider {
    type CryptoProvider = CollabCrypto;
    type RandProvider = CollabRand;
    type StorageProvider = MemoryStorage;

    fn storage(&self) -> &Self::StorageProvider {
        &self.storage
    }

    fn crypto(&self) -> &Self::CryptoProvider {
        &self.crypto
    }

    fn rand(&self) -> &Self::RandProvider {
        &self.rand
    }
}
