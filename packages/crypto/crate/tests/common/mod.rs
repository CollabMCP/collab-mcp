//! Helpers shared by the integration tests.
#![allow(dead_code)]

use collab_mcp_crypto::testing::unsafe_device_keys_from_secrets;
use collab_mcp_crypto::DeviceKeys;
use serde_json::Value;

pub fn hex(s: &str) -> Vec<u8> {
    assert!(s.len() % 2 == 0, "odd hex length");
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&s[i..i + 2], 16).expect("hex digit"))
        .collect()
}

pub fn hex32(s: &str) -> [u8; 32] {
    hex(s).try_into().expect("32 bytes of hex")
}

/// Loads `spec/test-vectors/<name>`.
pub fn vectors(name: &str) -> Value {
    let path = format!(
        "{}/../../../spec/test-vectors/{name}",
        env!("CARGO_MANIFEST_DIR")
    );
    let text = std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("read {path}: {e}"));
    serde_json::from_str(&text).unwrap_or_else(|e| panic!("parse {path}: {e}"))
}

/// Device keys from fixed secrets.
pub fn keys(seed: [u8; 32], secret: [u8; 32]) -> DeviceKeys {
    unsafe_device_keys_from_secrets(&seed, &secret).expect("32-byte secrets")
}

/// Device keys from one byte each (distinct identities for distinct bytes).
pub fn keys_from(seed: u8, secret: u8) -> DeviceKeys {
    keys([seed; 32], [secret; 32])
}

/// The group order L of edwards25519 / ristretto255, little-endian.
pub const GROUP_ORDER_LE: [u8; 32] = [
    0xed, 0xd3, 0xf5, 0x5c, 0x1a, 0x63, 0x12, 0x58, 0xd6, 0x9c, 0xf7, 0xa2, 0xde, 0xf9, 0xde, 0x14,
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10,
];

/// Adds two 32-byte little-endian integers; returns the sum and the carry out.
pub fn add_le(a: &[u8; 32], b: &[u8; 32]) -> ([u8; 32], bool) {
    let mut out = [0u8; 32];
    let mut carry = 0u16;
    for i in 0..32 {
        let sum = u16::from(a[i]) + u16::from(b[i]) + carry;
        out[i] = sum as u8;
        carry = sum >> 8;
    }
    (out, carry != 0)
}

/// The 8 small-order points of edwards25519 (canonical encodings).
pub const SMALL_ORDER_POINTS: [&str; 8] = [
    "0100000000000000000000000000000000000000000000000000000000000000",
    "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
    "0000000000000000000000000000000000000000000000000000000000000080",
    "0000000000000000000000000000000000000000000000000000000000000000",
    "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a",
    "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03fa",
    "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05",
    "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc85",
];

/// Non-canonical encodings of edwards25519 points: `y >= p` (y = p .. p + 18 where the
/// reduced y is on the curve is not required: all must be rejected), and `x = 0` with the
/// sign bit set.
pub fn non_canonical_points() -> Vec<[u8; 32]> {
    let mut out = Vec::new();
    // y = p + k for k in 0..19 (2^255 - 19 + k), with both sign bits.
    for k in 0u8..19 {
        let mut y = [0xffu8; 32];
        y[0] = 0xed + k;
        y[31] = 0x7f;
        out.push(y);
        y[31] = 0xff;
        out.push(y);
    }
    // x = 0 (y = 1 and y = p - 1) with the sign bit set.
    out.push(hex32(
        "0100000000000000000000000000000000000000000000000000000000000080",
    ));
    out.push(hex32(
        "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
    ));
    out
}

/// Little-endian u-coordinates of low-order points on Curve25519 and their non-canonical
/// encodings (same list as the TypeScript tests).
pub const LOW_ORDER_U: [&str; 9] = [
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

/// `prepend_len(data)` of the CPace draft, written independently of the crate.
pub fn prepend_len(data: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    let mut n = data.len();
    loop {
        let low = (n & 0x7f) as u8;
        n >>= 7;
        if n == 0 {
            out.push(low);
            break;
        }
        out.push(low | 0x80);
    }
    out.extend_from_slice(data);
    out
}

pub fn lv_cat(parts: &[&[u8]]) -> Vec<u8> {
    parts.iter().flat_map(|p| prepend_len(p)).collect()
}
