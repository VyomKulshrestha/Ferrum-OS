//! Ledger records (design section 8): the 14 hashed members in their fixed
//! order, the exact hashed bytes, `record_sha256`, the exported line, the
//! chain, and the head message the boot key signs.

use alloc::string::String;

use gate_core::chain::{RecordBody, Sealed};

pub use gate_core::chain::{RECORD_RING, ZERO_HASH_HEX};

use crate::json::push_u64;

/// Prefix of an exported record line.
pub const REC_PREFIX: &str = "[LEDGER-REC] ";
/// Prefix of a policy line.
pub const POLICY_PREFIX: &str = "[LEDGER-POLICY] ";
/// Prefix of a head line.
pub const HEAD_PREFIX: &str = "[LEDGER-HEAD] ";
/// First line of the signed head message (design 8.4).
pub const HEAD_TAG: &str = "FERRUM-LEDGER-HEAD-V1";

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

/// A record with its hash: `fields` and `record_sha256` (SHA-256 of
/// [`RecordFields::body`]), with `sha256_hex()`, `json()` and `line()`.
pub type Record = Sealed<RecordFields>;

/// The chain state: next seq, last hash, and the last 1024 records.
pub type Chain = gate_core::chain::Chain<RecordFields>;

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
        Sealed::seal(self)
    }
}

impl RecordBody for RecordFields {
    const REC_PREFIX: &'static str = REC_PREFIX;

    fn set_link(&mut self, seq: u64, prev_sha256_hex: &str) {
        self.seq = seq;
        self.prev_sha256 = String::from(prev_sha256_hex);
    }

    fn seq(&self) -> u64 {
        self.seq
    }

    fn body(&self) -> String {
        RecordFields::body(self)
    }
}

/// The verifier's procedure of design 8.3 for one `[LEDGER-REC]` line:
/// strip one trailing `\r?\n` and the 13-character prefix, remove the last
/// 84 characters, append `}`, hash, and compare with the hex in the removed
/// part. Returns the recomputed hash when it matches.
pub fn check_record_line(line: &str) -> Option<[u8; 32]> {
    gate_core::chain::check_line(REC_PREFIX, line)
}

/// The head message (design 8.4) the boot key signs:
/// `FERRUM-LEDGER-HEAD-V1\nboot_key_id=<hex>\nseq=<n>\ncount=<n+1>\nrecord_sha256=<hex>\n`.
pub fn head_message(boot_key_id_hex: &str, seq: u64, record_sha256_hex: &str) -> String {
    gate_core::head::message(HEAD_TAG, boot_key_id_hex, seq, record_sha256_hex)
}

/// `[LEDGER-HEAD] seq=<n> count=<n+1> record_sha256=<hex> sig=<128 hex>`
/// for the last record, signed with the boot secret through `ed25519-dalek`
/// directly (never through `Payment::sign`).
pub fn head_line(secret: &[u8; 32], boot_key_id_hex: &str, last: &Record) -> String {
    gate_core::head::line(
        HEAD_PREFIX,
        HEAD_TAG,
        secret,
        boot_key_id_hex,
        last.fields.seq,
        &last.sha256_hex(),
    )
}
