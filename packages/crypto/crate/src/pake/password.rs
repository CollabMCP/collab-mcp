//! Connect code secret to CPace password (`spec/pake.md`, Inputs).

use super::errors::CpaceError;

/// Number of secret digits in a connect code (for example `8741` in `bob#25-8741`).
pub const CONNECT_SECRET_DIGITS: usize = 4;

/// Converts the secret part of a connect code into the CPace password (PRS). Accepts
/// exactly 4 ASCII digits and returns their ASCII bytes (which is also their RFC 8265
/// OpaqueString encoding). Any other input is rejected.
pub fn connect_secret_to_password(digits: &str) -> Result<[u8; CONNECT_SECRET_DIGITS], CpaceError> {
    let invalid = CpaceError::invalid_params("connect secret must be exactly 4 ASCII digits");
    let bytes: [u8; CONNECT_SECRET_DIGITS] = digits.as_bytes().try_into().map_err(|_| invalid)?;
    if !bytes.iter().all(u8::is_ascii_digit) {
        return Err(invalid);
    }
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pake::errors::CpaceErrorCode;

    #[test]
    fn accepts_exactly_four_ascii_digits() {
        assert_eq!(connect_secret_to_password("8741").unwrap(), *b"8741");
        assert_eq!(connect_secret_to_password("0000").unwrap(), *b"0000");
        assert_eq!(connect_secret_to_password("9999").unwrap(), *b"9999");
    }

    #[test]
    fn rejects_anything_else() {
        let cases = [
            "",
            "874",
            "87412",
            "87a1",
            " 8741",
            "8741 ",
            "8741\n",
            "-874",
            "+874",
            "8.41",
            "\u{0668}\u{0667}\u{0664}\u{0661}", // Arabic-Indic digits
            "\u{ff18}741",                      // fullwidth digit
            "12\u{e9}",                         // 4 UTF-8 bytes, not 4 digits
        ];
        for digits in cases {
            let e = connect_secret_to_password(digits).unwrap_err();
            assert_eq!(e.code(), CpaceErrorCode::InvalidParams, "{digits:?}");
        }
    }
}
