//! CPace sessions through the public API: vectors, exhaustive negative tests, properties
//! in both roles.

// These tests use the fixed-randomness helpers: `cargo test --features unsafe-testing`.
#![cfg(feature = "unsafe-testing")]

mod common;

use collab_mcp_crypto::pake::{
    connect_secret_to_password, CpaceError, CpaceErrorCode, CpaceInitiator, CpaceParams,
    CpaceResponder, CONFIRMATION_TAG_LENGTH, CONNECT_SECRET_DIGITS, CPACE_DRAFT, CPACE_LIMITS,
    CPACE_SUITE,
};
use collab_mcp_crypto::testing::{
    unsafe_cpace_initiator_with_scalar, unsafe_cpace_responder_with_scalar,
};
use common::{hex, lv_cat, prepend_len, vectors, GROUP_ORDER_LE};
use proptest::prelude::*;

fn code<T>(result: Result<T, CpaceError>) -> CpaceErrorCode {
    match result {
        Ok(_) => panic!("expected an error"),
        Err(e) => e.code(),
    }
}

const SID: &[u8] = b"0123456789abcdef-window";
const CI: &[u8] = b"bob#25|initiator|responder";

fn params<'a>(password: &'a [u8], ad: &'a [u8]) -> CpaceParams<'a> {
    CpaceParams {
        password,
        sid: SID,
        ci: CI,
        ad,
    }
}

/// A complete honest run; returns (MSGa, MSGb, Tb, Ta).
fn run(password: &[u8]) -> (Vec<u8>, Vec<u8>, [u8; 64], [u8; 64]) {
    let mut a = CpaceInitiator::new(&params(password, b"ad-a")).unwrap();
    let mut b = CpaceResponder::new(&params(password, b"ad-b"), a.message()).unwrap();
    let (msg_a, msg_b, tb) = (
        a.message().to_vec(),
        b.message().to_vec(),
        *b.confirmation_tag(),
    );
    let out = a.receive(&msg_b, &tb).unwrap();
    assert_eq!(out.peer_ad, b"ad-b");
    assert_eq!(
        b.verify(&out.confirmation_tag).as_deref(),
        Some(&b"ad-a"[..])
    );
    (msg_a, msg_b, tb, out.confirmation_tag)
}

#[test]
fn constants_and_error_codes() {
    assert_eq!(CPACE_SUITE, "CPACE-RISTR255-SHA512");
    assert_eq!(CPACE_DRAFT, "draft-irtf-cfrg-cpace-21");
    assert_eq!(CONFIRMATION_TAG_LENGTH, 64);
    assert_eq!(CONNECT_SECRET_DIGITS, 4);
    assert_eq!(
        (
            CPACE_LIMITS.min_sid_length,
            CPACE_LIMITS.max_sid_length,
            CPACE_LIMITS.max_ci_length,
            CPACE_LIMITS.min_ad_length,
            CPACE_LIMITS.max_ad_length,
            CPACE_LIMITS.max_password_length
        ),
        (16, 1024, 4096, 1, 4096, 1024)
    );
    let names: Vec<&str> = [
        CpaceErrorCode::InvalidParams,
        CpaceErrorCode::InvalidMessage,
        CpaceErrorCode::InvalidPoint,
        CpaceErrorCode::Reflection,
        CpaceErrorCode::ConfirmationFailed,
        CpaceErrorCode::StateConsumed,
        CpaceErrorCode::Internal,
    ]
    .iter()
    .map(|c| c.as_str())
    .collect();
    assert_eq!(
        names,
        [
            "INVALID_PARAMS",
            "INVALID_MESSAGE",
            "INVALID_POINT",
            "REFLECTION",
            "CONFIRMATION_FAILED",
            "STATE_CONSUMED",
            "INTERNAL"
        ]
    );
    let e = connect_secret_to_password("x").unwrap_err();
    assert_eq!(
        e.to_string(),
        "INVALID_PARAMS: connect secret must be exactly 4 ASCII digits"
    );
    assert_eq!(e.message(), "connect secret must be exactly 4 ASCII digits");
}

