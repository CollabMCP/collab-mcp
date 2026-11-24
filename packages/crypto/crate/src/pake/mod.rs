//! PAKE for connect codes: CPace (draft-irtf-cfrg-cpace-21, CPACE-RISTR255-SHA512) with
//! explicit key confirmation, as specified in `spec/pake.md`.

mod confirm;
pub(crate) mod cpace;
mod encoding;
mod errors;
mod password;
mod session;

pub use confirm::CONFIRMATION_TAG_LENGTH;
pub use cpace::{CpaceLimits, CpaceParams, CPACE_DRAFT, CPACE_LIMITS, CPACE_SUITE};
pub use errors::{CpaceError, CpaceErrorCode};
pub use password::{connect_secret_to_password, CONNECT_SECRET_DIGITS};
pub use session::{CpaceInitiator, CpaceInitiatorOutput, CpaceResponder};
