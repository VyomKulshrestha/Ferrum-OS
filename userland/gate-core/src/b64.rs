//! base64url without padding (RFC 4648 section 5), the encoding of the
//! XRPL signer's `signature` members (decode only), and standard base64
//! with padding (RFC 4648 section 4) plus its percent-encoded form (order
//! gate design 3.4, encode only).

use alloc::string::String;
use alloc::vec::Vec;

const STD: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/// Standard base64 (RFC 4648 section 4): alphabet `A-Z a-z 0-9 + /`, `=`
/// padding to a multiple of 4 characters.
pub fn encode_std(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len().div_ceil(3).saturating_mul(4));
    let sym = |v: u32| char::from(*STD.get((v & 63) as usize).unwrap_or(&b'A'));
    let (chunks, rest) = bytes.as_chunks::<3>();
    for [a, b, c] in chunks {
        let n = (u32::from(*a) << 16) | (u32::from(*b) << 8) | u32::from(*c);
        out.push(sym(n >> 18));
        out.push(sym(n >> 12));
        out.push(sym(n >> 6));
        out.push(sym(n));
    }
    match rest {
        [a] => {
            let n = u32::from(*a) << 16;
            out.push(sym(n >> 18));
            out.push(sym(n >> 12));
            out.push_str("==");
        }
        [a, b] => {
            let n = (u32::from(*a) << 16) | (u32::from(*b) << 8);
            out.push(sym(n >> 18));
            out.push(sym(n >> 12));
            out.push(sym(n >> 6));
            out.push('=');
        }
        _ => {}
    }
    out
}

/// Percent-encoding of standard base64 text (design 3.4): `+` as `%2B`,
/// `/` as `%2F`, `=` as `%3D`, every other character unchanged.
pub fn pct_b64(b64: &str) -> String {
    let mut out = String::with_capacity(b64.len().saturating_add(16));
    for c in b64.chars() {
        match c {
            '+' => out.push_str("%2B"),
            '/' => out.push_str("%2F"),
            '=' => out.push_str("%3D"),
            _ => out.push(c),
        }
    }
    out
}

fn value(c: u8) -> Option<u32> {
    match c {
        b'A'..=b'Z' => Some(u32::from(c - b'A')),
        b'a'..=b'z' => Some(u32::from(c - b'a') + 26),
        b'0'..=b'9' => Some(u32::from(c - b'0') + 52),
        b'-' => Some(62),
        b'_' => Some(63),
        _ => None,
    }
}

/// Decode base64url text without padding. Refuses `=`, characters outside
/// the alphabet, a length of 1 mod 4, and non-zero unused trailing bits.
pub fn decode_b64url(text: &str) -> Option<Vec<u8>> {
    let b = text.as_bytes();
    if b.len() % 4 == 1 {
        return None;
    }
    let mut out = Vec::with_capacity(b.len() / 4 * 3 + 2);
    let mut acc: u32 = 0;
    let mut bits: u32 = 0;
    for &c in b {
        acc = (acc << 6) | value(c)?;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
            acc &= (1 << bits) - 1;
        }
    }
    if acc != 0 {
        return None;
    }
    Some(out)
}

/// Decode to exactly 64 bytes (an Ed25519 signature).
pub fn decode_signature_b64url(text: &str) -> Option<[u8; 64]> {
    let v = decode_b64url(text)?;
    let mut sig = [0u8; 64];
    if v.len() != 64 {
        return None;
    }
    sig.copy_from_slice(&v);
    Some(sig)
}
