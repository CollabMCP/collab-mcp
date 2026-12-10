//! RFC 9180 HPKE, mode_auth (0x02), single-shot, for exactly one suite:
//! DHKEM(X25519, HKDF-SHA256) / HKDF-SHA256 / ChaCha20Poly1305 (`spec/crypto.md` section 4).
//!
//! Composed only from audited primitives (`x25519-dalek`, `hkdf`, `chacha20poly1305`). The
//! structure follows RFC 9180 sections 4 (DHKEM), 5.1 (KeySchedule) and 6.1 (single-shot
//! API) step by step, exactly like `packages/crypto-conformance/src/reference/hpke.ts`. The RFC 9180 A.2.3 vector
//! and `spec/test-vectors/crypto.json` pin every step byte for byte.

use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{ChaCha20Poly1305, Nonce};
use hkdf::{Hkdf, HkdfExtract};
use sha2::Sha256;
use subtle::ConstantTimeEq;
use x25519_dalek::{x25519, X25519_BASEPOINT_BYTES};
use zeroize::{Zeroize, Zeroizing};

use crate::bytes::fill_random;
use crate::errors::{CryptoError, CryptoErrorCode};
use crate::keys::{DeviceKeys, KEY_LENGTH};

/// KEM identifier: DHKEM(X25519, HKDF-SHA256).
pub const HPKE_KEM_ID: u16 = 0x0020;
/// KDF identifier: HKDF-SHA256.
pub const HPKE_KDF_ID: u16 = 0x0001;
/// AEAD identifier: ChaCha20Poly1305.
pub const HPKE_AEAD_ID: u16 = 0x0003;
const MODE_AUTH: u8 = 0x02;

/// HPKE `info` for message sealing (ASCII).
pub const HPKE_INFO: &str = "collab-mcp/v1/hpke-auth/message";

/// Size of `enc` (the encapsulated X25519 ephemeral public key).
pub const HPKE_ENC_LENGTH: usize = 32;
/// AEAD tag length; a ciphertext is plaintext length + 16.
pub const HPKE_TAG_LENGTH: usize = 16;

pub(crate) const N_SECRET: usize = 32; // DHKEM(X25519, HKDF-SHA256) Nsecret
pub(crate) const N_K: usize = 32; // ChaCha20Poly1305 Nk
pub(crate) const N_N: usize = 12; // ChaCha20Poly1305 Nn
pub(crate) const N_H: usize = 32; // HKDF-SHA256 Nh

const HPKE_V1: &[u8] = b"HPKE-v1";
/// RFC 9180 4.1: `suite_id = "KEM" || I2OSP(kem_id, 2)`.
pub(crate) const KEM_SUITE_ID: &[u8] = b"KEM\x00\x20";
/// RFC 9180 5.1: `suite_id = "HPKE" || I2OSP(kem_id, 2) || I2OSP(kdf_id, 2) || I2OSP(aead_id, 2)`.
pub(crate) const HPKE_SUITE_ID: &[u8] = b"HPKE\x00\x20\x00\x01\x00\x03";

pub(crate) type Secret<const N: usize> = Zeroizing<[u8; N]>;

/// Marker for an internal failure; mapped to `seal_failed` or `open_failed` by the caller
/// so that nothing but the code leaves the module.
pub(crate) struct Failed;

/// RFC 9180 4: `LabeledExtract(salt, label, ikm)`. The labeled ikm is fed to HMAC in
/// pieces, so the secret `ikm` is never copied into a temporary buffer.
pub(crate) fn labeled_extract(
    suite_id: &[u8],
    salt: &[u8],
    label: &[u8],
    ikm: &[u8],
) -> Secret<N_H> {
    let mut extract = HkdfExtract::<Sha256>::new(Some(salt));
    extract.input_ikm(HPKE_V1);
    extract.input_ikm(suite_id);
    extract.input_ikm(label);
    extract.input_ikm(ikm);
    let (mut prk, _) = extract.finalize();
    let mut out = Zeroizing::new([0u8; N_H]);
    out.copy_from_slice(&prk);
    prk.as_mut_slice().zeroize();
    out
}

