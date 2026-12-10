//! RFC 9180 HPKE, mode_base (0x00), for the one suite MLS uses here:
//! DHKEM(X25519, HKDF-SHA256) / HKDF-SHA256 / ChaCha20Poly1305 (MLS cipher suite 0x0003).
//!
//! MLS needs single-shot seal and open, the exporter after setup, and `DeriveKeyPair`.
//! Built on the same helpers as the Auth mode in `crate::hpke` (RFC 9180 sections 4, 5.1,
//! 5.3, 6.1 and 7.1.3), so there is one implementation of every primitive.

use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{ChaCha20Poly1305, Nonce};
use x25519_dalek::{x25519, X25519_BASEPOINT_BYTES};
use zeroize::Zeroizing;

use crate::bytes::fill_random;
use crate::hpke::{
    derive_x25519_secret, dh, labeled_expand, labeled_expand_vec, labeled_extract, Failed, Secret,
    HPKE_SUITE_ID, KEM_SUITE_ID, N_H, N_K, N_N, N_SECRET,
};
use crate::keys::KEY_LENGTH;

const MODE_BASE: u8 = 0x00;
/// Length of `enc` and of X25519 keys.
pub(crate) const ENC_LENGTH: usize = KEY_LENGTH;
const TAG_LENGTH: usize = 16;

/// A base-mode context after setup: the AEAD key, nonce and exporter secret.
struct Context {
    key: Secret<N_K>,
    base_nonce: Secret<N_N>,
    exporter_secret: Secret<N_H>,
}

impl Context {
    /// RFC 9180 5.3 `Export(exporter_context, L)`.
    fn export(&self, exporter_context: &[u8], length: usize) -> Result<Zeroizing<Vec<u8>>, Failed> {
        labeled_expand_vec(
            HPKE_SUITE_ID,
            &self.exporter_secret,
            b"sec",
            exporter_context,
            length,
        )
    }
}

/// RFC 9180 5.1 KeySchedule for mode_base with the default (empty) psk and psk_id.
fn key_schedule_base(shared_secret: &[u8; N_SECRET], info: &[u8]) -> Context {
    let psk_id_hash = labeled_extract(HPKE_SUITE_ID, b"", b"psk_id_hash", b"");
    let info_hash = labeled_extract(HPKE_SUITE_ID, b"", b"info_hash", info);
    let mut context = [0u8; 1 + 2 * N_H];
    context[0] = MODE_BASE;
    context[1..1 + N_H].copy_from_slice(&psk_id_hash[..]);
    context[1 + N_H..].copy_from_slice(&info_hash[..]);
    let secret = labeled_extract(HPKE_SUITE_ID, shared_secret, b"secret", b"");
    Context {
        key: labeled_expand(HPKE_SUITE_ID, &secret, b"key", &context),
        base_nonce: labeled_expand(HPKE_SUITE_ID, &secret, b"base_nonce", &context),
        exporter_secret: labeled_expand(HPKE_SUITE_ID, &secret, b"exp", &context),
    }
}

/// RFC 9180 4.1 `ExtractAndExpand(dh, enc || pkR)`.
fn shared_secret(
    dh: &[u8; 32],
    enc: &[u8; ENC_LENGTH],
    pk_r: &[u8; KEY_LENGTH],
) -> Secret<N_SECRET> {
    let mut kem_context = [0u8; 2 * KEY_LENGTH];
    kem_context[..KEY_LENGTH].copy_from_slice(enc);
    kem_context[KEY_LENGTH..].copy_from_slice(pk_r);
    let eae_prk = labeled_extract(KEM_SUITE_ID, b"", b"eae_prk", dh);
    labeled_expand(KEM_SUITE_ID, &eae_prk, b"shared_secret", &kem_context)
}

fn key32(bytes: &[u8]) -> Result<&[u8; KEY_LENGTH], Failed> {
    bytes.try_into().map_err(|_| Failed)
}

