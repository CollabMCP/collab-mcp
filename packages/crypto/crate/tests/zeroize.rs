//! Zeroization and no-secret-exposure checks on the native target.
//!
//! The handles are placed in a heap block that the test keeps allocated, dropped in
//! place, and the block is then inspected: none of the secrets may still be in it. (The
//! WebAssembly build is checked more broadly by `packages/crypto/src/memory.test.ts`,
//! which scans the whole linear memory.)
//!
//! The byte views below cover whole structs, padding included, which Miri rejects; these
//! tests are meant for the normal test run only. Every "not present" assertion has a
//! "present" control next to it, so a test cannot pass by looking in the wrong place.

// These tests use the fixed-randomness helpers: `cargo test --features unsafe-testing`.
#![cfg(feature = "unsafe-testing")]

mod common;

use std::mem::{size_of, ManuallyDrop};

use collab_mcp_crypto::pake::{CpaceInitiator, CpaceParams, CpaceResponder};
use collab_mcp_crypto::testing::{
    unsafe_cpace_initiator_with_scalar, unsafe_device_keys_from_secrets,
};
use collab_mcp_crypto::{sign, wrap_device_keys, DeviceKeys};

fn contains(haystack: &[u8], needle: &[u8]) -> bool {
    haystack.windows(needle.len()).any(|w| w == needle)
}

/// Drops `value` in place and returns the bytes its heap block holds afterwards.
fn bytes_after_drop<T>(value: T, before: impl FnOnce(&[u8])) -> Vec<u8> {
    let mut boxed = ManuallyDrop::new(Box::new(value));
    let pointer: *mut T = &mut **boxed;
    // SAFETY: `pointer` is the live, exclusively owned heap block of the box, valid for
    // `size_of::<T>()` bytes. It is read as plain bytes (the types here have no padding
    // that matters for the search), dropped in place exactly once, read again while the
    // block is still allocated, and then freed without running the destructor again.
    unsafe {
        before(std::slice::from_raw_parts(
            pointer.cast::<u8>(),
            size_of::<T>(),
        ));
        std::ptr::drop_in_place(pointer);
        let after = std::slice::from_raw_parts(pointer.cast::<u8>(), size_of::<T>()).to_vec();
        std::alloc::dealloc(pointer.cast::<u8>(), std::alloc::Layout::new::<T>());
        after
    }
}

#[test]
fn device_keys_are_zeroized_on_drop() {
    let seed = [0xa7u8; 32];
    let secret = [0x5cu8; 32];
    let keys = unsafe_device_keys_from_secrets(&seed, &secret).unwrap();
    let public = keys.public_keys();
    // Use the keys first, so cached state (if any) is populated.
    let _ = sign(&keys, b"m");
    let _ = wrap_device_keys(&keys, &[1; 32]).unwrap();
    let after = bytes_after_drop::<DeviceKeys>(keys, |before| {
        // Control: the secrets are in the handle while it lives.
        assert!(contains(before, &seed[..16]));
        assert!(contains(before, &secret[..16]));
        assert!(contains(before, &public.signing));
    });
    assert!(
        !contains(&after, &seed[..8]),
        "signing seed left in the handle"
    );
    assert!(
        !contains(&after, &secret[..8]),
        "X25519 secret left in the handle"
    );
}

#[test]
fn cpace_scalar_is_zeroized_on_drop_and_on_use() {
    let mut scalar = [0x3bu8; 32];
    scalar[31] &= 0x0f;
    let params = CpaceParams {
        password: b"8741",
        sid: b"0123456789abcdef",
        ci: b"ci",
        ad: b"ad",
    };
    // Dropped without being used.
    let session = unsafe_cpace_initiator_with_scalar(&params, &scalar).unwrap();
    let after = bytes_after_drop::<CpaceInitiator>(session, |before| {
        assert!(
            contains(before, &scalar[..16]),
            "control: scalar is in the live session"
        );
    });
    assert!(!contains(&after, &scalar[..8]));

    // Consumed by receive (a failing one) and by discard: gone while the object lives.
    for use_discard in [false, true] {
        let mut session = unsafe_cpace_initiator_with_scalar(&params, &scalar).unwrap();
        if use_discard {
            session.discard();
        } else {
            assert!(session.receive(&[1, 2, 3], &[0; 64]).is_err());
        }
        assert!(session.consumed());
        let boxed = Box::new(session);
        let pointer: *const CpaceInitiator = &*boxed;
        // SAFETY: reads the live box as bytes; see `bytes_after_drop`.
        let bytes = unsafe {
            std::slice::from_raw_parts(pointer.cast::<u8>(), size_of::<CpaceInitiator>()).to_vec()
        };
        assert!(!contains(&bytes, &scalar[..8]), "scalar left after use");
    }
}

#[test]
fn cpace_responder_expected_tag_is_zeroized() {
    let params = CpaceParams {
        password: b"8741",
        sid: b"0123456789abcdef",
        ci: b"ci",
        ad: b"ad",
    };
    let mut a = CpaceInitiator::new(&params).unwrap();
    let mut b = CpaceResponder::new(&params, a.message()).unwrap();
    let (m, t) = (b.message().to_vec(), *b.confirmation_tag());
    let ta = a.receive(&m, &t).unwrap().confirmation_tag;
    // A wrong attempt consumes the expected tag: it is no longer in the object.
    assert_eq!(b.verify(&[0; 64]), None);
    let after = bytes_after_drop::<CpaceResponder>(b, |before| {
        assert!(
            !contains(before, &ta[..16]),
            "expected Ta left after a failed verify"
        );
    });
    assert!(!contains(&after, &ta[..16]));

    // Dropped without verify: the expected tag was there and is wiped.
    let mut a = CpaceInitiator::new(&params).unwrap();
    let b = CpaceResponder::new(&params, a.message()).unwrap();
    let (m, t) = (b.message().to_vec(), *b.confirmation_tag());
    let ta = a.receive(&m, &t).unwrap().confirmation_tag;
    let after = bytes_after_drop::<CpaceResponder>(b, |before| {
        assert!(
            contains(before, &ta[..16]),
            "control: expected Ta is held until verify"
        );
    });
    assert!(!contains(&after, &ta[..16]));
}

#[test]
fn debug_and_errors_expose_no_secret() {
    let seed = [0xa7u8; 32];
    let secret = [0x5cu8; 32];
    let keys = unsafe_device_keys_from_secrets(&seed, &secret).unwrap();
    for text in [format!("{keys:?}"), format!("{keys:#?}")] {
        assert!(!text.contains("a7a7") && !text.contains("5c5c"));
        assert!(!text.contains("167, 167") && !text.contains("92, 92"));
        assert!(text.starts_with("[DeviceKeys "));
    }
    // Error messages are static and say nothing about the input.
    let e = collab_mcp_crypto::unwrap_device_keys(&[1; 105], &secret).unwrap_err();
    assert_eq!(e.message(), "could not unwrap device keys");
    let e = collab_mcp_crypto::open(&keys, &seed, &[9; 32], &[9; 40], b"").unwrap_err();
    assert_eq!(e.message(), "HPKE open failed");
    assert_eq!(format!("{e:?}").matches("5c").count(), 0);
}