/// RFC 9180 4: `LabeledExpand(prk, label, info, L)`.
pub(crate) fn labeled_expand<const L: usize>(
    suite_id: &[u8],
    prk: &[u8; N_H],
    label: &[u8],
    info: &[u8],
) -> Secret<L> {
    let length = u16::try_from(L).expect("output length fits in two bytes");
    let hkdf = Hkdf::<Sha256>::from_prk(prk).expect("prk has the hash length");
    let mut out = Zeroizing::new([0u8; L]);
    hkdf.expand_multi_info(
        &[&length.to_be_bytes(), HPKE_V1, suite_id, label, info],
        &mut out[..],
    )
    .expect("output length is within the HKDF limit");
    out
}

/// RFC 9180 4: `LabeledExpand(prk, label, info, L)` for a length known only at run time
/// (the HPKE exporter). `Err` when `L` exceeds the HKDF limit or two bytes.
pub(crate) fn labeled_expand_vec(
    suite_id: &[u8],
    prk: &[u8; N_H],
    label: &[u8],
    info: &[u8],
    length: usize,
) -> Result<Zeroizing<Vec<u8>>, Failed> {
    let l = u16::try_from(length).map_err(|_| Failed)?;
    let hkdf = Hkdf::<Sha256>::from_prk(prk).map_err(|_| Failed)?;
    let mut out = Zeroizing::new(vec![0u8; length]);
    hkdf.expand_multi_info(
        &[&l.to_be_bytes(), HPKE_V1, suite_id, label, info],
        &mut out[..],
    )
    .map_err(|_| Failed)?;
    Ok(out)
}

/// X25519 DH. As RFC 9180 7.1.4 requires, fails on an all-zero output; that is exactly the
/// case of a low-order public value (u = 0, 1, p - 1, the two order-8 points and their
/// non-canonical encodings), because the clamped scalar is a multiple of the cofactor.
/// The check is constant time.
pub(crate) fn dh(
    secret_key: &[u8; KEY_LENGTH],
    public_key: &[u8; KEY_LENGTH],
) -> Result<Secret<32>, Failed> {
    let out = Zeroizing::new(x25519(*secret_key, *public_key));
    if bool::from(out.ct_eq(&[0u8; 32])) {
        return Err(Failed);
    }
    Ok(out)
}

/// RFC 9180 4.1: `ExtractAndExpand(dh1 || dh2, kem_context)`.
fn auth_shared_secret(
    dh1: &[u8; 32],
    dh2: &[u8; 32],
    kem_context: &[u8; 3 * KEY_LENGTH],
) -> Secret<N_SECRET> {
    let mut dhs = Zeroizing::new([0u8; 64]);
    dhs[..32].copy_from_slice(dh1);
    dhs[32..].copy_from_slice(dh2);
    let eae_prk = labeled_extract(KEM_SUITE_ID, b"", b"eae_prk", &dhs[..]);
    labeled_expand(KEM_SUITE_ID, &eae_prk, b"shared_secret", kem_context)
}

fn kem_context(
    enc: &[u8; KEY_LENGTH],
    pk_r: &[u8; KEY_LENGTH],
    pk_s: &[u8; KEY_LENGTH],
) -> [u8; 3 * KEY_LENGTH] {
    let mut out = [0u8; 3 * KEY_LENGTH];
    out[..32].copy_from_slice(enc);
    out[32..64].copy_from_slice(pk_r);
    out[64..].copy_from_slice(pk_s);
    out
}

/// RFC 9180 5.1 KeySchedule for mode_auth with the default (empty) psk and psk_id.
/// Returns the AEAD key and base_nonce; the single-shot API uses sequence number 0, so the
/// nonce is base_nonce. The exporter secret is not derived (unused).
fn key_schedule_auth(shared_secret: &[u8; N_SECRET], info: &[u8]) -> (Secret<N_K>, Secret<N_N>) {
    let psk_id_hash = labeled_extract(HPKE_SUITE_ID, b"", b"psk_id_hash", b"");
    let info_hash = labeled_extract(HPKE_SUITE_ID, b"", b"info_hash", info);
    let mut context = [0u8; 1 + 2 * N_H];
    context[0] = MODE_AUTH;
    context[1..1 + N_H].copy_from_slice(&psk_id_hash[..]);
    context[1 + N_H..].copy_from_slice(&info_hash[..]);
    // secret = LabeledExtract(shared_secret, "secret", psk) with psk = ""
    let secret = labeled_extract(HPKE_SUITE_ID, shared_secret, b"secret", b"");
    (
        labeled_expand(HPKE_SUITE_ID, &secret, b"key", &context),
        labeled_expand(HPKE_SUITE_ID, &secret, b"base_nonce", &context),
    )
}

