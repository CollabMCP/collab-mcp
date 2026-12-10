//! MLS binding (`spec/groups.md`, "Identity and credentials"): a statement signed by the
//! device signing key that ties a device to its MLS signature key.
//!
//! ```text
//! binding = [label, deviceId, signingPublicKey, encryptionPublicKey,
//!            mlsSignaturePublicKey, createdMs]          deterministic CBOR array
//! signed  = binding || Ed25519 signature (64)            by the device signing key
//! ```
//!
//! The device id is the hash of the signing key (`spec/crypto.md` 2), so a binding is
//! self-certifying: it verifies without trusting the relay's directory. Encoding and
//! decoding are strict (definite lengths, minimal heads, exact types, no trailing bytes).

use crate::errors::CryptoError;
use crate::keys::{device_id_from_signing_key, DeviceKeys, KEY_LENGTH};
use crate::sign::{sign, verify, SIGNATURE_LENGTH};

/// Domain label of the binding (registered in `spec/envelopes.md` 7.1).
pub const MLS_BINDING_LABEL: &str = "collab-mcp/v1/mls-binding";
/// Largest `createdMs` (2^48 - 1, like envelope timestamps).
const MAX_CREATED_MS: u64 = (1 << 48) - 1;
/// Upper bound of an encoded binding (the label, a 22-char id, three keys, a time).
const MAX_BINDING_LENGTH: usize = 256;

/// The verified content of a binding.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Binding {
    /// The device id (22 base64url characters).
    pub device_id: String,
    /// The device's Ed25519 signing public key.
    pub signing_public_key: [u8; KEY_LENGTH],
    /// The device's X25519 encryption public key.
    pub encryption_public_key: [u8; KEY_LENGTH],
    /// The device's MLS signature public key (Ed25519).
    pub mls_signature_public_key: [u8; KEY_LENGTH],
    /// When the binding was made (Unix ms).
    pub created_ms: u64,
}

fn head(out: &mut Vec<u8>, major: u8, n: u64) {
    let m = major << 5;
    if n < 24 {
        out.push(m | n as u8);
    } else if n < 0x100 {
        out.extend_from_slice(&[m | 24, n as u8]);
    } else if n < 0x1_0000 {
        out.push(m | 25);
        out.extend_from_slice(&(n as u16).to_be_bytes());
    } else if n < 0x1_0000_0000 {
        out.push(m | 26);
        out.extend_from_slice(&(n as u32).to_be_bytes());
    } else {
        out.push(m | 27);
        out.extend_from_slice(&n.to_be_bytes());
    }
}

fn encode(b: &Binding) -> Vec<u8> {
    let mut out = Vec::with_capacity(160);
    head(&mut out, 4, 6);
    for text in [MLS_BINDING_LABEL, b.device_id.as_str()] {
        head(&mut out, 3, text.len() as u64);
        out.extend_from_slice(text.as_bytes());
    }
    for key in [
        &b.signing_public_key,
        &b.encryption_public_key,
        &b.mls_signature_public_key,
    ] {
        head(&mut out, 2, KEY_LENGTH as u64);
        out.extend_from_slice(key);
    }
    head(&mut out, 0, b.created_ms);
    out
}

struct Reader<'a> {
    bytes: &'a [u8],
    at: usize,
}

impl<'a> Reader<'a> {
    fn take(&mut self, n: usize) -> Option<&'a [u8]> {
        let end = self.at.checked_add(n)?;
        let out = self.bytes.get(self.at..end)?;
        self.at = end;
        Some(out)
    }

    /// A head of `major` with a minimal argument.
    fn head(&mut self, major: u8) -> Option<u64> {
        let first = *self.take(1)?.first()?;
        if first >> 5 != major {
            return None;
        }
        let info = first & 0x1f;
        let (n, min) = match info {
            0..=23 => (u64::from(info), 0),
            24 => (u64::from(self.take(1)?[0]), 24),
            25 => (
                u64::from(u16::from_be_bytes(self.take(2)?.try_into().ok()?)),
                0x100,
            ),
            26 => (
                u64::from(u32::from_be_bytes(self.take(4)?.try_into().ok()?)),
                0x1_0000,
            ),
            27 => (
                u64::from_be_bytes(self.take(8)?.try_into().ok()?),
                0x1_0000_0000,
            ),
            _ => return None,
        };
        if n < min {
            return None;
        }
        Some(n)
    }

    fn text(&mut self) -> Option<&'a str> {
        let n = usize::try_from(self.head(3)?).ok()?;
        core::str::from_utf8(self.take(n)?).ok()
    }

    fn key(&mut self) -> Option<[u8; KEY_LENGTH]> {
        if self.head(2)? != KEY_LENGTH as u64 {
            return None;
        }
        self.take(KEY_LENGTH)?.try_into().ok()
    }
}

