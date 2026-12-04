//! Classic XRPL addresses and account ids.
//!
//! Sources: xrpl.org "Addresses" (derivation: SHA-256 then RIPEMD-160 of the
//! 33-byte public key; type prefix 0x00; checksum = first 4 bytes of
//! SHA-256(SHA-256(prefix || account id)); base58 with the XRPL alphabet;
//! 25 to 35 characters), xrpl.org "Base58 Encodings" (alphabet, 0x00 prefix,
//! 20-byte content), and xrpl-py 5.2.1 `xrpl/core/addresscodec/codec.py`.

use alloc::string::String;
use alloc::vec::Vec;

use ripemd::Ripemd160;
use sha2::{Digest, Sha256};

use crate::Error;

/// XRPL's base58 dictionary (differs from Bitcoin's).
pub const XRPL_ALPHABET: &[u8; 58] = b"rpshnaf39wBUDNEGHJKLM4PQRST7VWXYZ2bcdeCg65jkm8oFqi1tuvAxyz";
/// Account ids are 160 bits.
pub const ACCOUNT_ID_LEN: usize = 20;
/// Shortest classic address text accepted (xrpl.org "Addresses").
pub const ADDRESS_MIN_LEN: usize = 25;
/// Longest classic address text accepted (xrpl.org "Addresses").
pub const ADDRESS_MAX_LEN: usize = 35;

const VERSION_ACCOUNT_ID: u8 = 0x00;
const PAYLOAD_LEN: usize = 1 + ACCOUNT_ID_LEN + 4;
const ED25519_KEY_PREFIX: u8 = 0xED;

/// A 20-byte XRPL account id.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct AccountId(pub [u8; ACCOUNT_ID_LEN]);

fn checksum(versioned: &[u8]) -> [u8; 4] {
    let first = Sha256::digest(versioned);
    let second = Sha256::digest(first);
    let mut out = [0u8; 4];
    for (o, s) in out.iter_mut().zip(second.iter()) {
        *o = *s;
    }
    out
}

fn digit_of(c: u8) -> Option<u8> {
    XRPL_ALPHABET
        .iter()
        .position(|&a| a == c)
        .and_then(|p| u8::try_from(p).ok())
}

fn base58_encode(payload: &[u8; PAYLOAD_LEN]) -> String {
    let zeros = payload.iter().take_while(|&&b| b == 0).count();
    // 25 bytes need at most 35 base58 digits; 40 leaves room.
    let mut digits = [0u8; 40];
    let mut len = 0usize;
    for &byte in payload.iter().skip(zeros) {
        // carry < 58 * 256 + 256 throughout, far from u32 limits.
        let mut carry = u32::from(byte);
        for d in digits.iter_mut().take(len) {
            carry += u32::from(*d) << 8;
            *d = (carry % 58) as u8;
            carry /= 58;
        }
        while carry > 0 {
            if let Some(d) = digits.get_mut(len) {
                *d = (carry % 58) as u8;
            }
            len = len.saturating_add(1);
            carry /= 58;
        }
    }
    let mut out = String::with_capacity(zeros.saturating_add(len));
    for _ in 0..zeros {
        out.push('r');
    }
    for &d in digits.iter().take(len).rev() {
        if let Some(&c) = XRPL_ALPHABET.get(usize::from(d)) {
            out.push(char::from(c));
        }
    }
    out
}