/// RFC 9180 7.1.3 `DeriveKeyPair(ikm)` for DHKEM(X25519, HKDF-SHA256), returning only the
/// secret key. Used by MLS (`DeriveKeyPair` of HPKE keys from secrets) and to reproduce
/// test vectors.
pub(crate) fn derive_x25519_secret(ikm: &[u8]) -> Secret<KEY_LENGTH> {
    let dkp_prk = labeled_extract(KEM_SUITE_ID, b"", b"dkp_prk", ikm);
    labeled_expand(KEM_SUITE_ID, &dkp_prk, b"sk", b"")
}

/// Result of [`seal`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SealedMessage {
    /// Encapsulated ephemeral public key (32 bytes).
    pub enc: [u8; HPKE_ENC_LENGTH],
    /// AEAD ciphertext including the 16-byte tag.
    pub ciphertext: Vec<u8>,
}

/// HPKE Auth mode seal: encrypts `plaintext` to `recipient_encryption_public_key`,
/// authenticated by the sender's static X25519 key. `aad` is authenticated but not
/// encrypted. A fresh ephemeral key is generated for every call.
///
/// Errors: `invalid_input` if the recipient key is not 32 bytes, `seal_failed` for a
/// low-order recipient key.
pub fn seal(
    sender_keys: &DeviceKeys,
    recipient_encryption_public_key: &[u8],
    plaintext: &[u8],
    aad: &[u8],
) -> Result<SealedMessage, CryptoError> {
    seal_with_info(
        sender_keys,
        recipient_encryption_public_key,
        plaintext,
        aad,
        HPKE_INFO.as_bytes(),
    )
}

/// HPKE Auth mode open. Fails with `open_failed` if the ciphertext was not produced by the
/// holder of `sender_encryption_public_key` for this recipient with this aad, or was
/// modified, or has a malformed length; `invalid_input` if the sender key is not 32 bytes.
pub fn open(
    recipient_keys: &DeviceKeys,
    sender_encryption_public_key: &[u8],
    enc: &[u8],
    ciphertext: &[u8],
    aad: &[u8],
) -> Result<Vec<u8>, CryptoError> {
    open_with_info(
        recipient_keys,
        sender_encryption_public_key,
        enc,
        ciphertext,
        aad,
        HPKE_INFO.as_bytes(),
    )
}

/// Seal with an explicit `info` and a fresh random ephemeral key.
pub(crate) fn seal_with_info(
    sender_keys: &DeviceKeys,
    recipient_encryption_public_key: &[u8],
    plaintext: &[u8],
    aad: &[u8],
    info: &[u8],
) -> Result<SealedMessage, CryptoError> {
    // RFC 9180 7.1.2: an X25519 private key is 32 uniformly random bytes.
    let mut ephemeral_secret = Zeroizing::new([0u8; KEY_LENGTH]);
    fill_random(&mut ephemeral_secret[..]);
    seal_with_ephemeral(
        sender_keys,
        recipient_encryption_public_key,
        plaintext,
        aad,
        info,
        &ephemeral_secret,
    )
}

