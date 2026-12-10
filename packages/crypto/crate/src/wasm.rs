//! WebAssembly bindings (wasm-bindgen). Only compiled for `wasm32`.
//!
//! The exported functions are a thin, mechanical layer over the library API; the
//! TypeScript wrapper in `packages/crypto/src` turns them into the public API of
//! `@collabmcp/crypto`. Conventions:
//!
//! - Private keys and CPace sessions are exported as opaque classes whose state lives in
//!   WebAssembly memory. No export returns secret key material; the only way out is
//!   `wrapDeviceKeys` (encrypted).
//! - Failures are thrown as a JavaScript string `"<code>\n<message>"`; the wrapper turns
//!   it into a `CryptoError` or `CpaceError`. Messages never contain key material.
//! - Every heap block is zeroized when it is freed (see [`zeroizing_alloc`]), so the
//!   copies of arguments and results that the bindings make do not linger in linear
//!   memory.
//! - Every export that handles a secret (and `randomBytes`, whose output callers use as
//!   keys) runs its work through [`guarded`], which overwrites the part of the
//!   WebAssembly stack the call used before returning. Moving a value in Rust copies it,
//!   and `zeroize` only wipes the final location, so without this the stack would keep
//!   copies of keys, scalars and derived secrets after the call (and after the handle
//!   is freed). Handles are boxed inside the guarded call, so a secret-bearing value
//!   is never returned by value across the guard.
//! - The production build exports nothing that takes raw secret keys or caller-chosen
//!   randomness. The fixed-randomness helpers exist only with the `unsafe-testing` feature.

use wasm_bindgen::prelude::*;

use crate::errors::CryptoError;
use crate::keys::DeviceKeys;
use crate::pake::{CpaceError, CpaceInitiator, CpaceParams, CpaceResponder};

/// A global allocator that overwrites every block with zeros before it is freed.
///
/// wasm-bindgen copies byte arguments into linear memory and frees them after the call,
/// and returns byte results by copying them out and freeing the original. Without this
/// allocator those freed blocks (which can hold a wrapping key, a password or a decrypted
/// message) would keep their content until the memory is reused.
#[allow(unsafe_code)]
mod zeroizing_alloc {
    use core::sync::atomic::{compiler_fence, Ordering};
    use std::alloc::{GlobalAlloc, Layout, System};

    pub(super) struct ZeroizingAlloc;

    // SAFETY: allocation and deallocation are delegated unchanged to the system allocator.
    // `dealloc` only adds writes to the block being freed: the caller guarantees that
    // `ptr` is a live block of `layout.size()` bytes that nothing else uses any more.
    // `realloc` is the trait's default (allocate, copy, `dealloc` the old block), so a
    // block that moves is zeroized as well.
    unsafe impl GlobalAlloc for ZeroizingAlloc {
        unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
            // SAFETY: same contract as the caller's.
            unsafe { System.alloc(layout) }
        }

        unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
            // SAFETY: same contract as the caller's.
            unsafe { System.alloc_zeroed(layout) }
        }

        unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
            // Volatile writes and a fence, so the stores are not removed as dead stores
            // before the free (the technique of the `zeroize` crate).
            for i in 0..layout.size() {
                // SAFETY: `ptr..ptr + layout.size()` is one live allocation (see above).
                unsafe { ptr.add(i).write_volatile(0) };
            }
            compiler_fence(Ordering::SeqCst);
            // SAFETY: same contract as the caller's.
            unsafe { System.dealloc(ptr, layout) }
        }
    }

    #[global_allocator]
    static ALLOCATOR: ZeroizingAlloc = ZeroizingAlloc;
}

/// How much of the stack below an export's frame is overwritten after the call. The
/// deepest call chain (key generation, CPace) uses a few kilobytes; a test scans the
/// linear memory for known secrets after every kind of operation.
const STACK_BLEACH_BYTES: usize = 128 * 1024;

