//! Hex, shared with every gate through `gate-core`. `decode_hex` keeps this
//! crate's [`Error`] type.

use alloc::vec::Vec;

pub use gate_core::hex::{encode_hex_lower, encode_hex_upper};

use crate::Error;

/// Decode hex text (either case). Odd length or any non-hex character is an
/// error.
pub fn decode_hex(text: &str) -> Result<Vec<u8>, Error> {
    gate_core::hex::decode_hex(text).map_err(|_| Error::Hex)
}
