//! A plain XRP-to-XRP Payment: fields, canonical binary form, signing.
//!
//! Sources:
//! - xrpl.org "Binary Format": field id layout (1 to 3 bytes from type code
//!   and field code), canonical order (type code, then field code), XRP
//!   amount = 64-bit big-endian drops OR 0x4000000000000000, variable-length
//!   prefix ranges (0..=192, 193..=12480, 12481..=918744), AccountID fields
//!   VL-prefixed with 0x14, TxnSignature excluded from the signed bytes,
//!   single-signing prefix 0x53545800.
//! - xrpl.org "Basic Data Types": transaction id prefix 0x54584E00 and
//!   SHA-512Half.
//! - xrpl.org "Currency Formats": XRP is 0..=10^17 drops.
//! - xrpl.org "Transaction Common Fields": NetworkID omitted on networks
//!   with an id of 1024 or less; tfFullyCanonicalSig is deprecated.
//! - xrpl.org "Payment": Destination and Amount; no Paths or SendMax for
//!   XRP-to-XRP.
//! - xrpl-py 5.2.1 `definitions.json` (type codes and field codes),
//!   `binarycodec/main.py` (signing prefix), `models/transactions/
//!   transaction.py` (transaction id prefix), `keypairs/ed25519.py` (the
//!   whole prefixed byte string is passed to Ed25519, not a digest of it).

use alloc::string::String;
use alloc::vec::Vec;

use ed25519_dalek::{Signer, SigningKey};
use sha2::{Digest, Sha256, Sha512};

use crate::address::ed25519_xrpl_key;
use crate::hex::{encode_hex_lower, encode_hex_upper};
use crate::{AccountId, Error};

/// Largest XRP amount: 10^17 drops (100 billion XRP).
pub const MAX_DROPS: u64 = 100_000_000_000_000_000;
/// tfFullyCanonicalSig. Deprecated with no effect once the
/// RequireFullyCanonicalSig amendment is enabled; the only flag this crate
/// lets a plain XRP Payment carry.
pub const TF_FULLY_CANONICAL_SIG: u32 = 0x8000_0000;
/// NetworkID must be omitted on networks whose id is at most this value.
pub const NETWORK_ID_MAX_OMITTED: u32 = 1024;
/// Prefix of the bytes that a single signer signs ("STX\0").
pub const HASH_PREFIX_TRANSACTION_SIGN: [u8; 4] = [0x53, 0x54, 0x58, 0x00];
/// Prefix hashed with the signed blob to form the transaction id ("TXN\0").
pub const HASH_PREFIX_TRANSACTION_ID: [u8; 4] = [0x54, 0x58, 0x4E, 0x00];

// Type codes (xrpl.org "Binary Format", definitions.json TYPES).
const TYPE_UINT16: u8 = 1;
const TYPE_UINT32: u8 = 2;
const TYPE_AMOUNT: u8 = 6;
const TYPE_BLOB: u8 = 7;
const TYPE_ACCOUNT_ID: u8 = 8;

// Field codes ("nth" in definitions.json FIELDS).
const FIELD_TRANSACTION_TYPE: u8 = 2; // UInt16
const FIELD_NETWORK_ID: u8 = 1; // UInt32
const FIELD_FLAGS: u8 = 2; // UInt32
const FIELD_SEQUENCE: u8 = 4; // UInt32
const FIELD_LAST_LEDGER_SEQUENCE: u8 = 27; // UInt32
const FIELD_AMOUNT: u8 = 1; // Amount
const FIELD_FEE: u8 = 8; // Amount
const FIELD_SIGNING_PUB_KEY: u8 = 3; // Blob
const FIELD_TXN_SIGNATURE: u8 = 4; // Blob
const FIELD_ACCOUNT: u8 = 1; // AccountID
const FIELD_DESTINATION: u8 = 3; // AccountID

/// TRANSACTION_TYPES["Payment"] in definitions.json.
const TRANSACTION_TYPE_PAYMENT: u16 = 0;
/// Amount bit 62: "positive" (XRP amounts have bit 63 = 0, bit 61 = 0).
const AMOUNT_XRP_POSITIVE: u64 = 0x4000_0000_0000_0000;