/// Overwrites `STACK_BLEACH_BYTES` of stack below the caller's frame with zeros.
#[inline(never)]
#[allow(unsafe_code)]
fn bleach_stack() {
    use core::mem::MaybeUninit;
    use core::sync::atomic::{compiler_fence, Ordering};

    const WORDS: usize = STACK_BLEACH_BYTES / 8;
    let mut area = MaybeUninit::<[u64; WORDS]>::uninit();
    let start = area.as_mut_ptr().cast::<u64>();
    for i in 0..WORDS {
        // SAFETY: `start..start + WORDS` is exactly the local array `area`, which is
        // valid for writes and suitably aligned; it is never read. Volatile writes and
        // the fence keep the stores from being removed as dead.
        unsafe { start.add(i).write_volatile(0) };
    }
    compiler_fence(Ordering::SeqCst);
}

/// Runs `work` in its own stack frame (never inlined into the export).
#[inline(never)]
fn run_in_own_frame<T>(work: impl FnOnce() -> T) -> T {
    work()
}

/// Runs the body of an export and then bleaches the stack it used. `T` must not carry
/// secrets by value: results are public bytes, booleans, strings or boxed handles.
pub(crate) fn guarded<T>(work: impl FnOnce() -> T) -> T {
    let result = run_in_own_frame(work);
    bleach_stack();
    result
}

pub(crate) fn error_value(code: &str, message: &str) -> JsValue {
    JsValue::from_str(&format!("{code}\n{message}"))
}

fn crypto_error(e: CryptoError) -> JsValue {
    error_value(e.code().as_str(), e.message())
}

fn cpace_error(e: CpaceError) -> JsValue {
    error_value(e.code().as_str(), e.message())
}

/// Opaque handle to a device's private keys. Freed (and zeroized) by `free()` or by the
/// garbage collector through the finalization registry of the generated glue. The keys
/// are boxed, so the handle itself is only a pointer.
#[wasm_bindgen]
pub struct DeviceKeysHandle(pub(crate) Box<DeviceKeys>);

#[wasm_bindgen]
impl DeviceKeysHandle {
    /// Ed25519 public key (32 bytes).
    #[wasm_bindgen(js_name = signingPublicKey)]
    pub fn signing_public_key(&self) -> Vec<u8> {
        self.0.public_keys().signing.to_vec()
    }

    /// X25519 public key (32 bytes).
    #[wasm_bindgen(js_name = encryptionPublicKey)]
    pub fn encryption_public_key(&self) -> Vec<u8> {
        self.0.public_keys().encryption.to_vec()
    }

    /// Device ID of this identity.
    #[wasm_bindgen(js_name = deviceId)]
    pub fn device_id(&self) -> String {
        self.0.device_id()
    }
}

/// See [`crate::generate_device_keys`].
#[wasm_bindgen(js_name = generateDeviceKeys)]
pub fn generate_device_keys() -> DeviceKeysHandle {
    guarded(|| DeviceKeysHandle(Box::new(crate::generate_device_keys())))
}

/// See [`crate::device_id_from_signing_key`].
#[wasm_bindgen(js_name = deviceIdFromSigningKey)]
pub fn device_id_from_signing_key(signing_public_key: &[u8]) -> Result<String, JsValue> {
    crate::device_id_from_signing_key(signing_public_key).map_err(crypto_error)
}

/// See [`crate::sign`].
#[wasm_bindgen]
pub fn sign(keys: &DeviceKeysHandle, message: &[u8]) -> Vec<u8> {
    guarded(|| crate::sign(&keys.0, message).to_vec())
}

/// See [`crate::verify`]. Public values only.
#[wasm_bindgen]
pub fn verify(signing_public_key: &[u8], message: &[u8], signature: &[u8]) -> bool {
    crate::verify(signing_public_key, message, signature)
}

