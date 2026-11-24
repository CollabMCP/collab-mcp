//! Explicit key confirmation, as recommended in draft-irtf-cfrg-cpace-21 Section 10.4:
//!
//! ```text
//! mac_key = H.hash(b"CPaceMac" || sid || ISK)
//! Ta = MAC(mac_key, lv_cat(Ya, ADa))   (= MSGa, sent by the initiator)
//! Tb = MAC(mac_key, lv_cat(Yb, ADb))   (= MSGb, sent by the responder)
//! ```
//!
//! with `H = SHA-512` and `MAC = HMAC-SHA-512`.
//!
//! Each party MACs the message it sent, so Ta and Tb differ only as long as MSGa and MSGb
//! differ. If an attacker reflects MSGa back as MSGb, the two tags are equal and a
//! reflected Ta would pass as Tb. Three independent checks prevent this: the receiver
//! rejects a message carrying its own point (`cpace.rs`, `REFLECTION`), the function below
//! refuses a transcript with MSGa == MSGb, and the message order (`session.rs`) makes the
//! initiator verify Tb before it ever computes Ta.

use hmac::{Hmac, KeyInit, Mac};
use sha2::{Digest, Sha512};
use zeroize::{Zeroize, Zeroizing};

use super::cpace::ISK_LENGTH;
use super::errors::{CpaceError, CpaceErrorCode};

/// Length of a confirmation tag (HMAC-SHA-512 output).
pub const CONFIRMATION_TAG_LENGTH: usize = 64;

const MAC_LABEL: &[u8] = b"CPaceMac";

/// A confirmation tag. Until it has been sent or verified it authenticates the run, so it
/// is zeroized on drop.
pub(crate) type Tag = Zeroizing<[u8; CONFIRMATION_TAG_LENGTH]>;

/// The party whose tag is computed: the initiator MACs MSGa, the responder MACs MSGb.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Role {
    Initiator,
    Responder,
}

/// Computes the confirmation tag sent by the party with `role`. Fails with `REFLECTION`
/// if MSGa == MSGb.
pub(crate) fn confirmation_tag(
    isk: &[u8; ISK_LENGTH],
    role: Role,
    sid: &[u8],
    initiator_message: &[u8],
    responder_message: &[u8],
) -> Result<Tag, CpaceError> {
    // Messages are public values, so a plain comparison is fine.
    if initiator_message == responder_message {
        return Err(CpaceError::new(
            CpaceErrorCode::Reflection,
            "MSGa and MSGb are identical",
        ));
    }
    let mut key_hash = Sha512::new()
        .chain_update(MAC_LABEL)
        .chain_update(sid)
        .chain_update(isk)
        .finalize();
    let mut mac_key = Zeroizing::new([0u8; 64]);
    mac_key.copy_from_slice(&key_hash);
    key_hash.as_mut_slice().zeroize();

    let message = match role {
        Role::Initiator => initiator_message,
        Role::Responder => responder_message,
    };
    let mut mac = Hmac::<Sha512>::new_from_slice(&mac_key[..])
        .map_err(|_| CpaceError::new(CpaceErrorCode::Internal, "HMAC key rejected"))?;
    mac.update(message);
    let mut output = mac.finalize().into_bytes();
    let mut tag = Zeroizing::new([0u8; CONFIRMATION_TAG_LENGTH]);
    tag.copy_from_slice(&output);
    output.as_mut_slice().zeroize();
    Ok(tag)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bytes::constant_time_equal;
    use crate::pake::encoding::lv_cat;
    use crate::test_util::{hex, vectors, KAT_TA, KAT_TB};

    #[test]
    fn local_known_answers_for_the_b3_run() {
        let v = vectors("cpace-ristretto255-sha512.json");
        let p = &v["protocol"];
        let s = |name: &str| hex(p[name].as_str().unwrap());
        let isk: [u8; 64] = s("ISK_IR").try_into().unwrap();
        let msg_a = lv_cat(&[&s("Ya"), &s("ADa")]);
        let msg_b = lv_cat(&[&s("Yb"), &s("ADb")]);
        let ta = confirmation_tag(&isk, Role::Initiator, &s("sid"), &msg_a, &msg_b).unwrap();
        let tb = confirmation_tag(&isk, Role::Responder, &s("sid"), &msg_a, &msg_b).unwrap();
        assert_eq!(ta[..], hex(KAT_TA)[..]);
        assert_eq!(tb[..], hex(KAT_TB)[..]);
        // A tag is bound to its role.
        assert!(!constant_time_equal(&ta[..], &tb[..]));
        // The tag depends on sid and the ISK.
        let other_sid =
            confirmation_tag(&isk, Role::Initiator, b"other sid 123456", &msg_a, &msg_b);
        assert_ne!(other_sid.unwrap()[..], ta[..]);
        let mut other_isk = isk;
        other_isk[0] ^= 1;
        let other = confirmation_tag(&other_isk, Role::Initiator, &s("sid"), &msg_a, &msg_b);
        assert_ne!(other.unwrap()[..], ta[..]);
    }

    #[test]
    fn identical_messages_are_refused() {
        // The old attack: with MSGb == MSGa the reflected Ta would equal the expected Tb.
        let isk = [9u8; 64];
        for role in [Role::Initiator, Role::Responder] {
            let e =
                confirmation_tag(&isk, role, b"0123456789abcdef", b"same", b"same").unwrap_err();
            assert_eq!(e.code(), CpaceErrorCode::Reflection);
        }
    }
}
