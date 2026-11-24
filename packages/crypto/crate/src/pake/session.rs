//! Role-bound, single-use CPace sessions with explicit key confirmation. This is the
//! public API of the PAKE module. Message flow (see `spec/pake.md`):
//!
//! ```text
//!   initiator (types the code)                 responder (window owner)
//!   a = CpaceInitiator::new(params)
//!   a.message() (MSGa)          -------->
//!                                              b = CpaceResponder::new(params, MSGa)
//!                               <--------      b.message() (MSGb), b.confirmation_tag() (Tb)
//!   a.receive(MSGb, Tb)  verifies Tb first,
//!   and only then returns Ta
//!   Ta                          -------->
//!                                              b.verify(Ta)
//! ```
//!
//! The ISK never leaves this module: each object picks the correct peer role for
//! verification itself, and returns only the authenticated peer AD on success.

use core::fmt;

use zeroize::{Zeroize, Zeroizing};

use super::confirm::{confirmation_tag, Role, Tag, CONFIRMATION_TAG_LENGTH};
use super::cpace::{
    check_params, finish_raw, initiate_raw, respond_raw, sample_scalar, CpaceParams, SecretScalar,
};
use super::errors::{CpaceError, CpaceErrorCode};
use crate::bytes::constant_time_equal;

/// Moves a secret out of an object and wipes the place it was in. The secrets of the
/// session objects are not kept in an `Option`: taking a value out of an `Option` only
/// rewrites the discriminant (or copies an uninitialized payload over it), which leaves
/// secret bytes in the object. A separate `consumed` flag records the state instead.
fn take_secret<T: Copy + Zeroize>(slot: &mut Zeroizing<T>) -> Zeroizing<T> {
    let copy = Zeroizing::new(**slot);
    slot.zeroize();
    copy
}

/// Successful result of [`CpaceInitiator::receive`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CpaceInitiatorOutput {
    /// Ta: send it to the responder. Only produced after Tb was verified.
    pub confirmation_tag: [u8; CONFIRMATION_TAG_LENGTH],
    /// ADb, authenticated by the run. Parse strictly and check it is not your own.
    pub peer_ad: Vec<u8>,
}

/// Initiator side of one CPace run (the device whose user types the code).
///
/// Opaque: the secret scalar is a private field, is never printed, and is zeroized when it
/// is consumed or the object is dropped. Single use: the first [`receive`](Self::receive)
/// call removes the scalar from the object, whether it succeeds or fails, so each object
/// allows one guess.
pub struct CpaceInitiator {
    scalar: SecretScalar,
    consumed: bool,
    sid: Vec<u8>,
    message: Vec<u8>,
}

impl CpaceInitiator {
    /// Starts a run as initiator. Send [`message`](Self::message) to the responder, then
    /// pass its reply to [`receive`](Self::receive). Fails with `INVALID_PARAMS` on
    /// malformed params.
    pub fn new(params: &CpaceParams<'_>) -> Result<Self, CpaceError> {
        // Validate before drawing randomness; `with_scalar` validates again.
        check_params(params)?;
        Self::with_scalar(params, sample_scalar())
    }

    /// Scalar injection is for test vectors only.
    pub(crate) fn with_scalar(
        params: &CpaceParams<'_>,
        scalar: SecretScalar,
    ) -> Result<Self, CpaceError> {
        let message = initiate_raw(params, &scalar)?;
        Ok(Self {
            scalar,
            consumed: false,
            sid: params.sid.to_vec(),
            message,
        })
    }

    /// MSGa = `lv_cat(Ya, ADa)`, to send to the responder.
    pub fn message(&self) -> &[u8] {
        &self.message
    }

    /// True once [`receive`](Self::receive) has been called.
    pub fn consumed(&self) -> bool {
        self.consumed
    }

    /// Consumes the session without processing a message: the scalar is removed and
    /// zeroized. For callers that must give up a run (for example on a transport error).
    pub fn discard(&mut self) {
        self.consumed = true;
        drop(take_secret(&mut self.scalar));
    }

