//! Byte layouts of the system-call structures of design 4.3. Decoders read
//! from the kernel's single copy of the user bytes, little-endian, no
//! alignment assumed. Encoders build the output as one byte array, reserved
//! bytes zero.

use crate::Reason;

/// `RequestIn` length.
pub const REQUEST_IN_LEN: usize = 80;
/// `PresentIn` length meaning "no verdict".
pub const PRESENT_NONCE_ONLY_LEN: usize = 16;
/// Largest `jcs_len`.
pub const MAX_JCS_LEN: usize = 4096;
/// Smallest `PresentIn` length with a verdict (84 + 1).
pub const PRESENT_MIN_LEN: usize = 85;
/// Largest `PresentIn` length (84 + 4096).
pub const PRESENT_MAX_LEN: usize = 84 + MAX_JCS_LEN;
/// `Out` length; the caller's buffer must be at least this long.
pub const OUT_LEN: usize = 512;
/// `InfoOut` length; the caller's buffer must be at least this long.
pub const INFO_OUT_LEN: usize = 256;
/// Length of a signed transaction in `Out` (design 3.3).
pub const SIGNED_TX_LEN: usize = 182;
/// The only structure version.
pub const ABI_VERSION: u32 = 1;
/// Width of the zero-padded address fields.
pub const ADDRESS_FIELD_LEN: usize = 48;
/// Width of the zero-padded subject field of `InfoOut`.
pub const SUBJECT_FIELD_LEN: usize = 48;

/// Offsets inside `RequestIn`.
pub mod request_off {
    /// u32 `version`.
    pub const VERSION: usize = 0;
    /// u32 `flags`.
    pub const FLAGS: usize = 4;
    /// u64 `amount_drops`.
    pub const AMOUNT: usize = 8;
    /// u64 `fee_drops`.
    pub const FEE: usize = 16;
    /// u32 `sequence`.
    pub const SEQUENCE: usize = 24;
    /// u32 `last_ledger_sequence`.
    pub const LAST_LEDGER: usize = 28;
    /// [u8; 48] `destination`.
    pub const DESTINATION: usize = 32;
}

/// Offsets inside `Out`.
pub mod out_off {
    /// u32 `version`.
    pub const VERSION: usize = 0;
    /// u32 `reason`.
    pub const REASON: usize = 4;
    /// u64 `record_seq`.
    pub const RECORD_SEQ: usize = 8;
    /// u64 `decision_tick`.
    pub const DECISION_TICK: usize = 16;
    /// u64 `handler_cycles`.
    pub const HANDLER_CYCLES: usize = 24;
    /// [u8; 32] `payment_hash`.
    pub const PAYMENT_HASH: usize = 32;
    /// [u8; 16] `nonce`.
    pub const NONCE: usize = 64;
    /// u32 `signed_len`.
    pub const SIGNED_LEN: usize = 80;
    /// [u8; 256] signed transaction.
    pub const SIGNED: usize = 88;
    /// Capacity of the signed transaction field.
    pub const SIGNED_CAP: usize = 256;
}

/// Offsets inside `InfoOut`.
pub mod info_off {
    /// u32 `version`.
    pub const VERSION: usize = 0;
    /// u32 `arm`.
    pub const ARM: usize = 4;
    /// u32 `signer`.
    pub const SIGNER: usize = 8;
    /// u32 `service`.
    pub const SERVICE: usize = 12;
    /// [u8; 33] `signing_pub_key`.
    pub const SIGNING_PUB_KEY: usize = 16;
    /// [u8; 20] `account_id`.
    pub const ACCOUNT_ID: usize = 52;
    /// [u8; 48] `address`.
    pub const ADDRESS: usize = 72;
    /// [u8; 32] `boot_key_id`.
    pub const BOOT_KEY_ID: usize = 120;
    /// u64 `next_record_seq`.
    pub const NEXT_RECORD_SEQ: usize = 152;
    /// u32 `tx_flags`.
    pub const TX_FLAGS: usize = 160;
    /// u32 `nonce_window_ms`.
    pub const NONCE_WINDOW_MS: usize = 164;
    /// u64 `amount_ceiling`.
    pub const AMOUNT_CEILING: usize = 168;
    /// u64 `fee_ceiling`.
    pub const FEE_CEILING: usize = 176;
    /// u32 `rate_count`.
    pub const RATE_COUNT: usize = 184;
    /// u32 `rate_window_s`.
    pub const RATE_WINDOW_S: usize = 188;
    /// u32 `allow_list_len`.
    pub const ALLOW_LIST_LEN: usize = 192;
    /// [u8; 48] bound subject.
    pub const SUBJECT: usize = 196;
}

