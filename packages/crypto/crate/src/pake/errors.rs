//! Error type of the CPace module (`spec/pake.md`).

use core::fmt;

/// Machine-readable reason for a CPace failure.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CpaceErrorCode {
    /// A caller-supplied parameter (password, sid, CI, AD, secret code) is malformed.
    InvalidParams,
    /// A received protocol message is not a well-formed `lv_cat(Y, AD)` encoding.
    InvalidMessage,
    /// A received point is not a valid ristretto255 encoding or is the identity element.
    InvalidPoint,
    /// A received message carries the receiver's own point, or MSGa == MSGb (reflection).
    Reflection,
    /// The peer's key confirmation tag is wrong: wrong code, tampering, or an attack.
    ConfirmationFailed,
    /// The session object was already used (one run, one guess, per object).
    StateConsumed,
    /// An internal invariant does not hold (should never happen).
    Internal,
}

impl CpaceErrorCode {
    /// The wire name of the code, identical to the TypeScript `CpaceErrorCode`.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::InvalidParams => "INVALID_PARAMS",
            Self::InvalidMessage => "INVALID_MESSAGE",
            Self::InvalidPoint => "INVALID_POINT",
            Self::Reflection => "REFLECTION",
            Self::ConfirmationFailed => "CONFIRMATION_FAILED",
            Self::StateConsumed => "STATE_CONSUMED",
            Self::Internal => "INTERNAL",
        }
    }
}

/// Error returned by the CPace module. Messages are static strings and never contain
/// secret material. Callers must treat any `CpaceError` during a run as a failed exchange
/// (fail closed).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CpaceError {
    code: CpaceErrorCode,
    message: &'static str,
}

impl CpaceError {
    pub(crate) const fn new(code: CpaceErrorCode, message: &'static str) -> Self {
        Self { code, message }
    }

    pub(crate) const fn invalid_params(message: &'static str) -> Self {
        Self::new(CpaceErrorCode::InvalidParams, message)
    }

    pub(crate) const fn invalid_message(message: &'static str) -> Self {
        Self::new(CpaceErrorCode::InvalidMessage, message)
    }

    pub(crate) const fn invalid_point(message: &'static str) -> Self {
        Self::new(CpaceErrorCode::InvalidPoint, message)
    }

    /// The machine-readable code.
    pub const fn code(&self) -> CpaceErrorCode {
        self.code
    }

    /// A human-readable message without any secret material.
    pub const fn message(&self) -> &'static str {
        self.message
    }
}

impl fmt::Display for CpaceError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code.as_str(), self.message)
    }
}

impl std::error::Error for CpaceError {}