#[test]
fn every_connect_secret() {
    for n in 0..10_000u32 {
        let digits = format!("{n:04}");
        assert_eq!(
            connect_secret_to_password(&digits).unwrap(),
            digits.as_bytes()
        );
    }
    // Every string of length 0..=5 over an alphabet with digits and near-digits.
    let alphabet = [
        '0', '9', ' ', '-', '+', '.', 'a', '/', ':', '\n', '\u{0660}', '\u{ff10}',
    ];
    fn all(alphabet: &[char], length: usize, prefix: &mut String, visit: &mut impl FnMut(&str)) {
        if length == 0 {
            visit(prefix);
            return;
        }
        for &c in alphabet {
            prefix.push(c);
            all(alphabet, length - 1, prefix, visit);
            prefix.pop();
        }
    }
    let mut accepted = 0;
    for length in 0..=5 {
        all(&alphabet, length, &mut String::new(), &mut |s| {
            let valid = s.len() == 4 && s.bytes().all(|b| b.is_ascii_digit());
            assert_eq!(connect_secret_to_password(s).is_ok(), valid, "{s:?}");
            accepted += usize::from(valid);
        });
    }
    assert_eq!(accepted, 16);
}

#[test]
fn draft_b3_vector_through_the_testing_api() {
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
    assert_eq!(a.message(), lv_cat(&[&s("Ya"), &ad_a]));
    let mut b = unsafe_cpace_responder_with_scalar(&params_b, a.message(), &s("yb")).unwrap();
    assert_eq!(b.message(), lv_cat(&[&s("Yb"), &ad_b]));
    assert_eq!([a.message(), b.message()].concat(), s("transcriptIr"));
    let (msg_b, tb) = (b.message().to_vec(), *b.confirmation_tag());
    let out = a.receive(&msg_b, &tb).unwrap();
    assert_eq!(b.verify(&out.confirmation_tag), Some(ad_a.clone()));
    // Out-of-range scalars.
    let mut l_minus_1 = GROUP_ORDER_LE;
    l_minus_1[0] -= 1;
    assert!(unsafe_cpace_initiator_with_scalar(&params_a, &l_minus_1).is_ok());
    for bad in [
        &[0u8; 32][..],
        &GROUP_ORDER_LE,
        &[0xff; 32],
        &[1; 31],
        &[1; 33],
        &[],
    ] {
        assert_eq!(
            code(unsafe_cpace_initiator_with_scalar(&params_a, bad)),
            CpaceErrorCode::InvalidParams
        );
        assert_eq!(
            code(unsafe_cpace_responder_with_scalar(&params_b, &msg_b, bad)),
            CpaceErrorCode::InvalidParams
        );
    }
}

#[test]
fn connect_json_inputs() {
    let v = vectors("connect.json");
    let e = &v["encodings"];
    let s = |name: &str| hex(e[name].as_str().unwrap());
    let password =
        connect_secret_to_password(v["codes"][0]["parsed"]["secret"].as_str().unwrap()).unwrap();
    let (sid, ci, ad) = (s("sid"), s("ci"), s("adBytes"));
    let params_a = CpaceParams {
        password: &password,
        sid: &sid,
        ci: &ci,
        ad: &ad,
    };
    let mut a = CpaceInitiator::new(&params_a).unwrap();
    assert_eq!(a.message()[33..], prepend_len(&ad)[..]);
    let mut b = CpaceResponder::new(
        &CpaceParams {
            ad: b"responder",
            ..params_a
        },
        a.message(),
    )
    .unwrap();
    let (msg_b, tb) = (b.message().to_vec(), *b.confirmation_tag());
    let out = a.receive(&msg_b, &tb).unwrap();
    assert_eq!(b.verify(&out.confirmation_tag), Some(ad));
}

