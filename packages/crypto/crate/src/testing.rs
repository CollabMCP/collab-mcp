//! TEST ONLY. Deterministic variants of key construction, wrapping, sealing and CPace with
//! fixed, caller-chosen "randomness", used to reproduce test vectors. The counterpart of
//! `packages/crypto-conformance/src/reference/testing/unsafe-deterministic.ts`.
//!
//! This module only exists with the cargo feature `unsafe-testing` (and in this crate's
//! own tests). Never enable the feature in a production build: a fixed wrap nonce or a
//! fixed ephemeral key reused for two inputs breaks confidentiality (ChaCha20 keystream
//! reuse), fixed device secrets are not secret, and a fixed CPace scalar removes the
//! protection of the password.

use crate::errors::CryptoError;
use crate::hpke::{derive_x25519_secret, open_with_info, seal_with_ephemeral, SealedMessage};
use crate::keys::{DeviceKeys, KEY_LENGTH};
use crate::pake::cpace::{check_params, scalar_from_bytes};
use crate::pake::{CpaceError, CpaceInitiator, CpaceParams, CpaceResponder};
use crate::wrap::{wrap_with_nonce, WRAPPING_KEY_LENGTH, WRAP_NONCE_LENGTH};

/// Builds a device key handle from fixed secrets.
pub fn unsafe_device_keys_from_secrets(
    signing_seed: &[u8],
    encryption_secret: &[u8],
) -> Result<DeviceKeys, CryptoError> {
    let signing_seed: &[u8; KEY_LENGTH] = signing_seed
        .try_into()
        .map_err(|_| CryptoError::invalid_input("signingSeed must be 32 bytes"))?;
    let encryption_secret: &[u8; KEY_LENGTH] = encryption_secret
        .try_into()
        .map_err(|_| CryptoError::invalid_input("encryptionSecret must be 32 bytes"))?;
    Ok(DeviceKeys::from_secrets(signing_seed, encryption_secret))
}

/// `wrap_device_keys` with a fixed nonce.
pub fn unsafe_wrap_device_keys_with_nonce(
    keys: &DeviceKeys,
    wrapping_key: &[u8],
    nonce: &[u8],
) -> Result<Vec<u8>, CryptoError> {
    let wrapping_key: &[u8; WRAPPING_KEY_LENGTH] = wrapping_key
        .try_into()
        .map_err(|_| CryptoError::invalid_input("wrappingKey must be 32 bytes"))?;
    let nonce: &[u8; WRAP_NONCE_LENGTH] = nonce
        .try_into()
        .map_err(|_| CryptoError::invalid_input("nonce must be 24 bytes"))?;
    Ok(wrap_with_nonce(keys, wrapping_key, nonce))
}

/// HPKE Auth seal with an explicit `info` and the ephemeral key `DeriveKeyPair(ikmE)`
/// (RFC 9180 7.1.3), as in the RFC test vectors.
pub fn unsafe_seal_with_ikm_e(
    sender_keys: &DeviceKeys,
    recipient_encryption_public_key: &[u8],
    plaintext: &[u8],
    aad: &[u8],
    info: &[u8],
    ikm_e: &[u8],
) -> Result<SealedMessage, CryptoError> {
    let ephemeral_secret = derive_x25519_secret(ikm_e);
    seal_with_ephemeral(
        sender_keys,
        recipient_encryption_public_key,
        plaintext,
        aad,
        info,
        &ephemeral_secret,
    )
}

/// HPKE Auth open with an explicit `info` (the production `open` fixes `info`).
pub fn unsafe_open_with_info(
    recipient_keys: &DeviceKeys,
    sender_encryption_public_key: &[u8],
    enc: &[u8],
    ciphertext: &[u8],
    aad: &[u8],
    info: &[u8],
) -> Result<Vec<u8>, CryptoError> {
    open_with_info(
        recipient_keys,
        sender_encryption_public_key,
        enc,
        ciphertext,
        aad,
        info,
    )
}

/// CPace initiator with a fixed scalar (32 bytes, little-endian, in `[1, group_order)`).
pub fn unsafe_cpace_initiator_with_scalar(
    params: &CpaceParams<'_>,
    scalar: &[u8],
) -> Result<CpaceInitiator, CpaceError> {
    // Same order as the TypeScript module: params first, then the scalar.
    check_params(params)?;
    CpaceInitiator::with_scalar(params, scalar_from_bytes(scalar)?)
}