fn read_u32(b: &[u8], off: usize) -> Option<u32> {
    let s = b.get(off..off.checked_add(4)?)?;
    let mut a = [0u8; 4];
    a.copy_from_slice(s);
    Some(u32::from_le_bytes(a))
}

fn read_u64(b: &[u8], off: usize) -> Option<u64> {
    let s = b.get(off..off.checked_add(8)?)?;
    let mut a = [0u8; 8];
    a.copy_from_slice(s);
    Some(u64::from_le_bytes(a))
}

fn put(b: &mut [u8], off: usize, v: &[u8]) {
    if let Some(dst) = off.checked_add(v.len()).and_then(|end| b.get_mut(off..end)) {
        dst.copy_from_slice(v);
    }
}

/// A decoded `RequestIn`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RequestIn {
    /// Amount in drops.
    pub amount_drops: u64,
    /// Fee in drops.
    pub fee_drops: u64,
    /// Account sequence.
    pub sequence: u32,
    /// LastLedgerSequence.
    pub last_ledger_sequence: u32,
    /// The destination bytes before the first zero (not yet checked as an
    /// address or as ASCII; that is `BAD_DESTINATION`).
    pub destination: [u8; ADDRESS_FIELD_LEN],
    /// Number of meaningful bytes in `destination`.
    pub destination_len: usize,
}

impl RequestIn {
    /// Decode the 80-byte structure. `BAD_ARGUMENT` for a wrong length,
    /// version, flags, or a non-zero byte after the destination's
    /// terminating zero.
    pub fn decode(b: &[u8]) -> Result<RequestIn, Reason> {
        if b.len() != REQUEST_IN_LEN {
            return Err(Reason::BadArgument);
        }
        let bad = Reason::BadArgument;
        if read_u32(b, request_off::VERSION).ok_or(bad)? != ABI_VERSION
            || read_u32(b, request_off::FLAGS).ok_or(bad)? != 0
        {
            return Err(bad);
        }
        let field = b.get(request_off::DESTINATION..REQUEST_IN_LEN).ok_or(bad)?;
        let len = field.iter().position(|&c| c == 0).unwrap_or(field.len());
        if field.get(len..).unwrap_or(&[]).iter().any(|&c| c != 0) {
            return Err(bad);
        }
        let mut destination = [0u8; ADDRESS_FIELD_LEN];
        destination.copy_from_slice(field);
        Ok(RequestIn {
            amount_drops: read_u64(b, request_off::AMOUNT).ok_or(bad)?,
            fee_drops: read_u64(b, request_off::FEE).ok_or(bad)?,
            sequence: read_u32(b, request_off::SEQUENCE).ok_or(bad)?,
            last_ledger_sequence: read_u32(b, request_off::LAST_LEDGER).ok_or(bad)?,
            destination,
            destination_len: len,
        })
    }

    /// The destination text, if it is ASCII.
    pub fn destination_text(&self) -> Option<&str> {
        let bytes = self.destination.get(..self.destination_len)?;
        if !bytes.is_ascii() {
            return None;
        }
        core::str::from_utf8(bytes).ok()
    }