    /// Processes the responder's MSGb and confirmation tag Tb. Verifies Tb first (constant
    /// time); only on success computes and returns this side's tag Ta and the peer's AD.
    /// Any failure (malformed message, invalid point, reflection, wrong tag, second call)
    /// is an error, and the scalar is gone either way.
    pub fn receive(
        &mut self,
        responder_message: &[u8],
        responder_tag: &[u8],
    ) -> Result<CpaceInitiatorOutput, CpaceError> {
        // The first call consumes the session, whatever happens next. The scalar is wiped
        // from the object here, and the copy when it goes out of scope, on every path.
        if self.consumed {
            return Err(CpaceError::new(
                CpaceErrorCode::StateConsumed,
                "CpaceInitiator was already used",
            ));
        }
        self.consumed = true;
        let scalar = take_secret(&mut self.scalar);
        let raw = finish_raw(&scalar, &self.sid, &self.message, responder_message)?;
        // The peer is the responder: its tag MACs MSGb.
        let expected = confirmation_tag(
            &raw.isk,
            Role::Responder,
            &self.sid,
            &raw.initiator_message,
            &raw.responder_message,
        )?;
        if !constant_time_equal(&expected[..], responder_tag) {
            return Err(CpaceError::new(
                CpaceErrorCode::ConfirmationFailed,
                "responder confirmation tag is invalid",
            ));
        }
        let tag = confirmation_tag(
            &raw.isk,
            Role::Initiator,
            &self.sid,
            &raw.initiator_message,
            &raw.responder_message,
        )?;
        Ok(CpaceInitiatorOutput {
            confirmation_tag: *tag,
            peer_ad: raw.peer_ad,
        })
    }
}

impl fmt::Debug for CpaceInitiator {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("[CpaceInitiator]")
    }
}

/// Responder side of one CPace run (the device that owns the connect window).
///
/// Holds no key material: the ISK is erased right after MSGb, Tb and the expected Ta are
/// computed. Single use: [`verify`](Self::verify) works once; any later call returns
/// `None`. The expected Ta is zeroized when it is consumed or the object is dropped.
pub struct CpaceResponder {
    message: Vec<u8>,
    tag: [u8; CONFIRMATION_TAG_LENGTH],
    expected_peer_tag: Tag,
    consumed: bool,
    peer_ad: Vec<u8>,
}

impl CpaceResponder {
    /// Answers a run as responder: send [`message`](Self::message) and
    /// [`confirmation_tag`](Self::confirmation_tag) together to the initiator, then pass
    /// the initiator's tag to [`verify`](Self::verify). Fails on malformed params or an
    /// invalid initiator message (abort; the connect window must be closed).
    pub fn new(params: &CpaceParams<'_>, initiator_message: &[u8]) -> Result<Self, CpaceError> {
        // Validate before drawing randomness; `with_scalar` validates again.
        check_params(params)?;
        Self::with_scalar(params, initiator_message, sample_scalar())
    }

    /// Scalar injection is for test vectors only.
    pub(crate) fn with_scalar(
        params: &CpaceParams<'_>,
        initiator_message: &[u8],
        scalar: SecretScalar,
    ) -> Result<Self, CpaceError> {
        let raw = respond_raw(params, initiator_message, &scalar)?;
        let tag = confirmation_tag(
            &raw.isk,
            Role::Responder,
            params.sid,
            &raw.initiator_message,
            &raw.responder_message,
        )?;
        // The peer is the initiator: its tag MACs MSGa.
        let expected = confirmation_tag(
            &raw.isk,
            Role::Initiator,
            params.sid,
            &raw.initiator_message,
            &raw.responder_message,
        )?;
        Ok(Self {
            message: raw.responder_message,
            tag: *tag,
            expected_peer_tag: expected,
            consumed: false,
            peer_ad: raw.peer_ad,
        })
        // `raw.isk` and `scalar` are zeroized here.
    }

    /// MSGb = `lv_cat(Yb, ADb)`, to send to the initiator.
    pub fn message(&self) -> &[u8] {
        &self.message
    }

    /// Tb, to send to the initiator together with MSGb.
    pub fn confirmation_tag(&self) -> &[u8; CONFIRMATION_TAG_LENGTH] {
        &self.tag
    }

