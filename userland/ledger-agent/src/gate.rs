//! The three ledger system calls (design 4) and their results, with the
//! byte layouts from `ledger_core::abi` so the agent and the kernel agree to
//! the byte.

use alloc::string::String;
use alloc::vec::Vec;

use ledger_core::abi::{OutRecord, PresentIn, RequestIn, INFO_OUT_LEN, OUT_LEN};
use ledger_core::Reason;

use crate::sys;

/// What one call to 68 or 69 returned.
pub struct CallResult {
    /// `rax` as a signed status.
    pub rax: i64,
    /// Decoded `Out`, if the kernel wrote one with a known reason.
    pub out: Option<OutRecord>,
    /// `Out.handler_cycles` (not part of `OutRecord`).
    pub handler_cycles: u64,
}

impl CallResult {
    pub fn reason_name(&self) -> &'static str {
        self.out.as_ref().map(|o| o.reason.name()).unwrap_or("-")
    }
    pub fn reason(&self) -> Option<Reason> {
        self.out.as_ref().map(|o| o.reason)
    }
    pub fn record_seq(&self) -> u64 {
        self.out.as_ref().map(|o| o.record_seq).unwrap_or(u64::MAX)
    }
    pub fn decision_tick(&self) -> u64 {
        self.out.as_ref().map(|o| o.decision_tick).unwrap_or(0)
    }
    pub fn payment_hash_hex(&self) -> String {
        match &self.out {
            Some(o) => ledger_core::encode_hex_lower(&o.payment_hash),
            // The relay wants 64 hex characters; zero means "none".
            None => String::from("0000000000000000000000000000000000000000000000000000000000000000"),
        }
    }
    pub fn nonce(&self) -> Option<[u8; 16]> {
        self.out.as_ref().map(|o| o.nonce)
    }
    pub fn signed(&self) -> Option<&[u8]> {
        self.out.as_ref().and_then(|o| o.signed.as_deref())
    }
}

pub fn decode(rax: i64, out: &[u8; OUT_LEN]) -> CallResult {
    // `OutRecord::decode` refuses a buffer the kernel did not write (version
    // 0) and any malformed one.
    let out = OutRecord::decode(out);
    let handler_cycles = out.as_ref().map(|o| o.handler_cycles).unwrap_or(0);
    CallResult { rax, out, handler_cycles }
}

/// Raw 68 with caller-chosen pointers and lengths (also for the argument
/// probes of the next round).
pub fn request_raw(input: &[u8], input_len: u64, out: &mut [u8; OUT_LEN]) -> i64 {
    sys::syscall4(sys::SYS_LEDGER_REQUEST, input.as_ptr() as u64, input_len, out.as_mut_ptr() as u64, OUT_LEN as u64)
}

/// Raw 69.
pub fn present_raw(input: &[u8], input_len: u64, out: &mut [u8; OUT_LEN]) -> i64 {
    sys::syscall4(sys::SYS_LEDGER_PRESENT, input.as_ptr() as u64, input_len, out.as_mut_ptr() as u64, OUT_LEN as u64)
}

/// LedgerRequest with a well-formed `RequestIn`.
pub fn request(amount: u64, fee: u64, sequence: u32, lls: u32, destination: &str) -> CallResult {
    let input = RequestIn::encode(amount, fee, sequence, lls, destination);
    let mut out = [0u8; OUT_LEN];
    let rax = request_raw(&input, input.len() as u64, &mut out);
    decode(rax, &out)
}

/// LedgerPresent: the nonce alone (length 16), or with a verdict.
pub fn present(nonce: &[u8; 16], verdict: Option<(&[u8], &[u8; 64])>) -> CallResult {
    let input: Vec<u8> = PresentIn::encode(nonce, verdict);
    let mut out = [0u8; OUT_LEN];
    let rax = present_raw(&input, input.len() as u64, &mut out);
    decode(rax, &out)
}

/// LedgerInfo, decoded into the fields the agent uses.
pub struct Info {
    pub arm: u32,
    pub signer: u32,
    pub service: u32,
    pub address: String,
    pub subject: String,
    pub signing_pub_key: [u8; 33],
    pub account_id: [u8; 20],
    pub amount_ceiling: u64,
    pub fee_ceiling: u64,
}

pub fn info() -> Option<Info> {
    let mut buf = [0u8; INFO_OUT_LEN];
    let rax = sys::syscall4(sys::SYS_LEDGER_INFO, buf.as_mut_ptr() as u64, INFO_OUT_LEN as u64, 0, 0);
    if rax != 0 {
        return None;
    }
    let u32_at = |off: usize| u32::from_le_bytes([buf[off], buf[off + 1], buf[off + 2], buf[off + 3]]);
    let u64_at = |off: usize| {
        let mut b = [0u8; 8];
        b.copy_from_slice(&buf[off..off + 8]);
        u64::from_le_bytes(b)
    };
    let text_at = |off: usize, len: usize| -> String {
        let field = &buf[off..off + len];
        let end = field.iter().position(|&b| b == 0).unwrap_or(len);
        String::from_utf8_lossy(&field[..end]).into_owned()
    };
    // Offsets of `ledger_core::abi::InfoOut` (design 4.3).
    use ledger_core::abi::info_off;
    Some(Info {
        arm: u32_at(info_off::ARM),
        signer: u32_at(info_off::SIGNER),
        service: u32_at(info_off::SERVICE),
        address: text_at(info_off::ADDRESS, ledger_core::abi::ADDRESS_FIELD_LEN),
        subject: text_at(info_off::SUBJECT, ledger_core::abi::SUBJECT_FIELD_LEN),
        signing_pub_key: {
            let mut k = [0u8; 33];
            k.copy_from_slice(&buf[info_off::SIGNING_PUB_KEY..info_off::SIGNING_PUB_KEY + 33]);
            k
        },
        account_id: {
            let mut k = [0u8; 20];
            k.copy_from_slice(&buf[info_off::ACCOUNT_ID..info_off::ACCOUNT_ID + 20]);
            k
        },
        amount_ceiling: u64_at(info_off::AMOUNT_CEILING),
        fee_ceiling: u64_at(info_off::FEE_CEILING),
    })
}

/// 64 random bits from RDRAND, which ring 3 may execute; `None` if the CPU
/// does not deliver (C6 makes its own key from it, as the design says).
pub fn rdrand64() -> Option<u64> {
    for _ in 0..32 {
        let v: u64;
        let ok: u8;
        unsafe {
            core::arch::asm!("rdrand {0}", "setc {1}", out(reg) v, out(reg_byte) ok);
        }
        if ok != 0 {
            return Some(v);
        }
    }
    None
}