/// A plain XRP payment, exactly the fields the ledger gate needs.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Payment {
    /// Sending account.
    pub account: AccountId,
    /// Receiving account.
    pub destination: AccountId,
    /// Amount delivered, in drops: 1..=10^17.
    pub amount_drops: u64,
    /// Transaction cost, in drops: 0..=10^17.
    pub fee_drops: u64,
    /// Account sequence number.
    pub sequence: u32,
    /// Last ledger in which the transaction may be validated.
    pub last_ledger_sequence: Option<u32>,
    /// 0 or tfFullyCanonicalSig.
    pub flags: u32,
    /// Only for networks with an id above 1024. None for Mainnet, Testnet
    /// and Devnet.
    pub network_id: Option<u32>,
    /// 0xED followed by the 32-byte Ed25519 public key.
    pub signing_pub_key: [u8; 33],
}

/// A signed payment ready for `submit`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SignedPayment {
    /// Ed25519 signature over [`Payment::signing_bytes`].
    pub signature: [u8; 64],
    /// The signed transaction, including TxnSignature.
    pub blob: Vec<u8>,
    /// SHA-512Half(0x54584E00 || blob).
    pub tx_id: [u8; 32],
}

impl SignedPayment {
    /// Signed blob as uppercase hex (the `tx_blob` of a `submit` request).
    pub fn blob_hex(&self) -> String {
        encode_hex_upper(&self.blob)
    }

    /// Transaction id as uppercase hex, as XRPL servers print it.
    pub fn tx_id_hex(&self) -> String {
        encode_hex_upper(&self.tx_id)
    }

    /// Signature as uppercase hex.
    pub fn signature_hex(&self) -> String {
        encode_hex_upper(&self.signature)
    }
}

fn push_field_id(out: &mut Vec<u8>, type_code: u8, field_code: u8) {
    match (type_code < 16, field_code < 16) {
        (true, true) => out.push((type_code << 4) | field_code),
        (false, true) => {
            out.push(field_code);
            out.push(type_code);
        }
        (true, false) => {
            out.push(type_code << 4);
            out.push(field_code);
        }
        (false, false) => {
            out.push(0);
            out.push(type_code);
            out.push(field_code);
        }
    }
}

fn push_vl_prefix(out: &mut Vec<u8>, len: usize) -> Result<(), Error> {
    // Each arm's arithmetic stays inside the range the arm checks.
    if len <= 192 {
        out.push(len as u8);
    } else if len <= 12_480 {
        let rest = len - 193;
        out.push((193 + rest / 256) as u8);
        out.push((rest % 256) as u8);
    } else if len <= 918_744 {
        let rest = len - 12_481;
        out.push((241 + rest / 65_536) as u8);
        out.push(((rest / 256) % 256) as u8);
        out.push((rest % 256) as u8);
    } else {
        return Err(Error::VariableLengthTooLong);
    }
    Ok(())
}

fn sha512_half(parts: &[&[u8]]) -> [u8; 32] {
    let mut h = Sha512::new();
    for p in parts {
        h.update(p);
    }
    let full = h.finalize();
    let mut out = [0u8; 32];
    for (o, b) in out.iter_mut().zip(full.iter()) {
        *o = *b;
    }
    out
}

/// The 32-byte Ed25519 secret XRPL derives from a 16-byte seed entropy:
/// SHA-512Half(entropy) (xrpl.org "Cryptographic Keys").
pub fn ed25519_secret_from_entropy(entropy: &[u8; 16]) -> [u8; 32] {
    sha512_half(&[entropy])
}

/// The 33-byte XRPL public key (0xED || Ed25519 public key) of a secret.
pub fn ed25519_public_key_from_secret(secret: &[u8; 32]) -> [u8; 33] {
    let key = SigningKey::from_bytes(secret);
    ed25519_xrpl_key(&key.verifying_key().to_bytes())
}

