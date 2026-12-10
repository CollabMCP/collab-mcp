//! MLS (RFC 9420) for group chats (`spec/groups.md`), on OpenMLS with this crate's own
//! crypto provider. This is the one exception to "primitives come only from the dalek
//! and RustCrypto crates": OpenMLS (audited) provides the protocol logic, while every
//! primitive it uses comes from `provider` (the crates above, strict Ed25519).

pub mod binding;
pub mod group;
mod hpke_base;
pub mod provider;
pub mod rules;
pub mod state;
#[cfg(test)]
mod tests;
#[cfg(target_arch = "wasm32")]
mod wasm;