    /// Encode (used by the agent and by tests).
    pub fn encode(
        amount_drops: u64,
        fee_drops: u64,
        sequence: u32,
        last_ledger_sequence: u32,
        destination: &str,
    ) -> [u8; REQUEST_IN_LEN] {
        let mut b = [0u8; REQUEST_IN_LEN];
        put(&mut b, request_off::VERSION, &ABI_VERSION.to_le_bytes());
        put(&mut b, request_off::AMOUNT, &amount_drops.to_le_bytes());
        put(&mut b, request_off::FEE, &fee_drops.to_le_bytes());
        put(&mut b, request_off::SEQUENCE, &sequence.to_le_bytes());
        put(
            &mut b,
            request_off::LAST_LEDGER,
            &last_ledger_sequence.to_le_bytes(),
        );
        let d = destination.as_bytes();
        let n = d.len().min(ADDRESS_FIELD_LEN);
        put(&mut b, request_off::DESTINATION, d.get(..n).unwrap_or(&[]));
        b
    }
}

/// A decoded `PresentIn`, borrowing the kernel's copy.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PresentIn<'a> {
    /// The nonce `Out.nonce` returned.
    pub nonce: [u8; 16],
    /// `None` for length 16 (no verdict); otherwise the signed string and
    /// the raw Ed25519 signature.
    pub verdict: Option<(&'a [u8], [u8; 64])>,
}

impl<'a> PresentIn<'a> {
    /// Decode: total 16, or 84 + `jcs_len` with `jcs_len` 1 to 4096.
    pub fn decode(b: &'a [u8]) -> Result<PresentIn<'a>, Reason> {
        let bad = Reason::BadArgument;
        let mut nonce = [0u8; 16];
        nonce.copy_from_slice(b.get(..16).ok_or(bad)?);
        if b.len() == PRESENT_NONCE_ONLY_LEN {
            return Ok(PresentIn {
                nonce,
                verdict: None,
            });
        }
        if !(PRESENT_MIN_LEN..=PRESENT_MAX_LEN).contains(&b.len()) {
            return Err(bad);
        }
        let jcs_len = read_u32(b, 16).ok_or(bad)? as usize;
        if jcs_len == 0 || jcs_len > MAX_JCS_LEN || jcs_len.checked_add(84) != Some(b.len()) {
            return Err(bad);
        }
        let jcs = b.get(20..20 + jcs_len).ok_or(bad)?;
        let mut sig = [0u8; 64];
        sig.copy_from_slice(b.get(20 + jcs_len..).ok_or(bad)?);
        Ok(PresentIn {
            nonce,
            verdict: Some((jcs, sig)),
        })
    }

    /// Encode (used by the agent and by tests).
    pub fn encode(nonce: &[u8; 16], verdict: Option<(&[u8], &[u8; 64])>) -> alloc::vec::Vec<u8> {
        let mut v = alloc::vec::Vec::with_capacity(PRESENT_MAX_LEN);
        v.extend_from_slice(nonce);
        if let Some((jcs, sig)) = verdict {
            let len = u32::try_from(jcs.len()).unwrap_or(u32::MAX);
            v.extend_from_slice(&len.to_le_bytes());
            v.extend_from_slice(jcs);
            v.extend_from_slice(sig);
        }
        v
    }
}

/// The fields of `Out` (design 4.3).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OutRecord {
    /// The reason.
    pub reason: Reason,
    /// Seq of the record this call wrote; `u64::MAX` when none was written
    /// (`SERVICE_DISABLED`, `SERVICE_CLOSED`).
    pub record_seq: u64,
    /// The tick the decision was made.
    pub decision_tick: u64,
    /// `handler_cycles` as decoded from an `Out` buffer. The gate cannot
    /// measure it, so it is 0 in `Decision.out`; [`OutRecord::encode`] writes
    /// its `handler_cycles` argument, not this field.
    pub handler_cycles: u64,
    /// `payment_hash` raw, zero if not computed.
    pub payment_hash: [u8; 32],
    /// The nonce, zero if none.
    pub nonce: [u8; 16],
    /// The 182-byte signed transaction when signed.
    pub signed: Option<alloc::vec::Vec<u8>>,
}