/// RFC 9180 4.1 `Encap(pkR)` + `SetupBaseS` with a caller-chosen ephemeral secret.
fn setup_sender_with(
    pk_r: &[u8; KEY_LENGTH],
    info: &[u8],
    sk_e: &[u8; KEY_LENGTH],
) -> Result<([u8; ENC_LENGTH], Context), Failed> {
    let enc = x25519(*sk_e, X25519_BASEPOINT_BYTES);
    let dh = dh(sk_e, pk_r)?;
    let ss = shared_secret(&dh, &enc, pk_r);
    Ok((enc, key_schedule_base(&ss, info)))
}

fn setup_sender(pk_r: &[u8], info: &[u8]) -> Result<([u8; ENC_LENGTH], Context), Failed> {
    let pk_r = key32(pk_r)?;
    let mut sk_e = Zeroizing::new([0u8; KEY_LENGTH]);
    fill_random(&mut sk_e[..]);
    setup_sender_with(pk_r, info, &sk_e)
}

/// RFC 9180 4.1 `Decap(enc, skR)` + `SetupBaseR`.
fn setup_receiver(enc: &[u8], sk_r: &[u8], info: &[u8]) -> Result<Context, Failed> {
    let enc = key32(enc)?;
    let sk_r = key32(sk_r)?;
    let dh = dh(sk_r, enc)?;
    let pk_r = x25519(*sk_r, X25519_BASEPOINT_BYTES);
    let ss = shared_secret(&dh, enc, &pk_r);
    Ok(key_schedule_base(&ss, info))
}

fn aead_seal(ctx: &Context, aad: &[u8], plaintext: &[u8]) -> Result<Vec<u8>, Failed> {
    let cipher = ChaCha20Poly1305::new_from_slice(&ctx.key[..]).map_err(|_| Failed)?;
    let nonce: &Nonce = (&*ctx.base_nonce).into();
    cipher
        .encrypt(
            nonce,
            Payload {
                msg: plaintext,
                aad,
            },
        )
        .map_err(|_| Failed)
}

