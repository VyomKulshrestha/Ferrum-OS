//! Hex encoding (lowercase and uppercase) and decoding (either case).

use alloc::string::String;
use alloc::vec::Vec;

/// Hex text has odd length or a non-hex character.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct HexError;

const LOWER: &[u8; 16] = b"0123456789abcdef";
const UPPER: &[u8; 16] = b"0123456789ABCDEF";

fn encode_with(bytes: &[u8], table: &[u8; 16]) -> String {
    let mut out = String::with_capacity(bytes.len().saturating_mul(2));
    for &b in bytes {
        // `b >> 4` and `b & 15` are both < 16, so `get` never misses.
        if let (Some(&hi), Some(&lo)) = (
            table.get(usize::from(b >> 4)),
            table.get(usize::from(b & 0x0f)),
        ) {
            out.push(char::from(hi));
            out.push(char::from(lo));
        }
    }
    out
}

/// Lowercase hex, two characters per byte.
pub fn encode_hex_lower(bytes: &[u8]) -> String {
    encode_with(bytes, LOWER)
}

/// Uppercase hex, two characters per byte (XRPL's `tx_blob` style).
pub fn encode_hex_upper(bytes: &[u8]) -> String {
    encode_with(bytes, UPPER)
}

fn nibble(c: u8) -> Result<u8, HexError> {
    match c {
        b'0'..=b'9' => Ok(c - b'0'),
        b'a'..=b'f' => Ok(c - b'a' + 10),
        b'A'..=b'F' => Ok(c - b'A' + 10),
        _ => Err(HexError),
    }
}

/// Decode hex text (either case). Odd length or any non-hex character is an
/// error.
pub fn decode_hex(text: &str) -> Result<Vec<u8>, HexError> {
    let raw = text.as_bytes();
    let (pairs, rest) = raw.as_chunks::<2>();
    if !rest.is_empty() {
        return Err(HexError);
    }
    let mut out = Vec::with_capacity(pairs.len());
    for [hi, lo] in pairs {
        out.push((nibble(*hi)? << 4) | nibble(*lo)?);
    }
    Ok(out)
}
