//! Ledger records (design section 8): the 14 hashed members in their fixed
//! order, the exact hashed bytes, `record_sha256`, the exported line, the
//! chain, and the head message the boot key signs.

use alloc::collections::VecDeque;
use alloc::string::String;
use alloc::vec::Vec;

use ed25519_dalek::{Signer, SigningKey};
use sha2::{Digest, Sha256};

use crate::hex::encode_hex_lower;
use crate::json::push_u64;

/// Prefix of an exported record line.
pub const REC_PREFIX: &str = "[LEDGER-REC] ";
/// Prefix of a policy line.
pub const POLICY_PREFIX: &str = "[LEDGER-POLICY] ";
/// Prefix of a head line.
pub const HEAD_PREFIX: &str = "[LEDGER-HEAD] ";
/// Records kept for `ledger export`.
pub const RECORD_RING: usize = 1024;
/// 64 zeros: `prev_sha256` of seq 0.
pub const ZERO_HASH_HEX: &str = "0000000000000000000000000000000000000000000000000000000000000000";

/// The 14 hashed members of one record (design 8.2), before
/// `record_sha256`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RecordFields {
    /// 0 for BOOT, then +1 per record.
    pub seq: u64,
    /// `record_sha256` of the previous record, 64 hex.
    pub prev_sha256: String,
    /// 40 lowercase hex, or `unknown`.
    pub kernel_build: String,
    /// 64 hex.
    pub boot_key_id: String,
    /// Caller pid; new pid for `OP_RUN`; 0 for BOOT and other operator
    /// records.
    pub pid: u64,
    /// Task name; `kernel` for BOOT, `shell` for operator records. Escaped
    /// byte by byte when written.
    pub process_name: String,
    /// `ledger:sign`, `none`, `kernel` or `operator`.
    pub capability: String,
    /// 64 hex or empty.
    pub payment_sha256: String,
    /// 32 hex or empty.
    pub nonce: String,
    /// 64 hex or empty.
    pub verdict_sha256: String,
    /// `issued`, `signed`, `refused`, `operator` or `boot`.
    pub local_decision: String,
    /// A reason name or an operator name.
    pub reason_code: String,
    /// `YYYY-MM-DDTHH:MM:SSZ` or empty.
    pub rtc_utc: String,
    /// `decision_tick`.
    pub kernel_tick: u64,
}

/// A record with its hash.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Record {
    /// The hashed members.
    pub fields: RecordFields,
    /// SHA-256 of [`RecordFields::body`].
    pub record_sha256: [u8; 32],
}

fn push_str_member(out: &mut String, name: &str, value: &str) {
    out.push('"');
    out.push_str(name);
    out.push_str("\":\"");
    out.push_str(value);
    out.push('"');
}

/// `process_name` as written in a record: every byte outside 0x21 to 0x7E,
/// and `"` and `\`, as `\u00xx` with lowercase hex, one escape per byte.
pub fn escape_process_name(name: &str) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(name.len());
    for &b in name.as_bytes() {
        if (0x21..=0x7E).contains(&b) && b != b'"' && b != b'\\' {
            out.push(char::from(b));
        } else {
            out.push_str("\\u00");
            out.push(char::from(*HEX.get(usize::from(b >> 4)).unwrap_or(&b'0')));
            out.push(char::from(*HEX.get(usize::from(b & 15)).unwrap_or(&b'0')));
        }
    }
    out
}

/// Whether a value may be written into a record unescaped: printable ASCII
/// without `"` and `\`. Every string member except `process_name` comes from
/// the kernel's own fixed alphabets; anything else is replaced by the
/// sentinel [`INVALID_MEMBER`] rather than written, so the record stays one
/// valid JSON object and shows that something was wrong.
fn plain(value: &str) -> &str {
    if value
        .bytes()
        .all(|b| (0x20..=0x7E).contains(&b) && b != b'"' && b != b'\\')
    {
        value
    } else {
        INVALID_MEMBER
    }
}

/// Written in place of a record string member that held a byte outside
/// printable ASCII, `"` or `\` (never produced by the kernel's own values).
pub const INVALID_MEMBER: &str = "INVALID";