fn base58_decode_payload(text: &str) -> Result<[u8; PAYLOAD_LEN], Error> {
    let raw = text.as_bytes();
    if raw.len() < ADDRESS_MIN_LEN || raw.len() > ADDRESS_MAX_LEN {
        return Err(Error::AddressLength);
    }
    let mut digits: Vec<u8> = Vec::with_capacity(raw.len());
    for &c in raw {
        digits.push(digit_of(c).ok_or(Error::AddressCharacter)?);
    }
    let zeros = digits.iter().take_while(|&&d| d == 0).count();
    let mut buf = [0u8; PAYLOAD_LEN];
    for &d in digits.iter().skip(zeros) {
        // carry < 256 * 58 + 58 throughout.
        let mut carry = u32::from(d);
        for b in buf.iter_mut().rev() {
            carry += u32::from(*b) * 58;
            *b = (carry & 0xff) as u8;
            carry >>= 8;
        }
        if carry != 0 {
            return Err(Error::AddressPayloadLength);
        }
    }
    let significant = PAYLOAD_LEN - buf.iter().take_while(|&&b| b == 0).count();
    if zeros.checked_add(significant) != Some(PAYLOAD_LEN) {
        return Err(Error::AddressPayloadLength);
    }
    Ok(buf)
}

impl AccountId {
    /// Decode a classic address (`r...`) with full validation: length,
    /// alphabet, payload length, version byte, checksum, and canonical form.
    pub fn from_address(text: &str) -> Result<Self, Error> {
        let payload = base58_decode_payload(text)?;
        let (versioned, check) = payload.split_at(1 + ACCOUNT_ID_LEN);
        let (version, id) = versioned.split_at(1);
        if version != [VERSION_ACCOUNT_ID] {
            return Err(Error::AddressVersion);
        }
        if checksum(versioned) != check {
            return Err(Error::AddressChecksum);
        }
        let mut out = [0u8; ACCOUNT_ID_LEN];
        if id.len() != ACCOUNT_ID_LEN {
            return Err(Error::AddressPayloadLength);
        }
        out.copy_from_slice(id);
        let account = AccountId(out);
        if account.to_address() != text {
            return Err(Error::AddressNotCanonical);
        }
        Ok(account)
    }

    /// Encode as a classic address.
    pub fn to_address(&self) -> String {
        let mut payload = [0u8; PAYLOAD_LEN];
        let mut versioned = [0u8; 1 + ACCOUNT_ID_LEN];
        for (v, b) in versioned.iter_mut().skip(1).zip(self.0.iter()) {
            *v = *b;
        }
        let check = checksum(&versioned);
        for (p, b) in payload
            .iter_mut()
            .zip(versioned.iter().chain(check.iter()))
        {
            *p = *b;
        }
        base58_encode(&payload)
    }

    /// The raw 20 bytes.
    pub fn as_bytes(&self) -> &[u8; ACCOUNT_ID_LEN] {
        &self.0
    }
}

/// Account id of a 33-byte XRPL public key: RIPEMD-160(SHA-256(key)).
/// Only Ed25519 keys (first byte 0xED) are accepted.
pub fn account_id_from_public_key(key: &[u8; 33]) -> Result<AccountId, Error> {
    if key.first() != Some(&ED25519_KEY_PREFIX) {
        return Err(Error::PublicKeyNotEd25519);
    }
    Ok(hash_public_key(key))
}

fn hash_public_key(key: &[u8; 33]) -> AccountId {
    let inner = Sha256::digest(key);
    let outer = Ripemd160::digest(inner);
    let mut out = [0u8; ACCOUNT_ID_LEN];
    for (o, b) in out.iter_mut().zip(outer.iter()) {
        *o = *b;
    }
    AccountId(out)
}

/// The 33-byte XRPL form of a 32-byte Ed25519 public key: 0xED || key.
pub(crate) fn ed25519_xrpl_key(key: &[u8; 32]) -> [u8; 33] {
    let mut full = [0u8; 33];
    for (f, b) in full
        .iter_mut()
        .zip(core::iter::once(&ED25519_KEY_PREFIX).chain(key.iter()))
    {
        *f = *b;
    }
    full
}

/// Account id of a raw 32-byte Ed25519 public key (0xED is prepended).
pub fn account_id_from_ed25519_public_key(key: &[u8; 32]) -> AccountId {
    hash_public_key(&ed25519_xrpl_key(key))
}
