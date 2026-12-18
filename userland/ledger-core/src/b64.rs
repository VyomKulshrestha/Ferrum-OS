//! base64url without padding (RFC 4648 section 5), the encoding of the
//! signer's `signature` members. Used by the host-side chain checks and by
//! tests; the kernel receives signatures as raw bytes.

use alloc::vec::Vec;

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
