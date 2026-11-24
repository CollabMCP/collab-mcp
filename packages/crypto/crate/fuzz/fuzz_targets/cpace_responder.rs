//! The CPace message parser and the responder on arbitrary initiator messages.
#![no_main]

use collab_mcp_crypto::pake::{CpaceErrorCode, CpaceParams};
use collab_mcp_crypto::testing::unsafe_cpace_responder_with_scalar;
use libfuzzer_sys::fuzz_target;

const SCALAR: [u8; 32] = [
    3, 1, 4, 1, 5, 9, 2, 6, 5, 3, 5, 8, 9, 7, 9, 3, 2, 3, 8, 4, 6, 2, 6, 4, 3, 3, 8, 3, 2, 7, 9, 5,
];

/// An independent, deliberately simple check of the wire format: one-byte length 32,
/// the point, a minimal LEB128 length in 1..=4096, exactly that many bytes.
fn well_formed(message: &[u8]) -> bool {
    if message.len() < 35 || message[0] != 32 {
        return false;
    }
    let rest = &message[33..];
    let (length, prefix) = if rest[0] & 0x80 == 0 {
        (usize::from(rest[0]), 1)
    } else if rest[1] & 0x80 == 0 && rest[1] != 0 {
        (usize::from(rest[0] & 0x7f) | usize::from(rest[1]) << 7, 2)
    } else {
        return false;
    };
    (1..=4096).contains(&length) && rest.len() == prefix + length
}

fuzz_target!(|data: &[u8]| {
    let params = CpaceParams {
        password: b"8741",
        sid: b"fuzz-session-id-0123456789",
        ci: b"fuzz-ci",
        ad: b"responder",
    };
    match unsafe_cpace_responder_with_scalar(&params, data, &SCALAR) {
        Ok(mut responder) => {
            assert!(well_formed(data), "a malformed message was accepted");
            assert!(well_formed(responder.message()));
            // Nobody knows the expected tag for an arbitrary point.
            assert!(responder.verify(&[0u8; 64]).is_none());
            assert!(responder.consumed());
        }
        Err(e) => match e.code() {
            CpaceErrorCode::InvalidMessage => assert!(!well_formed(data)),
            CpaceErrorCode::InvalidPoint | CpaceErrorCode::Reflection => {
                assert!(well_formed(data))
            }
            other => panic!("unexpected error {other:?}"),
        },
    }
});