fn decode(bytes: &[u8]) -> Option<Binding> {
    let mut r = Reader { bytes, at: 0 };
    if r.head(4)? != 6 || r.text()? != MLS_BINDING_LABEL {
        return None;
    }
    let device_id = r.text()?.to_owned();
    let signing_public_key = r.key()?;
    let encryption_public_key = r.key()?;
    let mls_signature_public_key = r.key()?;
    let created_ms = r.head(0)?;
    if r.at != bytes.len() || created_ms > MAX_CREATED_MS {
        return None;
    }
    Some(Binding {
        device_id,
        signing_public_key,
        encryption_public_key,
        mls_signature_public_key,
        created_ms,
    })
}

/// Makes a signed binding of `device` to `mls_signature_public_key`.
pub fn make_binding(
    device: &DeviceKeys,
    mls_signature_public_key: &[u8; KEY_LENGTH],
    created_ms: u64,
) -> Result<Vec<u8>, CryptoError> {
    if created_ms > MAX_CREATED_MS {
        return Err(CryptoError::invalid_input("createdMs out of range"));
    }
    let public = device.public_keys();
    let binding = Binding {
        device_id: device_id_from_signing_key(&public.signing)?,
        signing_public_key: public.signing,
        encryption_public_key: public.encryption,
        mls_signature_public_key: *mls_signature_public_key,
        created_ms,
    };
    let mut out = encode(&binding);
    let signature = sign(device, &out);
    out.extend_from_slice(&signature);
    Ok(out)
}

/// Verifies a signed binding: strict encoding, the device id is the hash of the signing
/// key, and the signature (strict Ed25519) is by that key. `None` on any failure.
pub fn verify_binding(signed: &[u8]) -> Option<Binding> {
    if signed.len() <= SIGNATURE_LENGTH || signed.len() > MAX_BINDING_LENGTH + SIGNATURE_LENGTH {
        return None;
    }
    let (body, signature) = signed.split_at(signed.len() - SIGNATURE_LENGTH);
    let binding = decode(body)?;
    if device_id_from_signing_key(&binding.signing_public_key).ok()? != binding.device_id {
        return None;
    }
    if !verify(&binding.signing_public_key, body, signature) {
        return None;
    }
    Some(binding)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::keys::generate_device_keys;

    #[test]
    fn round_trip_and_tamper() {
        let device = generate_device_keys();
        let mls_key = [7u8; KEY_LENGTH];
        let signed = make_binding(&device, &mls_key, 1_700_000_000_000).unwrap();
        let b = verify_binding(&signed).expect("valid binding");
        assert_eq!(b.signing_public_key, device.public_keys().signing);
        assert_eq!(b.mls_signature_public_key, mls_key);
        assert_eq!(b.created_ms, 1_700_000_000_000);
        // Any changed byte fails.
        for i in 0..signed.len() {
            let mut t = signed.clone();
            t[i] ^= 1;
            assert!(verify_binding(&t).is_none(), "byte {i}");
        }
        assert!(verify_binding(&signed[..signed.len() - 1]).is_none());
        let mut longer = signed.clone();
        longer.push(0);
        assert!(verify_binding(&longer).is_none());
    }

    #[test]
    fn another_device_cannot_claim_the_id() {
        let alice = generate_device_keys();
        let eve = generate_device_keys();
        let signed = make_binding(&eve, &[1u8; 32], 5).unwrap();
        let mut body = signed[..signed.len() - SIGNATURE_LENGTH].to_vec();
        let alice_id = device_id_from_signing_key(&alice.public_keys().signing).unwrap();
        let eve_id = device_id_from_signing_key(&eve.public_keys().signing).unwrap();
        // Swap in Alice's id: the id no longer matches the signing key.
        let at = body
            .windows(eve_id.len())
            .position(|w| w == eve_id.as_bytes())
            .unwrap();
        body[at..at + eve_id.len()].copy_from_slice(alice_id.as_bytes());
        let mut forged = body.clone();
        forged.extend_from_slice(&sign(&eve, &body));
        assert!(verify_binding(&forged).is_none());
    }

    #[test]
    fn non_minimal_heads_are_refused() {
        let device = generate_device_keys();
        let signed = make_binding(&device, &[1u8; 32], 5).unwrap();
        let body = &signed[..signed.len() - SIGNATURE_LENGTH];
        // createdMs 5 encoded with a 1-byte argument instead of inline.
        let mut t = body[..body.len() - 1].to_vec();
        t.extend_from_slice(&[0x18, 5]);
        assert!(decode(&t).is_none());
    }
}