/// CPace responder with a fixed scalar (32 bytes, little-endian, in `[1, group_order)`).
pub fn unsafe_cpace_responder_with_scalar(
    params: &CpaceParams<'_>,
    initiator_message: &[u8],
    scalar: &[u8],
) -> Result<CpaceResponder, CpaceError> {
    // Same order as the TypeScript module: params first, then the scalar.
    check_params(params)?;
    CpaceResponder::with_scalar(params, initiator_message, scalar_from_bytes(scalar)?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::errors::CryptoErrorCode;
    use crate::pake::CpaceErrorCode;
    use crate::test_util::{hex, vectors, KAT_TA, KAT_TB};
    use crate::{open, sign, unwrap_device_keys, HPKE_INFO};

    /// Rebuilds every derived value of `spec/test-vectors/crypto.json` from its inputs,
    /// through the same entry points the WebAssembly test build exposes.
    #[test]
    fn crypto_json_is_reproduced_from_its_inputs() {
        let v = vectors("crypto.json");
        let s = |value: &serde_json::Value| hex(value.as_str().unwrap());
        let key = |i: usize| {
            let k = &v["deviceKeys"][i];
            let keys =
                unsafe_device_keys_from_secrets(&s(&k["signingSeed"]), &s(&k["encryptionSecret"]))
                    .unwrap();
            assert_eq!(
                keys.public_keys().signing[..],
                s(&k["signingPublicKey"])[..]
            );
            assert_eq!(
                keys.public_keys().encryption[..],
                s(&k["encryptionPublicKey"])[..]
            );
            keys
        };
        let (alice, bob) = (key(0), key(1));
        assert_eq!(
            alice.device_id(),
            v["deviceId"]["cases"][0]["deviceId"].as_str().unwrap()
        );
        assert_eq!(
            bob.device_id(),
            v["deviceId"]["cases"][1]["deviceId"].as_str().unwrap()
        );

        let signature = sign(&alice, &s(&v["signature"]["message"]));
        assert_eq!(signature[..], s(&v["signature"]["signature"])[..]);

        let w = &v["wrappedDeviceKeys"];
        let wrapped =
            unsafe_wrap_device_keys_with_nonce(&alice, &s(&w["wrappingKey"]), &s(&w["nonce"]))
                .unwrap();
        assert_eq!(wrapped, s(&w["wrapped"]));
        let unwrapped = unwrap_device_keys(&wrapped, &s(&w["wrappingKey"])).unwrap();
        assert_eq!(unwrapped.public_keys(), alice.public_keys());

        let h = &v["hpkeAuthSeal"];
        assert_eq!(s(&h["info"]), HPKE_INFO.as_bytes());
        let sealed = unsafe_seal_with_ikm_e(
            &alice,
            &bob.public_keys().encryption,
            &s(&h["plaintext"]),
            &s(&h["aad"]),
            &s(&h["info"]),
            &s(&h["ikmE"]),
        )
        .unwrap();
        assert_eq!(sealed.enc[..], s(&h["enc"])[..]);
        assert_eq!(sealed.ciphertext, s(&h["ciphertext"]));
        let opened = open(
            &bob,
            &alice.public_keys().encryption,
            &sealed.enc,
            &sealed.ciphertext,
            &s(&h["aad"]),
        )
        .unwrap();
        assert_eq!(opened, s(&h["plaintext"]));
        let opened = unsafe_open_with_info(
            &bob,
            &alice.public_keys().encryption,
            &sealed.enc,
            &sealed.ciphertext,
            &s(&h["aad"]),
            &s(&h["info"]),
        )
        .unwrap();
        assert_eq!(opened, s(&h["plaintext"]));
    }

    #[test]
    fn input_lengths_are_checked() {
        let invalid = CryptoErrorCode::InvalidInput;
        let code = |r: Result<DeviceKeys, CryptoError>| r.unwrap_err().code();
        assert_eq!(
            code(unsafe_device_keys_from_secrets(&[0; 31], &[0; 32])),
            invalid
        );
        assert_eq!(
            code(unsafe_device_keys_from_secrets(&[0; 32], &[0; 33])),
            invalid
        );
        let keys = unsafe_device_keys_from_secrets(&[1; 32], &[2; 32]).unwrap();
        for (key_len, nonce_len) in [(31usize, 24usize), (32, 23), (32, 25), (33, 24)] {
            let r = unsafe_wrap_device_keys_with_nonce(
                &keys,
                &vec![0u8; key_len],
                &vec![0u8; nonce_len],
            );
            assert_eq!(r.unwrap_err().code(), invalid);
        }
    }

    #[test]
    fn cpace_b3_with_fixed_scalars() {
        let v = vectors("cpace-ristretto255-sha512.json");
        let p = &v["protocol"];
        let s = |name: &str| hex(p[name].as_str().unwrap());
        let (prs, sid, ci, ad_a, ad_b) = (s("PRS"), s("sid"), s("CI"), s("ADa"), s("ADb"));
        let params_a = CpaceParams {
            password: &prs,
            sid: &sid,
            ci: &ci,
            ad: &ad_a,
        };
        let params_b = CpaceParams {
            ad: &ad_b,
            ..params_a
        };
        let mut a = unsafe_cpace_initiator_with_scalar(&params_a, &s("ya")).unwrap();
        let mut b = unsafe_cpace_responder_with_scalar(&params_b, a.message(), &s("yb")).unwrap();
        assert_eq!(b.confirmation_tag()[..], hex(KAT_TB)[..]);
        let (msg_b, tb) = (b.message().to_vec(), *b.confirmation_tag());
        let out = a.receive(&msg_b, &tb).unwrap();
        assert_eq!(out.confirmation_tag[..], hex(KAT_TA)[..]);
        assert_eq!(b.verify(&out.confirmation_tag), Some(ad_a.clone()));

        // out-of-range scalars are rejected
        for bad in [vec![0u8; 32], vec![0xff; 32], vec![1u8; 31]] {
            let e = unsafe_cpace_initiator_with_scalar(&params_a, &bad)
                .err()
                .unwrap();
            assert_eq!(e.code(), CpaceErrorCode::InvalidParams);
            let e = unsafe_cpace_responder_with_scalar(&params_b, &msg_b, &bad)
                .err()
                .unwrap();
            assert_eq!(e.code(), CpaceErrorCode::InvalidParams);
        }
    }
}