    /// True once [`verify`](Self::verify) has been called.
    pub fn consumed(&self) -> bool {
        self.consumed
    }

    /// Verifies the initiator's tag Ta (constant time). On success returns the initiator's
    /// AD. Single use: a second call returns `None`, also after a failed first call.
    pub fn verify(&mut self, initiator_tag: &[u8]) -> Option<Vec<u8>> {
        if self.consumed {
            return None;
        }
        self.consumed = true;
        let expected = take_secret(&mut self.expected_peer_tag);
        if constant_time_equal(&expected[..], initiator_tag) {
            Some(self.peer_ad.clone())
        } else {
            None
        }
    }
}

impl fmt::Debug for CpaceResponder {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("[CpaceResponder]")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pake::cpace::scalar_from_bytes;
    use crate::pake::encoding::lv_cat;
    use crate::pake::password::connect_secret_to_password;
    use crate::test_util::{hex, vectors, KAT_TA, KAT_TB};

    struct Inputs {
        password: [u8; 4],
        sid: Vec<u8>,
        ci: Vec<u8>,
    }

    impl Inputs {
        fn new() -> Self {
            Self {
                password: connect_secret_to_password("8741").unwrap(),
                sid: crate::random_bytes(32).unwrap(),
                ci: b"bob#25|initiator:alice|responder:bob".to_vec(),
            }
        }

        fn params<'a>(&'a self, ad: &'a [u8]) -> CpaceParams<'a> {
            CpaceParams {
                password: &self.password,
                sid: &self.sid,
                ci: &self.ci,
                ad,
            }
        }
    }

    fn err_code<T>(result: Result<T, CpaceError>) -> CpaceErrorCode {
        match result {
            Ok(_) => panic!("expected an error"),
            Err(e) => e.code(),
        }
    }

    #[test]
    fn b3_run_through_the_session_objects() {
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
        let mut a =
            CpaceInitiator::with_scalar(&params_a, scalar_from_bytes(&s("ya")).unwrap()).unwrap();
        assert_eq!(a.message(), lv_cat(&[&s("Ya"), &ad_a]));
        let mut b = CpaceResponder::with_scalar(
            &params_b,
            a.message(),
            scalar_from_bytes(&s("yb")).unwrap(),
        )
        .unwrap();
        assert_eq!(b.message(), lv_cat(&[&s("Yb"), &ad_b]));
        assert_eq!(b.confirmation_tag()[..], hex(KAT_TB)[..]);
        let (msg_b, tb) = (b.message().to_vec(), *b.confirmation_tag());
        let out = a.receive(&msg_b, &tb).unwrap();
        assert_eq!(out.confirmation_tag[..], hex(KAT_TA)[..]);
        assert_eq!(out.peer_ad, ad_b);
        assert_eq!(b.verify(&out.confirmation_tag), Some(ad_a));
    }

    #[test]
    fn round_trip_and_fresh_scalars() {
        let inputs = Inputs::new();
        let mut a = CpaceInitiator::new(&inputs.params(b"alice-device-keys")).unwrap();
        let mut b = CpaceResponder::new(&inputs.params(b"bob-device-keys"), a.message()).unwrap();
        assert!(!a.consumed());
        assert!(!b.consumed());
        let (msg_b, tb) = (b.message().to_vec(), *b.confirmation_tag());
        let out = a.receive(&msg_b, &tb).unwrap();
        assert!(a.consumed());
        assert_eq!(out.peer_ad, b"bob-device-keys");
        assert_eq!(
            b.verify(&out.confirmation_tag).as_deref(),
            Some(&b"alice-device-keys"[..])
        );
        assert!(b.consumed());

        let a2 = CpaceInitiator::new(&inputs.params(b"alice-device-keys")).unwrap();
        assert_ne!(a.message(), a2.message());
    }