impl Payment {
    /// Check every field against XRPL's limits and this crate's policy.
    pub fn validate(&self) -> Result<(), Error> {
        if self.amount_drops == 0 {
            return Err(Error::AmountZero);
        }
        if self.amount_drops > MAX_DROPS {
            return Err(Error::AmountTooLarge);
        }
        if self.fee_drops > MAX_DROPS {
            return Err(Error::FeeTooLarge);
        }
        if self.flags & !TF_FULLY_CANONICAL_SIG != 0 {
            return Err(Error::FlagsNotAllowed);
        }
        if let Some(id) = self.network_id {
            if id <= NETWORK_ID_MAX_OMITTED {
                return Err(Error::NetworkIdMustBeOmitted);
            }
        }
        if self.account == self.destination {
            return Err(Error::SameAccount);
        }
        if self.signing_pub_key.first() != Some(&0xED) {
            return Err(Error::PublicKeyNotEd25519);
        }
        Ok(())
    }

    fn serialize(&self, signature: Option<&[u8; 64]>) -> Result<Vec<u8>, Error> {
        self.validate()?;
        self.serialize_fields(signature)
    }

    /// Signing bytes without [`Payment::validate`]. Used by the gate only to
    /// hash a payment it is about to refuse (design 7.1 computes the hash
    /// before `SELF_PAYMENT`); never signed.
    pub(crate) fn signing_bytes_unchecked(&self) -> Result<Vec<u8>, Error> {
        let body = self.serialize_fields(None)?;
        let mut out = Vec::with_capacity(body.len().saturating_add(4));
        out.extend_from_slice(&HASH_PREFIX_TRANSACTION_SIGN);
        out.extend_from_slice(&body);
        Ok(out)
    }

    fn serialize_fields(&self, signature: Option<&[u8; 64]>) -> Result<Vec<u8>, Error> {
        // (type code, field code, encoded value incl. any VL prefix).
        let mut fields: Vec<(u8, u8, Vec<u8>)> = Vec::with_capacity(11);
        fields.push((
            TYPE_UINT16,
            FIELD_TRANSACTION_TYPE,
            TRANSACTION_TYPE_PAYMENT.to_be_bytes().to_vec(),
        ));
        if let Some(id) = self.network_id {
            fields.push((TYPE_UINT32, FIELD_NETWORK_ID, id.to_be_bytes().to_vec()));
        }
        fields.push((TYPE_UINT32, FIELD_FLAGS, self.flags.to_be_bytes().to_vec()));
        fields.push((
            TYPE_UINT32,
            FIELD_SEQUENCE,
            self.sequence.to_be_bytes().to_vec(),
        ));
        if let Some(lls) = self.last_ledger_sequence {
            fields.push((
                TYPE_UINT32,
                FIELD_LAST_LEDGER_SEQUENCE,
                lls.to_be_bytes().to_vec(),
            ));
        }
        fields.push((
            TYPE_AMOUNT,
            FIELD_AMOUNT,
            (AMOUNT_XRP_POSITIVE | self.amount_drops)
                .to_be_bytes()
                .to_vec(),
        ));
        fields.push((
            TYPE_AMOUNT,
            FIELD_FEE,
            (AMOUNT_XRP_POSITIVE | self.fee_drops).to_be_bytes().to_vec(),
        ));
        fields.push((
            TYPE_BLOB,
            FIELD_SIGNING_PUB_KEY,
            vl_encoded(&self.signing_pub_key)?,
        ));
        if let Some(sig) = signature {
            fields.push((TYPE_BLOB, FIELD_TXN_SIGNATURE, vl_encoded(sig)?));
        }
        fields.push((
            TYPE_ACCOUNT_ID,
            FIELD_ACCOUNT,
            vl_encoded(self.account.as_bytes())?,
        ));
        fields.push((
            TYPE_ACCOUNT_ID,
            FIELD_DESTINATION,
            vl_encoded(self.destination.as_bytes())?,
        ));
        // Canonical order: type code first, then field code.
        fields.sort_by_key(|(t, f, _)| (*t, *f));

        let mut out = Vec::with_capacity(256);
        for (t, f, value) in &fields {
            push_field_id(&mut out, *t, *f);
            out.extend_from_slice(value);
        }
        Ok(out)
    }