fn join_sealed(sealed: &crate::SealedMessage) -> Vec<u8> {
    let mut out = Vec::with_capacity(sealed.enc.len() + sealed.ciphertext.len());
    out.extend_from_slice(&sealed.enc);
    out.extend_from_slice(&sealed.ciphertext);
    out
}

/// See [`crate::seal`]. Returns `enc (32 bytes) || ciphertext`.
#[wasm_bindgen]
pub fn seal(
    sender_keys: &DeviceKeysHandle,
    recipient_encryption_public_key: &[u8],
    plaintext: &[u8],
    aad: &[u8],
) -> Result<Vec<u8>, JsValue> {
    guarded(|| {
        crate::seal(
            &sender_keys.0,
            recipient_encryption_public_key,
            plaintext,
            aad,
        )
        .map(|sealed| join_sealed(&sealed))
    })
    .map_err(crypto_error)
}

/// See [`crate::open`].
#[wasm_bindgen]
pub fn open(
    recipient_keys: &DeviceKeysHandle,
    sender_encryption_public_key: &[u8],
    enc: &[u8],
    ciphertext: &[u8],
    aad: &[u8],
) -> Result<Vec<u8>, JsValue> {
    guarded(|| {
        crate::open(
            &recipient_keys.0,
            sender_encryption_public_key,
            enc,
            ciphertext,
            aad,
        )
    })
    .map_err(crypto_error)
}

/// See [`crate::wrap_device_keys`].
#[wasm_bindgen(js_name = wrapDeviceKeys)]
pub fn wrap_device_keys(keys: &DeviceKeysHandle, wrapping_key: &[u8]) -> Result<Vec<u8>, JsValue> {
    guarded(|| crate::wrap_device_keys(&keys.0, wrapping_key)).map_err(crypto_error)
}

/// See [`crate::unwrap_device_keys`].
#[wasm_bindgen(js_name = unwrapDeviceKeys)]
pub fn unwrap_device_keys(
    wrapped: &[u8],
    wrapping_key: &[u8],
) -> Result<DeviceKeysHandle, JsValue> {
    guarded(|| {
        crate::unwrap_device_keys(wrapped, wrapping_key)
            .map(|keys| DeviceKeysHandle(Box::new(keys)))
    })
    .map_err(crypto_error)
}

/// See [`crate::random_bytes`].
#[wasm_bindgen(js_name = randomBytes)]
pub fn random_bytes(n: u32) -> Result<Vec<u8>, JsValue> {
    guarded(|| crate::random_bytes(n as usize)).map_err(crypto_error)
}

/// See [`crate::constant_time_equal`].
#[wasm_bindgen(js_name = constantTimeEqual)]
pub fn constant_time_equal(a: &[u8], b: &[u8]) -> bool {
    guarded(|| crate::constant_time_equal(a, b))
}

/// See [`crate::pake::connect_secret_to_password`].
#[wasm_bindgen(js_name = connectSecretToPassword)]
pub fn connect_secret_to_password(digits: &str) -> Result<Vec<u8>, JsValue> {
    guarded(|| crate::pake::connect_secret_to_password(digits).map(|password| password.to_vec()))
        .map_err(cpace_error)
}

/// Initiator side of one CPace run. See [`CpaceInitiator`].
#[wasm_bindgen]
pub struct CpaceInitiatorHandle(Box<CpaceInitiator>);

#[wasm_bindgen]
impl CpaceInitiatorHandle {
    /// MSGa.
    pub fn message(&self) -> Vec<u8> {
        self.0.message().to_vec()
    }

    /// True once `receive` has been called.
    pub fn consumed(&self) -> bool {
        self.0.consumed()
    }

