//! The connect secret parser on arbitrary strings.
#![no_main]

use collab_mcp_crypto::pake::connect_secret_to_password;
use libfuzzer_sys::fuzz_target;

fuzz_target!(|data: &[u8]| {
    let text = String::from_utf8_lossy(data);
    let valid = text.len() == 4 && text.bytes().all(|b| b.is_ascii_digit());
    match connect_secret_to_password(&text) {
        Ok(password) => {
            assert!(valid);
            assert_eq!(&password[..], text.as_bytes());
        }
        Err(_) => assert!(!valid),
    }
});