    /// Canonical serialization of the unsigned transaction (no
    /// TxnSignature, no prefix).
    pub fn unsigned_bytes(&self) -> Result<Vec<u8>, Error> {
        self.serialize(None)
    }

    /// The exact bytes an Ed25519 key signs: 0x53545800 || unsigned bytes.
    pub fn signing_bytes(&self) -> Result<Vec<u8>, Error> {
        let body = self.serialize(None)?;
        let mut out = Vec::with_capacity(body.len().saturating_add(4));
        out.extend_from_slice(&HASH_PREFIX_TRANSACTION_SIGN);
        out.extend_from_slice(&body);
        Ok(out)
    }

    /// SHA-256 of [`Payment::signing_bytes`].
    pub fn payment_hash_bytes(&self) -> Result<[u8; 32], Error> {
        let digest = Sha256::digest(self.signing_bytes()?);
        let mut out = [0u8; 32];
        for (o, b) in out.iter_mut().zip(digest.iter()) {
            *o = *b;
        }
        Ok(out)
    }

    /// Lowercase hex SHA-256 of [`Payment::signing_bytes`].
    pub fn payment_hash(&self) -> Result<String, Error> {
        Ok(encode_hex_lower(&self.payment_hash_bytes()?))
    }

    /// Sign with a 32-byte Ed25519 secret. The secret must produce
    /// `signing_pub_key`; the fresh signature is verified before return.
    pub fn sign(&self, secret: &[u8; 32]) -> Result<SignedPayment, Error> {
        let message = self.signing_bytes()?;
        let key = SigningKey::from_bytes(secret);
        let public = ed25519_xrpl_key(&key.verifying_key().to_bytes());
        if public != self.signing_pub_key {
            return Err(Error::SigningKeyMismatch);
        }
        let sig = key.sign(&message);
        key.verifying_key()
            .verify_strict(&message, &sig)
            .map_err(|_| Error::SignatureCheckFailed)?;
        let signature = sig.to_bytes();
        let blob = self.serialize(Some(&signature))?;
        let tx_id = sha512_half(&[&HASH_PREFIX_TRANSACTION_ID, &blob]);
        Ok(SignedPayment {
            signature,
            blob,
            tx_id,
        })
    }
}

fn vl_encoded(value: &[u8]) -> Result<Vec<u8>, Error> {
    let mut out = Vec::with_capacity(value.len().saturating_add(3));
    push_vl_prefix(&mut out, value.len())?;
    out.extend_from_slice(value);
    Ok(out)
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::indexing_slicing)]
mod tests {
    use super::*;

    #[test]
    fn field_ids_follow_the_binary_format_rules() {
        let mut v = Vec::new();
        push_field_id(&mut v, 1, 2);
        assert_eq!(v, [0x12]);
        v.clear();
        push_field_id(&mut v, 2, 27);
        assert_eq!(v, [0x20, 0x1b]);
        v.clear();
        push_field_id(&mut v, 16, 1);
        assert_eq!(v, [0x01, 0x10]);
        v.clear();
        push_field_id(&mut v, 16, 17);
        assert_eq!(v, [0x00, 0x10, 0x11]);
    }

    #[test]
    fn vl_prefix_ranges() {
        let cases: [(usize, &[u8]); 6] = [
            (0, &[0]),
            (192, &[192]),
            (193, &[193, 0]),
            (12_480, &[240, 255]),
            (12_481, &[241, 0, 0]),
            (918_744, &[254, 212, 23]),
        ];
        for (len, want) in cases {
            let mut v = Vec::new();
            push_vl_prefix(&mut v, len).unwrap();
            assert_eq!(v, want, "len {len}");
        }
        let mut v = Vec::new();
        assert_eq!(
            push_vl_prefix(&mut v, 918_745),
            Err(Error::VariableLengthTooLong)
        );
    }
}