#[test]
fn every_parameter_length_at_and_around_the_limits() {
    let ok = |password: &[u8], sid: &[u8], ci: &[u8], ad: &[u8]| {
        let p = CpaceParams {
            password,
            sid,
            ci,
            ad,
        };
        let initiator = CpaceInitiator::new(&p).map(|a| a.message().to_vec());
        let own = CpaceInitiator::new(&params(b"1234", b"x")).unwrap();
        let responder = CpaceResponder::new(&p, own.message()).is_ok();
        assert_eq!(initiator.is_ok(), responder, "both roles agree");
        if let Err(e) = &initiator {
            assert_eq!(e.code(), CpaceErrorCode::InvalidParams);
        }
        initiator.is_ok()
    };
    let buf = vec![0x61u8; 5000];
    for len in [0usize, 1, 2, 1023, 1024, 1025, 2000] {
        assert_eq!(
            ok(&buf[..len], SID, CI, b"ad"),
            (1..=1024).contains(&len),
            "password {len}"
        );
    }
    for len in [0usize, 1, 15, 16, 17, 1023, 1024, 1025, 2000] {
        assert_eq!(
            ok(b"1234", &buf[..len], CI, b"ad"),
            (16..=1024).contains(&len),
            "sid {len}"
        );
    }
    for len in [0usize, 1, 4095, 4096, 4097, 5000] {
        assert_eq!(
            ok(b"1234", SID, &buf[..len], b"ad"),
            len <= 4096,
            "ci {len}"
        );
    }
    for len in [0usize, 1, 127, 128, 4095, 4096, 4097, 5000] {
        assert_eq!(
            ok(b"1234", SID, CI, &buf[..len]),
            (1..=4096).contains(&len),
            "ad {len}"
        );
    }
}

#[test]
fn every_single_bit_flip_of_every_message_fails_the_run() {
    let password = b"8741";
    // MSGa: the responder either rejects it or the run fails confirmation.
    let a0 = CpaceInitiator::new(&params(password, b"ad-a")).unwrap();
    let msg_a = a0.message().to_vec();
    drop(a0);
    for i in 0..msg_a.len() * 8 {
        let mut a = CpaceInitiator::new(&params(password, b"ad-a")).unwrap();
        let mut bad = a.message().to_vec();
        bad[i / 8] ^= 1 << (i % 8);
        match CpaceResponder::new(&params(password, b"ad-b"), &bad) {
            Err(e) => assert!(
                matches!(
                    e.code(),
                    CpaceErrorCode::InvalidMessage | CpaceErrorCode::InvalidPoint
                ),
                "MSGa bit {i}: {e}"
            ),
            Ok(mut b) => {
                let (msg_b, tb) = (b.message().to_vec(), *b.confirmation_tag());
                assert_eq!(
                    code(a.receive(&msg_b, &tb)),
                    CpaceErrorCode::ConfirmationFailed,
                    "MSGa bit {i}"
                );
                assert_eq!(b.verify(&[0u8; 64]), None);
            }
        }
    }
    // MSGb and Tb: the initiator fails and never releases Ta.
    let probe = CpaceInitiator::new(&params(password, b"ad-a")).unwrap();
    let msg_b_len = CpaceResponder::new(&params(password, b"ad-b"), probe.message())
        .unwrap()
        .message()
        .len();
    for i in 0..msg_b_len * 8 {
        let mut a = CpaceInitiator::new(&params(password, b"ad-a")).unwrap();
        let b = CpaceResponder::new(&params(password, b"ad-b"), a.message()).unwrap();
        let mut bad = b.message().to_vec();
        bad[i / 8] ^= 1 << (i % 8);
        let c = code(a.receive(&bad, b.confirmation_tag()));
        assert!(
            matches!(
                c,
                CpaceErrorCode::InvalidMessage
                    | CpaceErrorCode::InvalidPoint
                    | CpaceErrorCode::ConfirmationFailed
            ),
            "MSGb bit {i}: {c:?}"
        );
        assert!(a.consumed());
    }
    for i in 0..64 * 8 {
        let mut a = CpaceInitiator::new(&params(password, b"ad-a")).unwrap();
        let mut b = CpaceResponder::new(&params(password, b"ad-b"), a.message()).unwrap();
        let msg_b = b.message().to_vec();
        let mut bad = *b.confirmation_tag();
        bad[i / 8] ^= 1 << (i % 8);
        assert_eq!(
            code(a.receive(&msg_b, &bad)),
            CpaceErrorCode::ConfirmationFailed,
            "Tb bit {i}"
        );
        // Ta: the responder rejects every flipped bit, and is consumed by the attempt.
        let mut a2 = CpaceInitiator::new(&params(password, b"ad-a")).unwrap();
        let mut b2 = CpaceResponder::new(&params(password, b"ad-b"), a2.message()).unwrap();
        let (m, t) = (b2.message().to_vec(), *b2.confirmation_tag());
        let mut ta = a2.receive(&m, &t).unwrap().confirmation_tag;
        ta[i / 8] ^= 1 << (i % 8);
        assert_eq!(b2.verify(&ta), None, "Ta bit {i}");
        ta[i / 8] ^= 1 << (i % 8);
        assert_eq!(b2.verify(&ta), None, "consumed after a failed attempt");
        let _ = b.verify(&[0; 64]);
    }
}