    /// See [`CpaceInitiator::receive`]. Returns `Ta (64 bytes) || peer AD`.
    pub fn receive(
        &mut self,
        responder_message: &[u8],
        responder_tag: &[u8],
    ) -> Result<Vec<u8>, JsValue> {
        let session = &mut self.0;
        guarded(|| {
            session
                .receive(responder_message, responder_tag)
                .map(|output| {
                    let mut out =
                        Vec::with_capacity(output.confirmation_tag.len() + output.peer_ad.len());
                    out.extend_from_slice(&output.confirmation_tag);
                    out.extend_from_slice(&output.peer_ad);
                    out
                })
        })
        .map_err(cpace_error)
    }

    /// Consumes the session without processing a message (used by the wrapper when the
    /// peer input is not even a byte array, so the object still allows only one attempt).
    pub fn discard(&mut self) {
        let session = &mut self.0;
        guarded(|| session.discard());
    }
}

/// Responder side of one CPace run. See [`CpaceResponder`].
#[wasm_bindgen]
pub struct CpaceResponderHandle(Box<CpaceResponder>);

#[wasm_bindgen]
impl CpaceResponderHandle {
    /// MSGb.
    pub fn message(&self) -> Vec<u8> {
        self.0.message().to_vec()
    }

    /// Tb.
    #[wasm_bindgen(js_name = confirmationTag)]
    pub fn confirmation_tag(&self) -> Vec<u8> {
        self.0.confirmation_tag().to_vec()
    }

    /// True once `verify` has been called.
    pub fn consumed(&self) -> bool {
        self.0.consumed()
    }

    /// See [`CpaceResponder::verify`]. Returns the peer AD, or `undefined` on failure.
    pub fn verify(&mut self, initiator_tag: &[u8]) -> Option<Vec<u8>> {
        let session = &mut self.0;
        guarded(|| session.verify(initiator_tag))
    }
}

/// See [`CpaceInitiator::new`].
#[wasm_bindgen(js_name = cpaceInitiator)]
pub fn cpace_initiator(
    password: &[u8],
    sid: &[u8],
    ci: &[u8],
    ad: &[u8],
) -> Result<CpaceInitiatorHandle, JsValue> {
    guarded(|| {
        CpaceInitiator::new(&CpaceParams {
            password,
            sid,
            ci,
            ad,
        })
        .map(|session| CpaceInitiatorHandle(Box::new(session)))
    })
    .map_err(cpace_error)
}

/// See [`CpaceResponder::new`].
#[wasm_bindgen(js_name = cpaceResponder)]
pub fn cpace_responder(
    password: &[u8],
    sid: &[u8],
    ci: &[u8],
    ad: &[u8],
    initiator_message: &[u8],
) -> Result<CpaceResponderHandle, JsValue> {
    guarded(|| {
        CpaceResponder::new(
            &CpaceParams {
                password,
                sid,
                ci,
                ad,
            },
            initiator_message,
        )
        .map(|session| CpaceResponderHandle(Box::new(session)))
    })
    .map_err(cpace_error)
}

/// TEST ONLY exports (cargo feature `unsafe-testing`). See [`crate::testing`].
///
/// Device keys cross between the production module and the test module only in wrapped
/// form, so these functions take and return wrapped blobs rather than handles of the
/// other module.
#[cfg(feature = "unsafe-testing")]
mod unsafe_testing {
    use super::*;
    use crate::testing;

    /// Wraps fixed secrets under `wrapping_key` with a fixed nonce.
    #[wasm_bindgen(js_name = unsafeWrapSecrets)]
    pub fn unsafe_wrap_secrets(
        signing_seed: &[u8],
        encryption_secret: &[u8],
        wrapping_key: &[u8],
        nonce: &[u8],
    ) -> Result<Vec<u8>, JsValue> {
        guarded(|| {
            let keys = testing::unsafe_device_keys_from_secrets(signing_seed, encryption_secret)?;
            testing::unsafe_wrap_device_keys_with_nonce(&keys, wrapping_key, nonce)
        })
        .map_err(crypto_error)
    }