fn aead_open(ctx: &Context, aad: &[u8], ciphertext: &[u8]) -> Result<Vec<u8>, Failed> {
    if ciphertext.len() < TAG_LENGTH {
        return Err(Failed);
    }
    let cipher = ChaCha20Poly1305::new_from_slice(&ctx.key[..]).map_err(|_| Failed)?;
    let nonce: &Nonce = (&*ctx.base_nonce).into();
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

/// Single-shot `SealBase(pkR, info, aad, pt)`: (enc, ciphertext).
pub(crate) fn seal(
    pk_r: &[u8],
    info: &[u8],
    aad: &[u8],
    plaintext: &[u8],
) -> Result<(Vec<u8>, Vec<u8>), Failed> {
    let (enc, ctx) = setup_sender(pk_r, info)?;
    Ok((enc.to_vec(), aead_seal(&ctx, aad, plaintext)?))
}

/// Single-shot `OpenBase(enc, skR, info, aad, ct)`.
pub(crate) fn open(
    enc: &[u8],
    sk_r: &[u8],
    info: &[u8],
    aad: &[u8],
    ciphertext: &[u8],
) -> Result<Vec<u8>, Failed> {
    let ctx = setup_receiver(enc, sk_r, info)?;
    aead_open(&ctx, aad, ciphertext)
}

/// `SetupBaseS` then `Export`: (enc, exported secret).
pub(crate) fn sender_export(
    pk_r: &[u8],
    info: &[u8],
    exporter_context: &[u8],
    length: usize,
) -> Result<(Vec<u8>, Zeroizing<Vec<u8>>), Failed> {
    let (enc, ctx) = setup_sender(pk_r, info)?;
    Ok((enc.to_vec(), ctx.export(exporter_context, length)?))
}

/// `SetupBaseR` then `Export`.
pub(crate) fn receiver_export(
    enc: &[u8],
    sk_r: &[u8],
    info: &[u8],
    exporter_context: &[u8],
    length: usize,
) -> Result<Zeroizing<Vec<u8>>, Failed> {
    setup_receiver(enc, sk_r, info)?.export(exporter_context, length)
}

/// RFC 9180 7.1.3 `DeriveKeyPair(ikm)`: (secret key, public key).
pub(crate) fn derive_key_pair(ikm: &[u8]) -> (Secret<KEY_LENGTH>, [u8; KEY_LENGTH]) {
    let sk = derive_x25519_secret(ikm);
    let pk = x25519(*sk, X25519_BASEPOINT_BYTES);
    (sk, pk)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_util::{hex, vectors};

    /// RFC 9180 A.2.1 (DHKEM(X25519, HKDF-SHA256), HKDF-SHA256, ChaCha20Poly1305, Base),
    /// every step from `spec/test-vectors`.
    #[test]
    fn rfc9180_a_2_1_every_step() {
        let file = vectors("rfc9180-base-x25519-sha256-chacha20poly1305.json");
        let v = &file["vector"];
        let s = |name: &str| hex(v[name].as_str().unwrap());
        assert_eq!(v["mode"], u64::from(MODE_BASE));
        let (sk_e, pk_e) = derive_key_pair(&s("ikmE"));
        let (sk_r, pk_r) = derive_key_pair(&s("ikmR"));
        assert_eq!(sk_e[..], s("skEm")[..]);
        assert_eq!(sk_r[..], s("skRm")[..]);
        assert_eq!(pk_e[..], s("pkEm")[..]);
        assert_eq!(pk_r[..], s("pkRm")[..]);
        let info = s("info");
        let (enc, ctx) = setup_sender_with(&pk_r, &info, &sk_e).ok().unwrap();
        assert_eq!(enc[..], s("enc")[..]);
        assert_eq!(ctx.key[..], s("key")[..]);
        assert_eq!(ctx.base_nonce[..], s("base_nonce")[..]);
        assert_eq!(ctx.exporter_secret[..], s("exporter_secret")[..]);
        // Single-shot: the first encryption (sequence number 0).
        let e = &v["encryptions"][0];
        let h = |name: &str| hex(e[name].as_str().unwrap());
        let ct = aead_seal(&ctx, &h("aad"), &h("pt")).ok().unwrap();
        assert_eq!(ct, h("ct"));
        assert_eq!(
            open(&enc, &sk_r[..], &info, &h("aad"), &ct).ok().unwrap(),
            h("pt")
        );
        for x in v["exports"].as_array().unwrap() {
            let context = hex(x["exporter_context"].as_str().unwrap());
            let length = x["L"].as_u64().unwrap() as usize;
            let want = hex(x["exported_value"].as_str().unwrap());
            assert_eq!(ctx.export(&context, length).ok().unwrap()[..], want[..]);
            let r = receiver_export(&enc, &sk_r[..], &info, &context, length)
                .ok()
                .unwrap();
            assert_eq!(r[..], want[..]);
        }
    }

    #[test]
    fn open_fails_closed() {
        let (sk_r, pk_r) = derive_key_pair(b"recipient ikm for the failure test");
        let (enc, ct) = seal(&pk_r, b"info", b"aad", b"hello").ok().unwrap();
        assert!(open(&enc, &sk_r[..], b"info", b"other", &ct).is_err());
        assert!(open(&enc, &sk_r[..], b"other", b"aad", &ct).is_err());
        assert!(open(&enc[..31], &sk_r[..], b"info", b"aad", &ct).is_err());
        assert!(open(&enc, &sk_r[..], b"info", b"aad", &ct[..10]).is_err());
        assert!(seal(&[0u8; 32], b"info", b"aad", b"x").is_err());
        assert_eq!(
            open(&enc, &sk_r[..], b"info", b"aad", &ct).ok().unwrap(),
            b"hello"
        );
    }
}