#[test]
fn every_truncation_and_wrong_tag_length() {
    let (msg_a, msg_b, tb, ta) = run(b"8741");
    for len in 0..msg_a.len() {
        assert_eq!(
            code(CpaceResponder::new(
                &params(b"8741", b"ad-b"),
                &msg_a[..len]
            )),
            CpaceErrorCode::InvalidMessage,
            "MSGa length {len}"
        );
    }
    for len in 0..msg_b.len() {
        let mut a = CpaceInitiator::new(&params(b"8741", b"ad-a")).unwrap();
        assert_eq!(
            code(a.receive(&msg_b[..len], &tb)),
            CpaceErrorCode::InvalidMessage
        );
    }
    for extra in 1..=5usize {
        let longer = [msg_a.as_slice(), &vec![0u8; extra]].concat();
        assert_eq!(
            code(CpaceResponder::new(&params(b"8741", b"ad-b"), &longer)),
            CpaceErrorCode::InvalidMessage
        );
    }
    let long_tag = [ta.as_slice(), &[0u8; 64]].concat();
    for len in (0..=128usize).filter(|&l| l != 64) {
        let mut a = CpaceInitiator::new(&params(b"8741", b"ad-a")).unwrap();
        let mut b = CpaceResponder::new(&params(b"8741", b"ad-b"), a.message()).unwrap();
        let m = b.message().to_vec();
        let padded = [b.confirmation_tag().as_slice(), &[0u8; 64]].concat();
        assert_eq!(
            code(a.receive(&m, &padded[..len])),
            CpaceErrorCode::ConfirmationFailed
        );
        assert_eq!(b.verify(&long_tag[..len]), None);
    }
}

#[test]
fn every_two_byte_length_prefix() {
    // The AD length prefix: all 65536 two-byte values followed by enough data. Accepted
    // exactly for the minimal encodings of 1..=4096 with the right amount of data.
    let a = CpaceInitiator::new(&params(b"8741", b"x")).unwrap();
    let point = a.message()[..33].to_vec();
    let data = vec![0x41u8; 5000];
    let p = params(b"8741", b"ad-b");
    let mut accepted = 0;
    let mut check = |prefix: &[u8], declared: Option<usize>, minimal: bool| {
        let length = declared.unwrap_or(10);
        let msg = [&point[..], prefix, &data[..length.min(5000)]].concat();
        let valid = declared.is_some() && minimal && (1..=4096).contains(&length);
        let r = CpaceResponder::new(&p, &msg);
        assert_eq!(r.is_ok(), valid, "prefix {prefix:02x?}");
        if let Err(e) = r {
            assert_eq!(e.code(), CpaceErrorCode::InvalidMessage);
        }
        accepted += usize::from(valid);
    };
    for first in 0..=255u8 {
        if first & 0x80 == 0 {
            // One-byte prefix.
            check(&[first], Some(usize::from(first)), true);
            continue;
        }
        for second in 0..=255u8 {
            if second & 0x80 != 0 {
                // A third prefix byte would follow: the data that comes instead makes
                // the length either non-minimal, too long or inconsistent.
                check(&[first, second], None, false);
            } else {
                let length = usize::from(first & 0x7f) | usize::from(second) << 7;
                check(&[first, second], Some(length), second != 0);
            }
        }
    }
    // Exactly the lengths 1..=4096 in their minimal encoding.
    assert_eq!(accepted, 4096);
}

