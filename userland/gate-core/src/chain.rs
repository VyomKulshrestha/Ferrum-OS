//! The record chain shared by every action type (order gate design 1.2):
//! seq from 0, `prev_sha256` of seq 0 is 64 zeros, a ring of the last 1,024
//! records, `record_sha256 = SHA-256(body)`, and the exported line
//! `<prefix><body without final "}">,"record_sha256":"<hex>"}`.
//!
//! The record schema (members, order, escaping) belongs to the action type
//! and comes in through [`RecordBody`].

use alloc::collections::VecDeque;
use alloc::string::String;
use alloc::vec::Vec;

use sha2::{Digest, Sha256};

use crate::hex::encode_hex_lower;

/// Records kept for export.
pub const RECORD_RING: usize = 1024;
/// 64 zeros: `prev_sha256` of seq 0.
pub const ZERO_HASH_HEX: &str = "0000000000000000000000000000000000000000000000000000000000000000";

/// The hashed body of one record. `seq` and `prev_sha256` are filled by the
/// chain (through [`RecordBody::set_link`]) before `body()` is called.
pub trait RecordBody: Clone {
    /// Prefix of an exported record line, e.g. `"[LEDGER-REC] "`.
    const REC_PREFIX: &'static str;
    /// Set the record's `seq` and `prev_sha256` (64 lowercase hex).
    fn set_link(&mut self, seq: u64, prev_sha256_hex: &str);
    /// The record's `seq`.
    fn seq(&self) -> u64;
    /// Exact hashed bytes: one JSON object, fixed member order, no spaces.
    fn body(&self) -> String;
}

/// A record with its hash.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Sealed<R> {
    /// The hashed members.
    pub fields: R,
    /// SHA-256 of `fields.body()`.
    pub record_sha256: [u8; 32],
}

impl<R: RecordBody> Sealed<R> {
    /// Hash the body and return the finished record.
    pub fn seal(fields: R) -> Sealed<R> {
        let digest = Sha256::digest(fields.body().as_bytes());
        let mut h = [0u8; 32];
        h.copy_from_slice(&digest);
        Sealed {
            fields,
            record_sha256: h,
        }
    }

    /// `record_sha256` as 64 lowercase hex.
    pub fn sha256_hex(&self) -> String {
        encode_hex_lower(&self.record_sha256)
    }

    /// The record as exported, without the prefix: the body with its final
    /// `}` replaced by `,"record_sha256":"<hex>"}`.
    pub fn json(&self) -> String {
        let mut body = self.fields.body();
        body.pop();
        body.push_str(",\"record_sha256\":\"");
        body.push_str(&self.sha256_hex());
        body.push_str("\"}");
        body
    }

    /// `<REC_PREFIX><record>` without the line end.
    pub fn line(&self) -> String {
        let mut s = String::from(R::REC_PREFIX);
        s.push_str(&self.json());
        s
    }
}

/// The verifier's procedure for one exported record line: strip one
/// trailing `\r?\n` and `prefix`, remove the last 84 characters, append
/// `}`, hash, and compare with the hex in the removed part. Returns the
/// recomputed hash when it matches.
pub fn check_line(prefix: &str, line: &str) -> Option<[u8; 32]> {
    let line = line.strip_suffix('\n').unwrap_or(line);
    let line = line.strip_suffix('\r').unwrap_or(line);
    let rest = line.strip_prefix(prefix)?;
    let cut = rest.len().checked_sub(84)?;
    let (body_part, tail) = (rest.get(..cut)?, rest.get(cut..)?);
    let hex = tail
        .strip_prefix(",\"record_sha256\":\"")?
        .strip_suffix("\"}")?;
    let mut body = String::from(body_part);
    body.push('}');
    let digest = Sha256::digest(body.as_bytes());
    let mut h = [0u8; 32];
    h.copy_from_slice(&digest);
    (encode_hex_lower(&h) == hex).then_some(h)
}

/// The chain state: next seq, last hash, and the last 1,024 records.
#[derive(Clone, Debug)]
pub struct Chain<R> {
    next_seq: u64,
    last: Option<[u8; 32]>,
    ring: VecDeque<Sealed<R>>,
}

impl<R> Default for Chain<R> {
    fn default() -> Self {
        Chain {
            next_seq: 0,
            last: None,
            ring: VecDeque::new(),
        }
    }
}

impl<R: RecordBody> Chain<R> {
    /// An empty chain; the first record appended gets seq 0.
    pub fn new() -> Chain<R> {
        Chain::default()
    }

    /// Seq the next record will get.
    pub fn next_seq(&self) -> u64 {
        self.next_seq
    }

    /// `prev_sha256` for the next record.
    pub fn prev_hex(&self) -> String {
        match &self.last {
            Some(h) => encode_hex_lower(h),
            None => String::from(ZERO_HASH_HEX),
        }
    }

    /// Fill in `seq` and `prev_sha256`, seal the record, append it, and
    /// return a copy.
    pub fn append(&mut self, mut fields: R) -> Sealed<R> {
        fields.set_link(self.next_seq, &self.prev_hex());
        let rec = Sealed::seal(fields);
        self.last = Some(rec.record_sha256);
        self.next_seq = self.next_seq.saturating_add(1);
        if self.ring.len() >= RECORD_RING {
            self.ring.pop_front();
        }
        self.ring.push_back(rec.clone());
        rec
    }

    /// The last record, if any.
    pub fn last(&self) -> Option<&Sealed<R>> {
        self.ring.back()
    }

    /// Records still held with `seq >= from_seq`.
    pub fn export_from(&self, from_seq: u64) -> Vec<&Sealed<R>> {
        self.ring
            .iter()
            .filter(|r| r.fields.seq() >= from_seq)
            .collect()
    }
}