    /// Unwraps `wrapped` with `transfer_key` and wraps it again under `wrapping_key` with a
    /// fixed nonce.
    #[wasm_bindgen(js_name = unsafeRewrapWithNonce)]
    pub fn unsafe_rewrap_with_nonce(
        wrapped: &[u8],
        transfer_key: &[u8],
        wrapping_key: &[u8],
        nonce: &[u8],
    ) -> Result<Vec<u8>, JsValue> {
        guarded(|| {
            let keys = crate::unwrap_device_keys(wrapped, transfer_key)?;
            testing::unsafe_wrap_device_keys_with_nonce(&keys, wrapping_key, nonce)
        })
        .map_err(crypto_error)
    }

    /// HPKE Auth seal with an explicit `info` and the ephemeral key `DeriveKeyPair(ikmE)`.
    /// The sender keys arrive wrapped under `transfer_key`. Returns `enc || ciphertext`.
    #[wasm_bindgen(js_name = unsafeSealWithIkmE)]
    pub fn unsafe_seal_with_ikm_e(
        wrapped_sender_keys: &[u8],
        transfer_key: &[u8],
        recipient_encryption_public_key: &[u8],
        plaintext: &[u8],
        aad: &[u8],
        info: &[u8],
        ikm_e: &[u8],
    ) -> Result<Vec<u8>, JsValue> {
        guarded(|| {
            let sender = crate::unwrap_device_keys(wrapped_sender_keys, transfer_key)?;
            testing::unsafe_seal_with_ikm_e(
                &sender,
                recipient_encryption_public_key,
                plaintext,
                aad,
                info,
                ikm_e,
            )
            .map(|sealed| join_sealed(&sealed))
        })
        .map_err(crypto_error)
    }

    /// HPKE Auth open with an explicit `info`. The recipient keys arrive wrapped under
    /// `transfer_key`.
    #[wasm_bindgen(js_name = unsafeOpenWithInfo)]
    pub fn unsafe_open_with_info(
        wrapped_recipient_keys: &[u8],
        transfer_key: &[u8],
        sender_encryption_public_key: &[u8],
        enc: &[u8],
        ciphertext: &[u8],
        aad: &[u8],
        info: &[u8],
    ) -> Result<Vec<u8>, JsValue> {
        guarded(|| {
            let recipient = crate::unwrap_device_keys(wrapped_recipient_keys, transfer_key)?;
            testing::unsafe_open_with_info(
                &recipient,
                sender_encryption_public_key,
                enc,
                ciphertext,
                aad,
                info,
            )
        })
        .map_err(crypto_error)
    }

    /// CPace initiator with a fixed scalar.
    #[wasm_bindgen(js_name = unsafeCpaceInitiatorWithScalar)]
    pub fn unsafe_cpace_initiator_with_scalar(
        password: &[u8],
        sid: &[u8],
        ci: &[u8],
        ad: &[u8],
        scalar: &[u8],
    ) -> Result<CpaceInitiatorHandle, JsValue> {
        guarded(|| {
            testing::unsafe_cpace_initiator_with_scalar(
                &CpaceParams {
                    password,
                    sid,
                    ci,
                    ad,
                },
                scalar,
            )
            .map(|session| CpaceInitiatorHandle(Box::new(session)))
        })
        .map_err(cpace_error)
    }

    /// CPace responder with a fixed scalar.
    #[wasm_bindgen(js_name = unsafeCpaceResponderWithScalar)]
    pub fn unsafe_cpace_responder_with_scalar(
        password: &[u8],
        sid: &[u8],
        ci: &[u8],
        ad: &[u8],
        initiator_message: &[u8],
        scalar: &[u8],
    ) -> Result<CpaceResponderHandle, JsValue> {
        guarded(|| {
            testing::unsafe_cpace_responder_with_scalar(
                &CpaceParams {
                    password,
                    sid,
                    ci,
                    ad,
                },
                initiator_message,
                scalar,
            )
            .map(|session| CpaceResponderHandle(Box::new(session)))
        })
        .map_err(cpace_error)
    }
}