#[test]
fn invalid_points_and_reflection_in_both_roles() {
    let v = vectors("cpace-ristretto255-sha512.json");
    let mut bad_points = vec![
        hex(v["invalidPoints"]["Y_i1"].as_str().unwrap()),
        hex(v["invalidPoints"]["Y_i2"].as_str().unwrap()),
        vec![0xff; 32],
    ];
    // Non-canonical field elements (s >= p) and negative s.
    bad_points.push(hex(
        "edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
    ));
    bad_points.push(hex(
        "0100000000000000000000000000000000000000000000000000000000000000",
    ));
    bad_points.push(hex(
        "0000000000000000000000000000000000000000000000000000000000000080",
    ));
    for point in &bad_points {
        let msg = lv_cat(&[point, b"ad"]);
        assert_eq!(
            code(CpaceResponder::new(&params(b"8741", b"ad-b"), &msg)),
            CpaceErrorCode::InvalidPoint
        );
        let mut a = CpaceInitiator::new(&params(b"8741", b"ad-a")).unwrap();
        assert_eq!(
            code(a.receive(&msg, &[0; 64])),
            CpaceErrorCode::InvalidPoint
        );
        assert!(a.consumed());
    }
    // Reflection.
    let mut a = CpaceInitiator::new(&params(b"8741", b"ad-a")).unwrap();
    let own = a.message().to_vec();
    assert_eq!(code(a.receive(&own, &[0; 64])), CpaceErrorCode::Reflection);
    let mut a = CpaceInitiator::new(&params(b"8741", b"ad-a")).unwrap();
    let reflected = lv_cat(&[&a.message()[1..33], b"other-ad"]);
    assert_eq!(
        code(a.receive(&reflected, &[0; 64])),
        CpaceErrorCode::Reflection
    );
    let a = CpaceInitiator::new(&params(b"8741", b"ad-a")).unwrap();
    let mut b = CpaceResponder::new(&params(b"8741", b"ad-b"), a.message()).unwrap();
    let tb = *b.confirmation_tag();
    assert_eq!(b.verify(&tb), None);
}

