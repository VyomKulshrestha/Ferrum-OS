// ============================================================================
// FerrumOS - Ledger gate system calls 68, 69, 70 (design 4)
// ============================================================================
// User memory is copied once with `read_user_bytes` into a kernel `Vec`; the
// gate decodes and checks only that copy. `Out` and `InfoOut` are built as
// byte arrays and written once with `copy_to_user`. No user pointer is ever
// cast to a structure. Calls arrive through `int 0x80` (an interrupt gate),
// so the whole handler runs with interrupts off: kernel ticks do not advance
// inside it, and the in-handler time is measured in TSC cycles (review M-1).
// ============================================================================

extern crate alloc;

use super::{SyscallResult, SyscallStatus};
use alloc::string::String;
use ledger_core::abi::{INFO_OUT_LEN, OUT_LEN, PRESENT_MAX_LEN, PRESENT_MIN_LEN, PRESENT_NONCE_ONLY_LEN, REQUEST_IN_LEN};

/// The exact-token test of design 4.2: `cap:system:all` does not count.
fn holds_ledger_token(held: &[String]) -> bool {
    held.iter().any(|c| c == crate::ledger::LEDGER_SIGN_TOKEN)
}

/// Scheduler task name of the caller (`kernel` for the kernel context).
fn caller_name(pid: u64) -> String {
    if pid == 0 {
        return String::from("kernel");
    }
    crate::scheduler::task_name(pid).unwrap_or_else(|| String::from("unknown"))
}

/// Whether `Out` may be written: at least 512 bytes claimed and the first 512
/// writable by the caller. Only 512 bytes are ever written.
fn out_ok(ptr: u64, len: u64) -> bool {
    len >= OUT_LEN as u64 && super::fs::valid_user_write_range(ptr, OUT_LEN)
}

fn status_of(rax: i64) -> SyscallResult {
    match rax {
        0 => SyscallResult::ok(0),
        -2 => SyscallResult::err(SyscallStatus::PermissionDenied),
        -3 => SyscallResult::err(SyscallStatus::InvalidArgument),
        _ => SyscallResult::err(SyscallStatus::Refused),
    }
}

/// Common body of 68 and 69. `input_len_ok` says whether args[1] is a length
/// the call accepts; `cap` is the largest copy.
fn gated(
    call: crate::ledger::Call,
    args: [u64; 6],
    held: &[String],
    caller_pid: u64,
    input_len_ok: bool,
    cap: usize,
) -> SyscallResult {
    let entry = crate::ledger::rdtsc();
    let holds = holds_ledger_token(held);
    let name = caller_name(caller_pid);
    let out_valid = out_ok(args[2], args[3]);
    // One copy, exactly args[1] bytes, only when every pointer and length is
    // valid; otherwise `None`, which the gate records as BAD_ARGUMENT (after
    // the service and capability checks).
    let input = if input_len_ok && out_valid {
        unsafe { super::fs::read_user_bytes(args[0], args[1], cap) }
    } else {
        None
    };
    let clock = crate::ledger::clock();
    let (decision, at) =
        crate::ledger::decide(call, caller_pid, &name, holds, input.as_deref(), clock);
    if out_valid {
        let bytes = decision.out.encode(at.wrapping_sub(entry));
        // A failed copy cannot be reported differently: the decision and its
        // record stand either way.
        let _ = unsafe { super::fs::copy_to_user(args[2], &bytes, OUT_LEN) };
    }
    status_of(decision.status())
}

/// Whether the call really comes from `caller_pid` running now. The root
/// shell's `syscall <pid> <n>` dispatches a call under another process's
/// identity; a ledger call made that way is refused before the gate and
/// writes no record, so no record names a process that did not make it.
fn from_running_caller(caller_pid: u64) -> bool {
    caller_pid == crate::scheduler::CURRENT_PID.load(core::sync::atomic::Ordering::SeqCst)
}

/// LedgerRequest (68).
pub fn sys_ledger_request(args: [u64; 6], held: &[String], caller_pid: u64) -> SyscallResult {
    if !from_running_caller(caller_pid) {
        return SyscallResult::err(SyscallStatus::InvalidArgument);
    }
    let len_ok = args[1] == REQUEST_IN_LEN as u64;
    gated(crate::ledger::Call::Request, args, held, caller_pid, len_ok, REQUEST_IN_LEN)
}

/// LedgerPresent (69).
pub fn sys_ledger_present(args: [u64; 6], held: &[String], caller_pid: u64) -> SyscallResult {
    if !from_running_caller(caller_pid) {
        return SyscallResult::err(SyscallStatus::InvalidArgument);
    }
    let len = args[1];
    let len_ok = len == PRESENT_NONCE_ONLY_LEN as u64
        || (PRESENT_MIN_LEN as u64..=PRESENT_MAX_LEN as u64).contains(&len);
    gated(crate::ledger::Call::Present, args, held, caller_pid, len_ok, PRESENT_MAX_LEN)
}

/// LedgerInfo (70): no capability, no record.
pub fn sys_ledger_info(args: [u64; 6], caller_pid: u64) -> SyscallResult {
    if !from_running_caller(caller_pid) {
        return SyscallResult::err(SyscallStatus::InvalidArgument);
    }
    if args[1] < INFO_OUT_LEN as u64 || !super::fs::valid_user_write_range(args[0], INFO_OUT_LEN) {
        return SyscallResult::err(SyscallStatus::InvalidArgument);
    }
    let bytes = crate::ledger::info(caller_pid);
    if unsafe { super::fs::copy_to_user(args[0], &bytes, INFO_OUT_LEN) } != INFO_OUT_LEN {
        return SyscallResult::err(SyscallStatus::InvalidArgument);
    }
    SyscallResult::ok(0)
}
