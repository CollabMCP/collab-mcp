//! Helpers: CSPRNG, constant-time comparison, base64url (`spec/crypto.md` section 7).

use subtle::ConstantTimeEq;

use crate::errors::CryptoError;

/// Upper bound for a single [`random_bytes`] call (1 MiB); larger requests are a bug.
pub const MAX_RANDOM_BYTES: usize = 1024 * 1024;

/// Fills `buf` from the platform CSPRNG.
///
/// Panics if the CSPRNG is unavailable: there is no safe way to continue, and a panic is
/// the closed failure (in WebAssembly it is a trap that surfaces as an exception).
pub(crate) fn fill_random(buf: &mut [u8]) {
    getrandom::fill(buf).expect("platform CSPRNG unavailable");
}

/// Returns `n` cryptographically secure random bytes, `0 <= n <= 1048576`.
pub fn random_bytes(n: usize) -> Result<Vec<u8>, CryptoError> {
    if n > MAX_RANDOM_BYTES {
        return Err(CryptoError::invalid_input(
            "randomBytes: n must be an integer in [0, 1048576]",
        ));
    }
    let mut out = vec![0u8; n];
    fill_random(&mut out);
    Ok(out)
}

/// Compares two byte strings in constant time. Lengths are not secret: byte strings of
/// different length return `false` immediately.
pub fn constant_time_equal(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.ct_eq(b).into()
}

const B64URL: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/// RFC 4648 section 5 base64url without padding. Only used on public values (device IDs).
pub(crate) fn base64url_nopad(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    let mut push = |index: u32| out.push(B64URL[(index & 63) as usize] as char);
    let mut chunks = bytes.chunks_exact(3);
    for c in &mut chunks {
        let n = (u32::from(c[0]) << 16) | (u32::from(c[1]) << 8) | u32::from(c[2]);
        push(n >> 18);
        push(n >> 12);
        push(n >> 6);
        push(n);
    }
    match *chunks.remainder() {
        [a] => {
            let n = u32::from(a) << 16;
            push(n >> 18);
            push(n >> 12);
        }
        [a, b] => {
            let n = (u32::from(a) << 16) | (u32::from(b) << 8);
            push(n >> 18);
            push(n >> 12);
            push(n >> 6);
        }
        _ => {}
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::errors::CryptoErrorCode;

    #[test]
    fn random_bytes_lengths() {
        assert_eq!(random_bytes(0).unwrap().len(), 0);
        assert_eq!(random_bytes(32).unwrap().len(), 32);
        assert_eq!(
            random_bytes(MAX_RANDOM_BYTES).unwrap().len(),
            MAX_RANDOM_BYTES
        );
        assert_ne!(random_bytes(32).unwrap(), random_bytes(32).unwrap());
        assert_eq!(
            random_bytes(MAX_RANDOM_BYTES + 1).unwrap_err().code(),
            CryptoErrorCode::InvalidInput
        );
    }

    #[test]
    fn constant_time_equal_semantics() {
        assert!(constant_time_equal(b"", b""));
        assert!(constant_time_equal(b"abc", b"abc"));
        assert!(!constant_time_equal(b"abc", b"abd"));
        assert!(!constant_time_equal(b"abc", b"ab"));
        assert!(!constant_time_equal(b"", b"a"));
    }

    #[test]
    fn base64url_rfc4648_vectors() {
        let cases = [
            ("", ""),
            ("f", "Zg"),
            ("fo", "Zm8"),
            ("foo", "Zm9v"),
            ("foob", "Zm9vYg"),
            ("fooba", "Zm9vYmE"),
            ("foobar", "Zm9vYmFy"),
        ];
        for (input, expected) in cases {
            assert_eq!(base64url_nopad(input.as_bytes()), expected);
        }
        assert_eq!(base64url_nopad(&[0xfb, 0xff, 0xfe]), "-__-");
    }
}