#[test]
fn single_use_and_discard() {
    let mut a = CpaceInitiator::new(&params(b"8741", b"ad-a")).unwrap();
    let mut b = CpaceResponder::new(&params(b"8741", b"ad-b"), a.message()).unwrap();
    let (m, t) = (b.message().to_vec(), *b.confirmation_tag());
    assert!(!a.consumed() && !b.consumed());
    let out = a.receive(&m, &t).unwrap();
    assert!(a.consumed());
    for _ in 0..3 {
        assert_eq!(code(a.receive(&m, &t)), CpaceErrorCode::StateConsumed);
    }
    assert!(b.verify(&out.confirmation_tag).is_some());
    assert!(b.consumed());
    for _ in 0..3 {
        assert_eq!(b.verify(&out.confirmation_tag), None);
    }
    // The public outputs stay readable.
    assert_eq!(b.message(), &m[..]);
    assert_eq!(b.confirmation_tag(), &t);
    assert!(a.message().len() > 33);

    let mut c = CpaceInitiator::new(&params(b"8741", b"ad-a")).unwrap();
    c.discard();
    assert!(c.consumed());
    assert_eq!(code(c.receive(&m, &t)), CpaceErrorCode::StateConsumed);
    assert_eq!(format!("{c:?}"), "[CpaceInitiator]");
    assert_eq!(format!("{b:?}"), "[CpaceResponder]");
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(64))]

    #[test]
    fn round_trip_in_both_roles(
        password in proptest::collection::vec(any::<u8>(), 1..64),
        sid in proptest::collection::vec(any::<u8>(), 16..96),
        ci in proptest::collection::vec(any::<u8>(), 0..96),
        ad_a in proptest::collection::vec(any::<u8>(), 1..300),
        ad_b in proptest::collection::vec(any::<u8>(), 1..300),
    ) {
        let pa = CpaceParams { password: &password, sid: &sid, ci: &ci, ad: &ad_a };
        let pb = CpaceParams { ad: &ad_b, ..pa };
        let mut a = CpaceInitiator::new(&pa).unwrap();
        prop_assert_eq!(&a.message()[33..], &prepend_len(&ad_a)[..]);
        let mut b = CpaceResponder::new(&pb, a.message()).unwrap();
        prop_assert_eq!(&b.message()[33..], &prepend_len(&ad_b)[..]);
        let (m, t) = (b.message().to_vec(), *b.confirmation_tag());
        let out = a.receive(&m, &t).unwrap();
        prop_assert_eq!(&out.peer_ad, &ad_b);
        prop_assert_ne!(out.confirmation_tag, t);
        prop_assert_eq!(b.verify(&out.confirmation_tag), Some(ad_a.clone()));
    }

    #[test]
    fn any_difference_in_the_shared_inputs_fails_confirmation(
        password in proptest::collection::vec(any::<u8>(), 1..16),
        sid in proptest::collection::vec(any::<u8>(), 16..32),
        ci in proptest::collection::vec(any::<u8>(), 1..32),
        which in 0u8..3,
        position in any::<prop::sample::Index>(),
        bit in 0u8..8,
    ) {
        let (mut password_b, mut sid_b, mut ci_b) = (password.clone(), sid.clone(), ci.clone());
        let target = match which { 0 => &mut password_b, 1 => &mut sid_b, _ => &mut ci_b };
        let i = position.index(target.len());
        target[i] ^= 1 << bit;
        let mut a = CpaceInitiator::new(&CpaceParams { password: &password, sid: &sid, ci: &ci, ad: b"a" }).unwrap();
        let mut b = CpaceResponder::new(&CpaceParams { password: &password_b, sid: &sid_b, ci: &ci_b, ad: b"b" }, a.message()).unwrap();
        let (m, t) = (b.message().to_vec(), *b.confirmation_tag());
        prop_assert_eq!(code(a.receive(&m, &t)), CpaceErrorCode::ConfirmationFailed);
        prop_assert_eq!(b.verify(&t), None);
    }

    #[test]
    fn fixed_scalars_give_fixed_messages_and_tags(
        ya in any::<[u8; 32]>(),
        yb in any::<[u8; 32]>(),
        password in proptest::collection::vec(any::<u8>(), 1..16),
    ) {
        let (mut ya, mut yb) = (ya, yb);
        ya[31] &= 0x0f;
        yb[31] &= 0x0f;
        prop_assume!(ya != [0; 32] && yb != [0; 32] && ya != yb);
        let once = || {
            let mut a = unsafe_cpace_initiator_with_scalar(&params(&password, b"a"), &ya).unwrap();
            let mut b = unsafe_cpace_responder_with_scalar(&params(&password, b"b"), a.message(), &yb).unwrap();
            let (m, t) = (b.message().to_vec(), *b.confirmation_tag());
            let out = a.receive(&m, &t).unwrap();
            assert!(b.verify(&out.confirmation_tag).is_some());
            (a.message().to_vec(), m, t, out.confirmation_tag)
        };
        prop_assert_eq!(once(), once());
    }

    #[test]
    fn random_bytes_as_messages_never_panic(
        message in proptest::collection::vec(any::<u8>(), 0..200),
        tag in proptest::collection::vec(any::<u8>(), 0..70),
    ) {
        let p = params(b"8741", b"ad");
        if let Err(e) = CpaceResponder::new(&p, &message) {
            prop_assert!(matches!(e.code(), CpaceErrorCode::InvalidMessage | CpaceErrorCode::InvalidPoint));
        }
        let mut a = CpaceInitiator::new(&p).unwrap();
        let c = code(a.receive(&message, &tag));
        prop_assert!(matches!(c, CpaceErrorCode::InvalidMessage | CpaceErrorCode::InvalidPoint | CpaceErrorCode::ConfirmationFailed));
        let own = CpaceInitiator::new(&p).unwrap();
        let mut b = CpaceResponder::new(&p, own.message()).unwrap();
        prop_assert_eq!(b.verify(&tag), None);
    }

    #[test]
    fn well_formed_messages_with_random_points(
        point in any::<[u8; 32]>(),
        ad in proptest::collection::vec(any::<u8>(), 1..64),
    ) {
        // A random 32-byte string is a valid ristretto255 encoding about one time in 16;
        // either way the outcome is an abort or a failed confirmation, never a panic.
        let message = lv_cat(&[&point, &ad]);
        let p = params(b"8741", b"ad");
        match CpaceResponder::new(&p, &message) {
            Err(e) => prop_assert_eq!(e.code(), CpaceErrorCode::InvalidPoint),
            Ok(mut b) => prop_assert_eq!(b.verify(&[0; 64]), None),
        }
        let mut a = CpaceInitiator::new(&p).unwrap();
        let c = code(a.receive(&message, &[0; 64]));
        prop_assert!(matches!(c, CpaceErrorCode::InvalidPoint | CpaceErrorCode::ConfirmationFailed));
    }
}