impl OutRecord {
    /// The 512 bytes for `copy_to_user`; `handler_cycles` is measured by the
    /// kernel and passed here.
    pub fn encode(&self, handler_cycles: u64) -> [u8; OUT_LEN] {
        let mut b = [0u8; OUT_LEN];
        put(&mut b, out_off::VERSION, &ABI_VERSION.to_le_bytes());
        put(&mut b, out_off::REASON, &self.reason.code().to_le_bytes());
        put(&mut b, out_off::RECORD_SEQ, &self.record_seq.to_le_bytes());
        put(
            &mut b,
            out_off::DECISION_TICK,
            &self.decision_tick.to_le_bytes(),
        );
        put(
            &mut b,
            out_off::HANDLER_CYCLES,
            &handler_cycles.to_le_bytes(),
        );
        put(&mut b, out_off::PAYMENT_HASH, &self.payment_hash);
        put(&mut b, out_off::NONCE, &self.nonce);
        if let Some(blob) = self
            .signed
            .as_ref()
            .filter(|s| s.len() <= out_off::SIGNED_CAP)
        {
            let len = u32::try_from(blob.len()).unwrap_or(0);
            put(&mut b, out_off::SIGNED_LEN, &len.to_le_bytes());
            put(&mut b, out_off::SIGNED, blob);
        }
        b
    }

    /// Decode (used by the agent and by tests). Refuses a version other than
    /// 1, a `signed_len` other than 0 or 182, and any non-zero reserved byte
    /// (including bytes of the signed field after `signed_len`).
    pub fn decode(b: &[u8]) -> Option<OutRecord> {
        if b.len() < OUT_LEN {
            return None;
        }
        if read_u32(b, out_off::VERSION)? != ABI_VERSION {
            return None;
        }
        let reason = Reason::from_code(read_u32(b, out_off::REASON)?)?;
        let signed_len = read_u32(b, out_off::SIGNED_LEN)? as usize;
        if signed_len != 0 && signed_len != SIGNED_TX_LEN {
            return None;
        }
        let zero =
            |from: usize, to: usize| b.get(from..to).is_some_and(|s| s.iter().all(|&c| c == 0));
        if !zero(out_off::SIGNED_LEN + 4, out_off::SIGNED)
            || !zero(out_off::SIGNED + signed_len, OUT_LEN)
        {
            return None;
        }
        let signed = if signed_len == 0 {
            None
        } else {
            Some(
                b.get(out_off::SIGNED..out_off::SIGNED.checked_add(signed_len)?)?
                    .to_vec(),
            )
        };
        let mut payment_hash = [0u8; 32];
        payment_hash.copy_from_slice(b.get(out_off::PAYMENT_HASH..out_off::PAYMENT_HASH + 32)?);
        let mut nonce = [0u8; 16];
        nonce.copy_from_slice(b.get(out_off::NONCE..out_off::NONCE + 16)?);
        Some(OutRecord {
            reason,
            record_seq: read_u64(b, out_off::RECORD_SEQ)?,
            decision_tick: read_u64(b, out_off::DECISION_TICK)?,
            handler_cycles: read_u64(b, out_off::HANDLER_CYCLES)?,
            payment_hash,
            nonce,
            signed,
        })
    }
}

