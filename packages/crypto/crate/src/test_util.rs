//! Test helpers: hex and the normative vectors in `spec/test-vectors`.

use serde_json::Value;

pub(crate) fn hex(s: &str) -> Vec<u8> {
    assert!(s.len() % 2 == 0, "odd hex length");
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&s[i..i + 2], 16).expect("hex digit"))
        .collect()
}

pub(crate) fn hex32(s: &str) -> [u8; 32] {
    hex(s).try_into().expect("32 bytes of hex")
}

/// Loads `spec/test-vectors/<name>`.
pub(crate) fn vectors(name: &str) -> Value {
    let path = format!(
        "{}/../../../spec/test-vectors/{name}",
        env!("CARGO_MANIFEST_DIR")
    );
    let text = std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("read {path}: {e}"));
    serde_json::from_str(&text).unwrap_or_else(|e| panic!("parse {path}: {e}"))
}

/// Local known answers for the confirmation tags of the CPace B.3 run, NOT from the draft
/// (the draft has no vector for key confirmation). Same values as
/// packages/crypto-conformance/src/reference/pake/cpace.test.ts.
pub(crate) const KAT_TA: &str = "30478d28d83ae3b214295e91f4a3eb62999a8ed94575075db4a7d3bc3e4d26f16c51adba12dc7771372637a46b5134e0937cddd7d820bfdd83be335e339eb57a";
/// See [`KAT_TA`].
pub(crate) const KAT_TB: &str = "e927a7da291676f8878caae9cb70407d2f14117e6f9ff9adcfda797c4bcf2bd2fefd2ca3f2ddcce81b7386996c895b2f359010cc92069d5ff4ad49a977de79a6";
