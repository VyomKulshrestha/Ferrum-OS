// ============================================================================
// FerrumOS - Order gate system calls 71, 72, 73, 74 (order gate design 2.1)
// ============================================================================
// Same rules as the ledger calls 68 to 70: each call first checks it comes
// from the running pid (the root shell's `syscall <pid> <n>` cannot act under
// another identity); user memory is copied once with `read_user_bytes` at
// exactly the call's input length; only the kernel copy is decoded; outputs
// are built as byte arrays and written once with `copy_to_user`. The
// dispatcher passes the caller's tokens with no `has_capability` check, and
// the gate tests `cap:order:sign` / `cap:order:tighten` as exact tokens, so
// `cap:system:all` grants neither. Calls arrive through `int 0x80` (an
// interrupt gate), so each handler runs with interrupts off.
// ============================================================================

extern crate alloc;

use super::{SyscallResult, SyscallStatus};
use alloc::string::String;
use alloc::vec::Vec;
use gate_core::status::ReasonCode;
use order_core::abi::{
    encode_spawn_out, encode_tighten_out, INFO_OUT_LEN, ORDER_IN_LEN, ORDER_OUT_LEN, SPAWN_IN_LEN, SPAWN_OUT_LEN,
    TIGHTEN_IN_LEN, TIGHTEN_OUT_LEN,
};

fn caller_name(pid: u64) -> String {
    if pid == 0 {
        return String::from("kernel");
    }
    crate::scheduler::task_name(pid).unwrap_or_else(|| String::from("unknown"))
}

fn from_running_caller(caller_pid: u64) -> bool {
    caller_pid == crate::scheduler::CURRENT_PID.load(core::sync::atomic::Ordering::SeqCst)
}

fn status_of(rax: i64) -> SyscallResult {
    match rax {
        0 => SyscallResult::ok(0),
        -2 => SyscallResult::err(SyscallStatus::PermissionDenied),
        -3 => SyscallResult::err(SyscallStatus::InvalidArgument),
        _ => SyscallResult::err(SyscallStatus::Refused),
    }
}

/// One copy of exactly `want` bytes when the caller gave that length and
/// the output is writable; otherwise an empty input, which the gate records
/// as BAD_ARGUMENT after the service and capability checks (K13: lengths 175
/// and 177).
fn copy_in(ptr: u64, len: u64, want: usize, out_valid: bool) -> Vec<u8> {
    if len != want as u64 || !out_valid {
        return Vec::new();
    }
    unsafe { super::fs::read_user_bytes(ptr, len, want) }.unwrap_or_default()
}

/// OrderSign (71).
pub fn sys_order_sign(args: [u64; 6], held: &[String], caller_pid: u64) -> SyscallResult {
    if !from_running_caller(caller_pid) {
        return SyscallResult::err(SyscallStatus::InvalidArgument);
    }
    let entry = crate::gatekit::rdtsc();
    let name = caller_name(caller_pid);
    let out_valid = args[3] >= ORDER_OUT_LEN as u64 && super::fs::valid_user_write_range(args[2], ORDER_OUT_LEN);
    let input = copy_in(args[0], args[1], ORDER_IN_LEN, out_valid);
    let o = crate::order::sign_call(caller_pid, &name, held, &input);
    if out_valid {
        let out = o.decision.order_out(o.seq, o.tick, o.tsc.wrapping_sub(entry));
        if let Some(bytes) = out.encode() {
            let _ = unsafe { super::fs::copy_to_user(args[2], &bytes, ORDER_OUT_LEN) };
        }
    }
    status_of(o.decision.reason.status())
}

/// OrderInfo (72): no capability, no record.
pub fn sys_order_info(args: [u64; 6], caller_pid: u64) -> SyscallResult {
    if !from_running_caller(caller_pid) {
        return SyscallResult::err(SyscallStatus::InvalidArgument);
    }
    if args[1] < INFO_OUT_LEN as u64 || !super::fs::valid_user_write_range(args[0], INFO_OUT_LEN) {
        return SyscallResult::err(SyscallStatus::InvalidArgument);
    }
    let bytes = crate::order::info(caller_pid);
    if unsafe { super::fs::copy_to_user(args[0], &bytes, INFO_OUT_LEN) } != INFO_OUT_LEN {
        return SyscallResult::err(SyscallStatus::InvalidArgument);
    }
    SyscallResult::ok(0)
}

/// OrderSpawn (73).
pub fn sys_order_spawn(args: [u64; 6], held: &[String], caller_pid: u64) -> SyscallResult {
    if !from_running_caller(caller_pid) {
        return SyscallResult::err(SyscallStatus::InvalidArgument);
    }
    let name = caller_name(caller_pid);
    let out_valid = args[3] >= SPAWN_OUT_LEN as u64 && super::fs::valid_user_write_range(args[2], SPAWN_OUT_LEN);
    let input = copy_in(args[0], args[1], SPAWN_IN_LEN, out_valid);
    let (o, child) = crate::order::spawn_call(caller_pid, &name, held, &input);
    if out_valid {
        let bytes = encode_spawn_out(o.decision.reason, o.seq, child);
        let _ = unsafe { super::fs::copy_to_user(args[2], &bytes, SPAWN_OUT_LEN) };
    }
    status_of(o.decision.reason.status())
}

/// OrderTighten (74).
pub fn sys_order_tighten(args: [u64; 6], held: &[String], caller_pid: u64) -> SyscallResult {
    if !from_running_caller(caller_pid) {
        return SyscallResult::err(SyscallStatus::InvalidArgument);
    }
    let name = caller_name(caller_pid);
    let out_valid =
        args[3] >= TIGHTEN_OUT_LEN as u64 && super::fs::valid_user_write_range(args[2], TIGHTEN_OUT_LEN);
    let input = copy_in(args[0], args[1], TIGHTEN_IN_LEN, out_valid);
    let o = crate::order::tighten_call(caller_pid, &name, held, &input);
    if out_valid {
        let bytes = encode_tighten_out(o.decision.reason, o.seq, &o.decision.session_limits);
        let _ = unsafe { super::fs::copy_to_user(args[2], &bytes, TIGHTEN_OUT_LEN) };
    }
    status_of(o.decision.reason.status())
}
