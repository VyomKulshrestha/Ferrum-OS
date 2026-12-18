//! The signed head of a record chain (order gate design 1.2). The message
//! is `<tag>\nboot_key_id=<hex>\nseq=<n>\ncount=<n+1>\nrecord_sha256=<hex>\n`;
//! with the tag `FERRUM-LEDGER-HEAD-V1` it is the ledger gate's message byte
//! for byte.

use alloc::string::String;

use ed25519_dalek::{Signer, SigningKey};

use crate::hex::encode_hex_lower;
use crate::json::push_u64;

/// The head message the boot key signs.
pub fn message(tag: &str, boot_key_id_hex: &str, seq: u64, record_sha256_hex: &str) -> String {
    let mut s = String::from(tag);
    s.push_str("\nboot_key_id=");
    s.push_str(boot_key_id_hex);
    s.push_str("\nseq=");
    push_u64(seq, &mut s);
    s.push_str("\ncount=");
    push_u64(seq.saturating_add(1), &mut s);
    s.push_str("\nrecord_sha256=");
    s.push_str(record_sha256_hex);
    s.push('\n');
    s
}

/// `<prefix>seq=<n> count=<n+1> record_sha256=<hex> sig=<128 hex>` for the
/// record `seq` with hash `record_sha256_hex`, the message of [`message`]
/// signed with `secret` through `ed25519-dalek` directly.
pub fn line(
    prefix: &str,
    tag: &str,
    secret: &[u8; 32],
    boot_key_id_hex: &str,
    seq: u64,
    record_sha256_hex: &str,
) -> String {
    let msg = message(tag, boot_key_id_hex, seq, record_sha256_hex);
    let key = SigningKey::from_bytes(secret);
    let sig = key.sign(msg.as_bytes()).to_bytes();
    let mut s = String::from(prefix);
    s.push_str("seq=");
    push_u64(seq, &mut s);
    s.push_str(" count=");
    push_u64(seq.saturating_add(1), &mut s);
    s.push_str(" record_sha256=");
    s.push_str(record_sha256_hex);
    s.push_str(" sig=");
    s.push_str(&encode_hex_lower(&sig));
    s
}