    #[test]
    fn wrong_code_the_initiator_rejects_tb_and_never_releases_ta() {
        let inputs = Inputs::new();
        let mut wrong = Inputs::new();
        wrong.sid = inputs.sid.clone();
        wrong.password = connect_secret_to_password("8742").unwrap();
        let mut a = CpaceInitiator::new(&inputs.params(b"a")).unwrap();
        let mut b = CpaceResponder::new(&wrong.params(b"b"), a.message()).unwrap();
        let (msg_b, tb) = (b.message().to_vec(), *b.confirmation_tag());
        assert_eq!(
            err_code(a.receive(&msg_b, &tb)),
            CpaceErrorCode::ConfirmationFailed
        );
        assert!(a.consumed());
        // The responder never gets a valid Ta.
        assert_eq!(b.verify(&[0u8; 64]), None);
    }

    #[test]
    fn different_sid_ci_or_substituted_ad_fails_confirmation() {
        let inputs = Inputs::new();
        // different sid
        let other_sid = Inputs::new();
        let mut a = CpaceInitiator::new(&inputs.params(b"a")).unwrap();
        let b = CpaceResponder::new(&other_sid.params(b"b"), a.message()).unwrap();
        let (m, t) = (b.message().to_vec(), *b.confirmation_tag());
        assert_eq!(
            err_code(a.receive(&m, &t)),
            CpaceErrorCode::ConfirmationFailed
        );
        // different CI
        let mut other_ci = Inputs::new();
        other_ci.sid = inputs.sid.clone();
        other_ci.ci = b"bob#26|initiator:alice|responder:bob".to_vec();
        let mut a = CpaceInitiator::new(&inputs.params(b"a")).unwrap();
        let b = CpaceResponder::new(&other_ci.params(b"b"), a.message()).unwrap();
        let (m, t) = (b.message().to_vec(), *b.confirmation_tag());
        assert_eq!(
            err_code(a.receive(&m, &t)),
            CpaceErrorCode::ConfirmationFailed
        );

        // AD substitution in transit, both directions
        let mut a = CpaceInitiator::new(&inputs.params(b"alice")).unwrap();
        let (ya, _) = crate::pake::cpace::parse_message(a.message()).unwrap();
        let forged_a = lv_cat(&[ya, b"mallory"]);
        let mut b = CpaceResponder::new(&inputs.params(b"bob"), &forged_a).unwrap();
        let (m, t) = (b.message().to_vec(), *b.confirmation_tag());
        assert_eq!(
            err_code(a.receive(&m, &t)),
            CpaceErrorCode::ConfirmationFailed
        );
        assert_eq!(b.verify(&t), None);

        let mut a = CpaceInitiator::new(&inputs.params(b"alice")).unwrap();
        let b = CpaceResponder::new(&inputs.params(b"bob"), a.message()).unwrap();
        let (yb, _) = crate::pake::cpace::parse_message(b.message()).unwrap();
        let forged_b = lv_cat(&[yb, b"mallory"]);
        assert_eq!(
            err_code(a.receive(&forged_b, b.confirmation_tag())),
            CpaceErrorCode::ConfirmationFailed
        );
    }

    #[test]
    fn malformed_responder_input_is_an_error_and_consumes() {
        let inputs = Inputs::new();
        let cases: [(&[u8], CpaceErrorCode); 4] = [
            (&[], CpaceErrorCode::InvalidMessage),
            (&[1, 2, 3], CpaceErrorCode::InvalidMessage),
            (&lv_cat(&[&[0u8; 32], b"ad"]), CpaceErrorCode::InvalidPoint),
            (
                &lv_cat(&[&[0xffu8; 32], b"ad"]),
                CpaceErrorCode::InvalidPoint,
            ),
        ];
        for (message, expected) in cases {
            let mut a = CpaceInitiator::new(&inputs.params(b"a")).unwrap();
            assert_eq!(err_code(a.receive(message, &[0u8; 64])), expected);
            assert!(a.consumed());
        }
        // wrong tag lengths
        for tag_len in [0usize, 63, 65] {
            let mut a = CpaceInitiator::new(&inputs.params(b"a")).unwrap();
            let b = CpaceResponder::new(&inputs.params(b"b"), a.message()).unwrap();
            let tag = vec![0u8; tag_len];
            assert_eq!(
                err_code(a.receive(b.message(), &tag)),
                CpaceErrorCode::ConfirmationFailed
            );
        }
    }

