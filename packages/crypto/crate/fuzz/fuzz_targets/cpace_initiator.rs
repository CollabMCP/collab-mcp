//! The CPace initiator on arbitrary responder messages and confirmation tags.
//!
//! The target treats an accepted arbitrary input as a failure, which is right for
//! inputs found by mutation. Do not seed the corpus with a valid transcript for the fixed
//! keys of this file: a correct implementation accepts it.
#![no_main]

use collab_mcp_crypto::pake::{CpaceErrorCode, CpaceParams};
use collab_mcp_crypto::testing::unsafe_cpace_initiator_with_scalar;
use libfuzzer_sys::fuzz_target;

const SCALAR: [u8; 32] = [
    2, 7, 1, 8, 2, 8, 1, 8, 2, 8, 4, 5, 9, 0, 4, 5, 2, 3, 5, 3, 6, 0, 2, 8, 7, 4, 7, 1, 3, 5, 2, 6,
];

fuzz_target!(|data: &[u8]| {
    let params = CpaceParams {
        password: b"8741",
        sid: b"fuzz-session-id-0123456789",
        ci: b"fuzz-ci",
        ad: b"initiator",
    };
    let mut initiator = unsafe_cpace_initiator_with_scalar(&params, &SCALAR).unwrap();
    let own = initiator.message().to_vec();
    // The first byte chooses how many of the following bytes are the tag.
    let (tag, message) = match data.split_first() {
        Some((&n, rest)) => rest.split_at(usize::from(n % 70).min(rest.len())),
        None => (&[][..], &[][..]),
    };
    match initiator.receive(message, tag) {
        // A valid Tb needs the password-derived key; a fuzzer cannot produce one.
        Ok(_) => panic!("an arbitrary tag was accepted"),
        Err(e) => assert!(matches!(
            e.code(),
            CpaceErrorCode::InvalidMessage
                | CpaceErrorCode::InvalidPoint
                | CpaceErrorCode::Reflection
                | CpaceErrorCode::ConfirmationFailed
        )),
    }
    assert!(initiator.consumed());
    assert_eq!(
        initiator.receive(message, tag).unwrap_err().code(),
        CpaceErrorCode::StateConsumed
    );
    assert_eq!(initiator.message(), &own[..]);
});
