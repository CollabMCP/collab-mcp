//! Error type of the crypto module (`spec/crypto.md` section 6).

use core::fmt;

/// Machine-readable reason for a crypto failure.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CryptoErrorCode {
    /// A caller-supplied argument has the wrong length (programming error or malformed
    /// local data).
    InvalidInput,
    /// HPKE decryption or authentication failed (wrong sender, wrong recipient, tampered
    /// ciphertext or enc, wrong aad, malformed input).
    OpenFailed,
    /// HPKE encryption failed (for example a low-order recipient key).
    SealFailed,
    /// Wrapped device keys could not be decrypted (wrong wrapping key, tampering,
    /// truncation).
    UnwrapFailed,
    /// Wrapped device keys use an unknown format version.
    UnsupportedVersion,
}

impl CryptoErrorCode {
    /// The wire name of the code, identical to the TypeScript `CryptoErrorCode`.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::InvalidInput => "invalid_input",
            Self::OpenFailed => "open_failed",
            Self::SealFailed => "seal_failed",
            Self::UnwrapFailed => "unwrap_failed",
            Self::UnsupportedVersion => "unsupported_version",
        }
    }
}

/// The only error type returned by this crate for crypto failures. Messages are static
/// strings and never contain key material; errors of the underlying libraries are not
/// attached, so a failure reveals nothing beyond its code.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CryptoError {
    code: CryptoErrorCode,
    message: &'static str,
}

impl CryptoError {
    pub(crate) const fn new(code: CryptoErrorCode, message: &'static str) -> Self {
        Self { code, message }
    }

    pub(crate) const fn invalid_input(message: &'static str) -> Self {
        Self::new(CryptoErrorCode::InvalidInput, message)
    }

    /// The machine-readable code.
    pub const fn code(&self) -> CryptoErrorCode {
        self.code
    }

    /// A human-readable message without any secret material.
    pub const fn message(&self) -> &'static str {
        self.message
    }
}

impl fmt::Display for CryptoError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code.as_str(), self.message)
    }
}

impl std::error::Error for CryptoError {}