impl RecordFields {
    /// The exact hashed bytes (design 8.3): the JSON object with the 14
    /// members in table order, no whitespace, integers in decimal.
    pub fn body(&self) -> String {
        let mut s = String::with_capacity(640);
        s.push_str("{\"seq\":");
        push_u64(self.seq, &mut s);
        s.push(',');
        push_str_member(&mut s, "prev_sha256", plain(&self.prev_sha256));
        s.push(',');
        push_str_member(&mut s, "kernel_build", plain(&self.kernel_build));
        s.push(',');
        push_str_member(&mut s, "boot_key_id", plain(&self.boot_key_id));
        s.push_str(",\"pid\":");
        push_u64(self.pid, &mut s);
        s.push(',');
        push_str_member(
            &mut s,
            "process_name",
            &escape_process_name(&self.process_name),
        );
        s.push(',');
        push_str_member(&mut s, "capability", plain(&self.capability));
        s.push(',');
        push_str_member(&mut s, "payment_sha256", plain(&self.payment_sha256));
        s.push(',');
        push_str_member(&mut s, "nonce", plain(&self.nonce));
        s.push(',');
        push_str_member(&mut s, "verdict_sha256", plain(&self.verdict_sha256));
        s.push(',');
        push_str_member(&mut s, "local_decision", plain(&self.local_decision));
        s.push(',');
        push_str_member(&mut s, "reason_code", plain(&self.reason_code));
        s.push(',');
        push_str_member(&mut s, "rtc_utc", plain(&self.rtc_utc));
        s.push_str(",\"kernel_tick\":");
        push_u64(self.kernel_tick, &mut s);
        s.push('}');
        s
    }

    /// Hash the body and return the finished record.
    pub fn seal(self) -> Record {
        let digest = Sha256::digest(self.body().as_bytes());
        let mut h = [0u8; 32];
        h.copy_from_slice(&digest);
        Record {
            fields: self,
            record_sha256: h,
        }
    }
}

impl Record {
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

    /// `[LEDGER-REC] <record>` without the line end.
    pub fn line(&self) -> String {
        let mut s = String::from(REC_PREFIX);
        s.push_str(&self.json());
        s
    }
}

/// The verifier's procedure of design 8.3 for one `[LEDGER-REC]` line:
/// strip one trailing `\r?\n` and the 13-character prefix, remove the last
/// 84 characters, append `}`, hash, and compare with the hex in the removed
/// part. Returns the recomputed hash when it matches.
pub fn check_record_line(line: &str) -> Option<[u8; 32]> {
    let line = line.strip_suffix('\n').unwrap_or(line);
    let line = line.strip_suffix('\r').unwrap_or(line);
    let rest = line.strip_prefix(REC_PREFIX)?;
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

/// The head message (design 8.4) the boot key signs:
/// `FERRUM-LEDGER-HEAD-V1\nboot_key_id=<hex>\nseq=<n>\ncount=<n+1>\nrecord_sha256=<hex>\n`.
pub fn head_message(boot_key_id_hex: &str, seq: u64, record_sha256_hex: &str) -> String {
    let mut s = String::from("FERRUM-LEDGER-HEAD-V1\nboot_key_id=");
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

/// `[LEDGER-HEAD] seq=<n> count=<n+1> record_sha256=<hex> sig=<128 hex>`
/// for the last record, signed with the boot secret through `ed25519-dalek`
/// directly (never through `Payment::sign`).
pub fn head_line(secret: &[u8; 32], boot_key_id_hex: &str, last: &Record) -> String {
    let seq = last.fields.seq;
    let hash = last.sha256_hex();
    let msg = head_message(boot_key_id_hex, seq, &hash);
    let key = SigningKey::from_bytes(secret);
    let sig = key.sign(msg.as_bytes()).to_bytes();
    let mut s = String::from(HEAD_PREFIX);
    s.push_str("seq=");
    push_u64(seq, &mut s);
    s.push_str(" count=");
    push_u64(seq.saturating_add(1), &mut s);
    s.push_str(" record_sha256=");
    s.push_str(&hash);
    s.push_str(" sig=");
    s.push_str(&encode_hex_lower(&sig));
    s
}

/// The chain state: next seq, last hash, and the last 1024 records.
#[derive(Clone, Debug, Default)]
pub struct Chain {
    next_seq: u64,
    last: Option<[u8; 32]>,
    ring: VecDeque<Record>,
}

impl Chain {
    /// An empty chain; the first record appended gets seq 0.
    pub fn new() -> Chain {
        Chain {
            next_seq: 0,
            last: None,
            ring: VecDeque::new(),
        }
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
    pub fn append(&mut self, mut fields: RecordFields) -> Record {
        fields.seq = self.next_seq;
        fields.prev_sha256 = self.prev_hex();
        let rec = fields.seal();
        self.last = Some(rec.record_sha256);
        self.next_seq = self.next_seq.saturating_add(1);
        if self.ring.len() >= RECORD_RING {
            self.ring.pop_front();
        }
        self.ring.push_back(rec.clone());
        rec
    }

    /// The last record, if any.
    pub fn last(&self) -> Option<&Record> {
        self.ring.back()
    }

    /// Records still held with `seq >= from_seq` (`ledger export`).
    pub fn export_from(&self, from_seq: u64) -> Vec<&Record> {
        self.ring
            .iter()
            .filter(|r| r.fields.seq >= from_seq)
            .collect()
    }
}