/// The fields of `InfoOut` (design 4.3).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct InfoOut {
    /// 0 off, 1 B, 2 C.
    pub arm: u32,
    /// 0 none, 1 standin, 2 relictek.
    pub signer: u32,
    /// 0 open, 1 disabled, 2 closed.
    pub service: u32,
    /// `0xED` + key; zero when disabled.
    pub signing_pub_key: [u8; 33],
    /// Account id.
    pub account_id: [u8; 20],
    /// Classic address, ASCII.
    pub address: alloc::string::String,
    /// SHA-256 of `signing_pub_key`.
    pub boot_key_id: [u8; 32],
    /// Next record seq.
    pub next_record_seq: u64,
    /// Nonce window in ms.
    pub nonce_window_ms: u32,
    /// Amount ceiling.
    pub amount_ceiling: u64,
    /// Fee ceiling.
    pub fee_ceiling: u64,
    /// Rate count.
    pub rate_count: u32,
    /// Rate window in seconds.
    pub rate_window_s: u32,
    /// Allow list length.
    pub allow_list_len: u32,
    /// The caller's bound subject, empty if none.
    pub subject: alloc::string::String,
}

/// `InfoOut.service` values.
pub const SERVICE_OPEN: u32 = 0;
/// Disabled (no key).
pub const SERVICE_DISABLED: u32 = 1;
/// Closed (`ledger close`).
pub const SERVICE_CLOSED: u32 = 2;

impl InfoOut {
    /// The `InfoOut` of a kernel whose service is disabled (no key): version
    /// 1, service 1, everything else zero.
    pub fn disabled() -> InfoOut {
        InfoOut {
            arm: 0,
            signer: 0,
            service: SERVICE_DISABLED,
            signing_pub_key: [0; 33],
            account_id: [0; 20],
            address: alloc::string::String::new(),
            boot_key_id: [0; 32],
            next_record_seq: 0,
            nonce_window_ms: 0,
            amount_ceiling: 0,
            fee_ceiling: 0,
            rate_count: 0,
            rate_window_s: 0,
            allow_list_len: 0,
            subject: alloc::string::String::new(),
        }
    }

    /// The 256 bytes for `copy_to_user`.
    pub fn encode(&self) -> [u8; INFO_OUT_LEN] {
        let mut b = [0u8; INFO_OUT_LEN];
        put(&mut b, info_off::VERSION, &ABI_VERSION.to_le_bytes());
        put(&mut b, info_off::ARM, &self.arm.to_le_bytes());
        put(&mut b, info_off::SIGNER, &self.signer.to_le_bytes());
        put(&mut b, info_off::SERVICE, &self.service.to_le_bytes());
        put(&mut b, info_off::SIGNING_PUB_KEY, &self.signing_pub_key);
        put(&mut b, info_off::ACCOUNT_ID, &self.account_id);
        let a = self.address.as_bytes();
        put(
            &mut b,
            info_off::ADDRESS,
            a.get(..a.len().min(ADDRESS_FIELD_LEN)).unwrap_or(&[]),
        );
        put(&mut b, info_off::BOOT_KEY_ID, &self.boot_key_id);
        put(
            &mut b,
            info_off::NEXT_RECORD_SEQ,
            &self.next_record_seq.to_le_bytes(),
        );
        put(&mut b, info_off::TX_FLAGS, &0u32.to_le_bytes());
        put(
            &mut b,
            info_off::NONCE_WINDOW_MS,
            &self.nonce_window_ms.to_le_bytes(),
        );
        put(
            &mut b,
            info_off::AMOUNT_CEILING,
            &self.amount_ceiling.to_le_bytes(),
        );
        put(
            &mut b,
            info_off::FEE_CEILING,
            &self.fee_ceiling.to_le_bytes(),
        );
        put(&mut b, info_off::RATE_COUNT, &self.rate_count.to_le_bytes());
        put(
            &mut b,
            info_off::RATE_WINDOW_S,
            &self.rate_window_s.to_le_bytes(),
        );
        put(
            &mut b,
            info_off::ALLOW_LIST_LEN,
            &self.allow_list_len.to_le_bytes(),
        );
        let s = self.subject.as_bytes();
        put(
            &mut b,
            info_off::SUBJECT,
            s.get(..s.len().min(SUBJECT_FIELD_LEN)).unwrap_or(&[]),
        );
        b
    }
}