/// UNSAFE outside of [`seal_with_info`]: seal with a caller-chosen ephemeral secret.
/// Reusing an ephemeral secret for two plaintexts to the same recipient reuses the
/// ChaCha20 keystream. The only production caller passes a fresh random secret; the
/// test-only `testing` module uses it to reproduce vectors.
pub(crate) fn seal_with_ephemeral(
    sender_keys: &DeviceKeys,
    recipient_encryption_public_key: &[u8],
    plaintext: &[u8],
    aad: &[u8],
    info: &[u8],
    ephemeral_secret: &[u8; KEY_LENGTH],
) -> Result<SealedMessage, CryptoError> {
    let pk_r: &[u8; KEY_LENGTH] = recipient_encryption_public_key
        .try_into()
        .map_err(|_| CryptoError::invalid_input("recipientEncryptionPublicKey must be 32 bytes"))?;
    seal_inner(sender_keys, pk_r, plaintext, aad, info, ephemeral_secret)
        .map_err(|Failed| CryptoError::new(CryptoErrorCode::SealFailed, "HPKE seal failed"))
}

fn seal_inner(
    sender_keys: &DeviceKeys,
    pk_r: &[u8; KEY_LENGTH],
    plaintext: &[u8],
    aad: &[u8],
    info: &[u8],
    sk_e: &[u8; KEY_LENGTH],
) -> Result<SealedMessage, Failed> {
    let pk_s = sender_keys.public_keys().encryption;
    let sk_s = sender_keys.encryption_secret();
    // RFC 9180 4.1 AuthEncap(pkR, skS)
    let enc = x25519(*sk_e, X25519_BASEPOINT_BYTES);
    let dh1 = dh(sk_e, pk_r)?;
    let dh2 = dh(sk_s, pk_r)?;
    let shared_secret = auth_shared_secret(&dh1, &dh2, &kem_context(&enc, pk_r, &pk_s));
    // RFC 9180 6.1 SealAuth: KeyScheduleS(mode_auth, shared_secret, info, "", "")
    let (key, nonce) = key_schedule_auth(&shared_secret, info);
    let cipher = ChaCha20Poly1305::new_from_slice(&key[..]).map_err(|_| Failed)?;
    let nonce: &Nonce = (&*nonce).into();
    let ciphertext = cipher
        .encrypt(
            nonce,
            Payload {
                msg: plaintext,
                aad,
            },
        )
        .map_err(|_| Failed)?;
    Ok(SealedMessage { enc, ciphertext })
}

/// Open with an explicit `info`.
pub(crate) fn open_with_info(
    recipient_keys: &DeviceKeys,
    sender_encryption_public_key: &[u8],
    enc: &[u8],
    ciphertext: &[u8],
    aad: &[u8],
    info: &[u8],
) -> Result<Vec<u8>, CryptoError> {
    let pk_s: &[u8; KEY_LENGTH] = sender_encryption_public_key
        .try_into()
        .map_err(|_| CryptoError::invalid_input("senderEncryptionPublicKey must be 32 bytes"))?;
    let failed = || CryptoError::new(CryptoErrorCode::OpenFailed, "HPKE open failed");
    let pk_e: &[u8; HPKE_ENC_LENGTH] = enc.try_into().map_err(|_| failed())?;
    if ciphertext.len() < HPKE_TAG_LENGTH {
        return Err(failed());
    }
    open_inner(recipient_keys, pk_s, pk_e, ciphertext, aad, info).map_err(|Failed| failed())
}