    #[test]
    fn reflection_is_rejected() {
        let inputs = Inputs::new();
        // MSGa reflected as MSGb is rejected before any tag is checked.
        let mut a = CpaceInitiator::new(&inputs.params(b"a")).unwrap();
        let own = a.message().to_vec();
        assert_eq!(
            err_code(a.receive(&own, &[0u8; 64])),
            CpaceErrorCode::Reflection
        );
        // Reflected point with a different AD.
        let mut a = CpaceInitiator::new(&inputs.params(b"a")).unwrap();
        let (ya, _) = crate::pake::cpace::parse_message(a.message()).unwrap();
        let reflected = lv_cat(&[ya, b"other"]);
        assert_eq!(
            err_code(a.receive(&reflected, &[0u8; 64])),
            CpaceErrorCode::Reflection
        );
        // The responder does not accept its own Tb as Ta.
        let a = CpaceInitiator::new(&inputs.params(b"a")).unwrap();
        let mut b = CpaceResponder::new(&inputs.params(b"b"), a.message()).unwrap();
        let tb = *b.confirmation_tag();
        assert_eq!(b.verify(&tb), None);
    }

    #[test]
    fn single_use() {
        let inputs = Inputs::new();
        // initiator: second receive fails after a success
        let mut a = CpaceInitiator::new(&inputs.params(b"a")).unwrap();
        let mut b = CpaceResponder::new(&inputs.params(b"b"), a.message()).unwrap();
        let (m, t) = (b.message().to_vec(), *b.confirmation_tag());
        let out = a.receive(&m, &t).unwrap();
        assert_eq!(err_code(a.receive(&m, &t)), CpaceErrorCode::StateConsumed);
        // responder: verify works once
        assert!(b.verify(&out.confirmation_tag).is_some());
        assert_eq!(b.verify(&out.confirmation_tag), None);

        // initiator: second receive fails also after a failed first call
        let mut a = CpaceInitiator::new(&inputs.params(b"a")).unwrap();
        let mut b = CpaceResponder::new(&inputs.params(b"b"), a.message()).unwrap();
        let (m, t) = (b.message().to_vec(), *b.confirmation_tag());
        assert_eq!(
            err_code(a.receive(&m, &[0u8; 64])),
            CpaceErrorCode::ConfirmationFailed
        );
        assert_eq!(err_code(a.receive(&m, &t)), CpaceErrorCode::StateConsumed);
        // initiator: discard consumes without a message
        let mut a = CpaceInitiator::new(&inputs.params(b"a")).unwrap();
        a.discard();
        assert!(a.consumed());
        assert_eq!(err_code(a.receive(&m, &t)), CpaceErrorCode::StateConsumed);
        // responder: a failed first verify consumes the object
        assert_eq!(b.verify(&[0u8; 64]), None);
        assert!(b.consumed());
        assert_eq!(b.verify(&[0u8; 64]), None);
    }

    #[test]
    fn invalid_params_and_messages_fail_at_construction() {
        let inputs = Inputs::new();
        let bad = CpaceParams {
            sid: &[0u8; 8],
            ..inputs.params(b"a")
        };
        assert_eq!(
            err_code(CpaceInitiator::new(&bad)),
            CpaceErrorCode::InvalidParams
        );
        let a = CpaceInitiator::new(&inputs.params(b"a")).unwrap();
        assert_eq!(
            err_code(CpaceResponder::new(&bad, a.message())),
            CpaceErrorCode::InvalidParams
        );
        assert_eq!(
            err_code(CpaceResponder::new(&inputs.params(b"b"), &[1, 2, 3])),
            CpaceErrorCode::InvalidMessage
        );
        assert_eq!(
            err_code(CpaceResponder::new(
                &inputs.params(b"b"),
                &lv_cat(&[&[0u8; 32], b"ad"])
            )),
            CpaceErrorCode::InvalidPoint
        );
    }

    #[test]
    fn debug_reveals_nothing() {
        let inputs = Inputs::new();
        let a = CpaceInitiator::new(&inputs.params(b"a")).unwrap();
        let b = CpaceResponder::new(&inputs.params(b"b"), a.message()).unwrap();
        assert_eq!(format!("{a:?}"), "[CpaceInitiator]");
        assert_eq!(format!("{b:?}"), "[CpaceResponder]");
    }
}