fn open_inner(
    recipient_keys: &DeviceKeys,
    pk_s: &[u8; KEY_LENGTH],
    pk_e: &[u8; KEY_LENGTH],
    ciphertext: &[u8],
    aad: &[u8],
    info: &[u8],
) -> Result<Vec<u8>, Failed> {
    let pk_r = recipient_keys.public_keys().encryption;
    let sk_r = recipient_keys.encryption_secret();
    // RFC 9180 4.1 AuthDecap(enc, skR, pkS)
    let dh1 = dh(sk_r, pk_e)?;
    let dh2 = dh(sk_r, pk_s)?;
    let shared_secret = auth_shared_secret(&dh1, &dh2, &kem_context(pk_e, &pk_r, pk_s));
    // RFC 9180 6.1 OpenAuth: KeyScheduleR(mode_auth, shared_secret, info, "", "")
    let (key, nonce) = key_schedule_auth(&shared_secret, info);
    let cipher = ChaCha20Poly1305::new_from_slice(&key[..]).map_err(|_| Failed)?;
    let nonce: &Nonce = (&*nonce).into();
    cipher
        .decrypt(
            nonce,
            Payload {
                msg: ciphertext,
                aad,
            },
        )
        .map_err(|_| Failed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::keys::generate_device_keys;
    use crate::test_util::{hex, hex32, vectors};

    /// Little-endian u-coordinates of low-order points on Curve25519 (RFC 7748 section 6.1
    /// and the libsodium blocklist: 0, 1, p - 1 and the two order-8 points), non-canonical
    /// encodings of 0 and 1 (u = p, u = p + 1), and encodings of 0 and 1 with the ignored
    /// top bit set. Same list as packages/crypto-conformance/src/reference/hpke.test.ts.
    const LOW_ORDER_U: [&str; 9] = [
        "0000000000000000000000000000000000000000000000000000000000000000",
        "0100000000000000000000000000000000000000000000000000000000000000",
        "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
        "e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800",
        "5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157",
        "edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
        "eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
        "0000000000000000000000000000000000000000000000000000000000000080",
        "0100000000000000000000000000000000000000000000000000000000000080",
    ];

    fn code<T: core::fmt::Debug>(result: Result<T, CryptoError>) -> CryptoErrorCode {
        result.unwrap_err().code()
    }

    #[test]
    fn suite_ids() {
        assert_eq!(&KEM_SUITE_ID[..3], b"KEM");
        assert_eq!(KEM_SUITE_ID[3..], HPKE_KEM_ID.to_be_bytes());
        assert_eq!(&HPKE_SUITE_ID[..4], b"HPKE");
        assert_eq!(HPKE_SUITE_ID[4..6], HPKE_KEM_ID.to_be_bytes());
        assert_eq!(HPKE_SUITE_ID[6..8], HPKE_KDF_ID.to_be_bytes());
        assert_eq!(HPKE_SUITE_ID[8..], HPKE_AEAD_ID.to_be_bytes());
        assert_eq!(
            hex("636f6c6c61622d6d63702f76312f68706b652d617574682f6d657373616765"),
            HPKE_INFO.as_bytes()
        );
    }

    #[test]
    fn rfc9180_a_2_3_every_step() {
        let file = vectors("rfc9180-auth-x25519-sha256-chacha20poly1305.json");
        let v = &file["vector"];
        let s = |name: &str| v[name].as_str().unwrap();
        assert_eq!(v["mode"], u64::from(MODE_AUTH));
        assert_eq!(v["kem_id"], u64::from(HPKE_KEM_ID));
        assert_eq!(v["kdf_id"], u64::from(HPKE_KDF_ID));
        assert_eq!(v["aead_id"], u64::from(HPKE_AEAD_ID));

        // DeriveKeyPair (7.1.3)
        let sk_r = derive_x25519_secret(&hex(s("ikmR")));
        let sk_s = derive_x25519_secret(&hex(s("ikmS")));
        let sk_e = derive_x25519_secret(&hex(s("ikmE")));
        assert_eq!(sk_r[..], hex(s("skRm"))[..]);
        assert_eq!(sk_s[..], hex(s("skSm"))[..]);
        assert_eq!(sk_e[..], hex(s("skEm"))[..]);
        let recipient = DeviceKeys::from_secrets(&[1u8; 32], &sk_r);
        let sender = DeviceKeys::from_secrets(&[2u8; 32], &sk_s);
        let pk_r = recipient.public_keys().encryption;
        let pk_s = sender.public_keys().encryption;
        assert_eq!(pk_r[..], hex(s("pkRm"))[..]);
        assert_eq!(pk_s[..], hex(s("pkSm"))[..]);
        let pk_e = x25519(*sk_e, X25519_BASEPOINT_BYTES);
        assert_eq!(pk_e[..], hex(s("pkEm"))[..]);

        // AuthEncap and AuthDecap (4.1)
        let enc_side = auth_shared_secret(
            &dh(&sk_e, &pk_r).ok().unwrap(),
            &dh(&sk_s, &pk_r).ok().unwrap(),
            &kem_context(&pk_e, &pk_r, &pk_s),
        );
        let dec_side = auth_shared_secret(
            &dh(&sk_r, &pk_e).ok().unwrap(),
            &dh(&sk_r, &pk_s).ok().unwrap(),
            &kem_context(&pk_e, &pk_r, &pk_s),
        );
        assert_eq!(enc_side[..], hex(s("shared_secret"))[..]);
        assert_eq!(dec_side[..], enc_side[..]);

        // KeySchedule (5.1)
        let info = hex(s("info"));
        let (key, nonce) = key_schedule_auth(&enc_side, &info);
        assert_eq!(key[..], hex(s("key"))[..]);
        assert_eq!(nonce[..], hex(s("base_nonce"))[..]);

        // Single-shot seal and open (6.1), sequence number 0.
        let e0 = &v["encryptions"][0];
        assert_eq!(e0["nonce"], v["base_nonce"]);
        let pt = hex(e0["pt"].as_str().unwrap());
        let aad = hex(e0["aad"].as_str().unwrap());
        let sealed = seal_with_ephemeral(&sender, &pk_r, &pt, &aad, &info, &sk_e).unwrap();
        assert_eq!(sealed.enc[..], hex(s("enc"))[..]);
        assert_eq!(sealed.ciphertext, hex(e0["ct"].as_str().unwrap()));
        let opened = open_with_info(
            &recipient,
            &pk_s,
            &sealed.enc,
            &sealed.ciphertext,
            &aad,
            &info,
        )
        .unwrap();
        assert_eq!(opened, pt);
    }

    #[test]
    fn crypto_json_hpke_auth_seal() {
        let v = vectors("crypto.json");
        let key = |i: usize, name: &str| hex32(v["deviceKeys"][i][name].as_str().unwrap());
        let alice = DeviceKeys::from_secrets(&key(0, "signingSeed"), &key(0, "encryptionSecret"));
        let bob = DeviceKeys::from_secrets(&key(1, "signingSeed"), &key(1, "encryptionSecret"));
        let h = &v["hpkeAuthSeal"];
        let s = |name: &str| hex(h[name].as_str().unwrap());
        assert_eq!(s("info"), HPKE_INFO.as_bytes());
        let sk_e = derive_x25519_secret(&s("ikmE"));
        let sealed = seal_with_ephemeral(
            &alice,
            &bob.public_keys().encryption,
            &s("plaintext"),
            &s("aad"),
            &s("info"),
            &sk_e,
        )
        .unwrap();
        assert_eq!(sealed.enc[..], s("enc")[..]);
        assert_eq!(sealed.ciphertext, s("ciphertext"));
        let opened = open(
            &bob,
            &alice.public_keys().encryption,
            &sealed.enc,
            &sealed.ciphertext,
            &s("aad"),
        )
        .unwrap();
        assert_eq!(opened, s("plaintext"));
    }

    #[test]
    fn round_trip_and_fresh_ephemeral() {
        let alice = generate_device_keys();
        let bob = generate_device_keys();
        let a_pub = alice.public_keys().encryption;
        let b_pub = bob.public_keys().encryption;
        for (pt, aad) in [
            (&b"hello"[..], &b"aad"[..]),
            (&b""[..], &b""[..]),
            (&[0x5au8; 5000][..], &[1u8; 300][..]),
        ] {
            let sealed = seal(&alice, &b_pub, pt, aad).unwrap();
            assert_eq!(sealed.ciphertext.len(), pt.len() + HPKE_TAG_LENGTH);
            assert_eq!(
                open(&bob, &a_pub, &sealed.enc, &sealed.ciphertext, aad).unwrap(),
                pt
            );
        }
        let one = seal(&alice, &b_pub, b"x", b"").unwrap();
        let two = seal(&alice, &b_pub, b"x", b"").unwrap();
        assert_ne!(one.enc, two.enc);
        assert_ne!(one.ciphertext, two.ciphertext);
    }

    #[test]
    fn open_fails_closed() {
        let alice = generate_device_keys();
        let bob = generate_device_keys();
        let eve = generate_device_keys();
        let a_pub = alice.public_keys().encryption;
        let b_pub = bob.public_keys().encryption;
        let e_pub = eve.public_keys().encryption;
        let sealed = seal(&alice, &b_pub, b"secret message", b"aad").unwrap();
        let (enc, ct) = (sealed.enc, sealed.ciphertext);
        assert!(open(&bob, &a_pub, &enc, &ct, b"aad").is_ok());

        let failed = CryptoErrorCode::OpenFailed;
        // wrong sender key, wrong recipient, wrong aad
        assert_eq!(code(open(&bob, &e_pub, &enc, &ct, b"aad")), failed);
        assert_eq!(code(open(&eve, &a_pub, &enc, &ct, b"aad")), failed);
        assert_eq!(code(open(&bob, &a_pub, &enc, &ct, b"aae")), failed);
        assert_eq!(code(open(&bob, &a_pub, &enc, &ct, b"")), failed);
        // any flipped bit in the ciphertext or tag
        for i in 0..ct.len() {
            let mut bad = ct.clone();
            bad[i] ^= 0x01;
            assert_eq!(code(open(&bob, &a_pub, &enc, &bad, b"aad")), failed);
        }
        // any flipped byte of enc
        for i in 0..enc.len() {
            let mut bad = enc;
            bad[i] ^= 0x01;
            assert_eq!(code(open(&bob, &a_pub, &bad, &ct, b"aad")), failed);
        }
        // malformed lengths
        assert_eq!(code(open(&bob, &a_pub, &enc[..31], &ct, b"aad")), failed);
        assert_eq!(
            code(open(
                &bob,
                &a_pub,
                &[enc.as_slice(), &[0]].concat(),
                &ct,
                b"aad"
            )),
            failed
        );
        assert_eq!(code(open(&bob, &a_pub, &[], &ct, b"aad")), failed);
        assert_eq!(code(open(&bob, &a_pub, &enc, &ct[..15], b"aad")), failed);
        assert_eq!(code(open(&bob, &a_pub, &enc, &[], b"aad")), failed);
        assert_eq!(
            code(open(&bob, &a_pub, &enc, &ct[..ct.len() - 1], b"aad")),
            failed
        );
        assert_eq!(
            code(open(
                &bob,
                &a_pub,
                &enc,
                &[ct.as_slice(), &[0]].concat(),
                b"aad"
            )),
            failed
        );
        // a different info string
        let other = seal_with_info(&alice, &b_pub, b"x", b"", b"collab-mcp/v2/other").unwrap();
        assert_eq!(
            code(open(&bob, &a_pub, &other.enc, &other.ciphertext, b"")),
            failed
        );
    }

    #[test]
    fn wrong_key_lengths_are_invalid_input() {
        let alice = generate_device_keys();
        let bob = generate_device_keys();
        let b_pub = bob.public_keys().encryption;
        let sealed = seal(&alice, &b_pub, b"x", b"").unwrap();
        let invalid = CryptoErrorCode::InvalidInput;
        for len in [0usize, 31, 33] {
            let key = vec![9u8; len];
            assert_eq!(code(seal(&alice, &key, b"x", b"")), invalid);
            assert_eq!(
                code(open(&bob, &key, &sealed.enc, &sealed.ciphertext, b"")),
                invalid
            );
            // The sender key length is checked before the enc and ciphertext lengths.
            assert_eq!(code(open(&bob, &key, &[], &[], b"")), invalid);
        }
    }

    #[test]
    fn low_order_points_fail_closed() {
        let alice = generate_device_keys();
        let bob = generate_device_keys();
        let a_pub = alice.public_keys().encryption;
        let b_pub = bob.public_keys().encryption;
        let sealed = seal(&alice, &b_pub, b"x", b"").unwrap();
        for u in LOW_ORDER_U {
            let u = hex32(u);
            assert_eq!(
                code(seal(&alice, &u, b"x", b"")),
                CryptoErrorCode::SealFailed
            );
            assert_eq!(
                code(open(&bob, &a_pub, &u, &sealed.ciphertext, b"")),
                CryptoErrorCode::OpenFailed
            );
            assert_eq!(
                code(open(&bob, &u, &sealed.enc, &sealed.ciphertext, b"")),
                CryptoErrorCode::OpenFailed
            );
            assert!(dh(alice.encryption_secret(), &u).is_err());
        }
    }
}
