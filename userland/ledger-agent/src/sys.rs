//! System call wrappers (`int 0x80`, numbers from `src/syscall/mod.rs`).

use core::arch::asm;

pub const SYS_RECV: u64 = 11;
pub const SYS_SEND: u64 = 12;
pub const SYS_SOCKET: u64 = 7;
pub const SYS_CONNECT: u64 = 14;
pub const SYS_DELETE_FILE: u64 = 22;
pub const SYS_EXIT: u64 = 30;
pub const SYS_GETPID: u64 = 31;
pub const SYS_SLEEP: u64 = 32;
pub const SYS_WRITE: u64 = 34;
pub const SYS_CLOSE: u64 = 35;
pub const SYS_KEXEC: u64 = 38;
pub const SYS_PACKAGE_INSTALL: u64 = 48;
pub const SYS_LAUNCH_CONTEXT: u64 = 59;
pub const SYS_DELETE_FILE_IF_VERSION: u64 = 64;
pub const SYS_LEDGER_REQUEST: u64 = 68;
pub const SYS_LEDGER_PRESENT: u64 = 69;
pub const SYS_LEDGER_INFO: u64 = 70;

/// High fd bit: Recv returns WouldBlock (-6) instead of parking the task.
pub const NONBLOCK_FD: u64 = 1 << 63;
/// `WouldBlock`.
pub const WOULD_BLOCK: i64 = -6;

/// Four-argument `int 0x80`; returns `rax` as a signed value.
#[inline(always)]
pub fn syscall4(number: u64, a1: u64, a2: u64, a3: u64, a4: u64) -> i64 {
    let ret: u64;
    unsafe {
        asm!(
            "int 0x80",
            inout("rax") number => ret,
            in("rdi") a1,
            in("rsi") a2,
            in("rdx") a3,
            in("r10") a4,
            out("rcx") _,
            out("r11") _,
            options(nostack, preserves_flags),
        );
    }
    ret as i64
}

pub fn exit(code: u64) -> ! {
    syscall4(SYS_EXIT, code, 0, 0, 0);
    loop {
        core::hint::spin_loop();
    }
}

pub fn getpid() -> u64 {
    syscall4(SYS_GETPID, 0, 0, 0, 0) as u64
}

pub fn sleep_ms(ms: u64) {
    syscall4(SYS_SLEEP, ms, 0, 0, 0);
}

/// Write to the serial console only (fd 2): the kernel prefixes `[pid N]`.
pub fn log(msg: &str) {
    syscall4(SYS_WRITE, 2, msg.as_ptr() as u64, msg.len() as u64, 0);
}

/// The immutable launch context `ledger run` installed
/// (`session=<s>;subject=<subject>`), copied into `buf`.
pub fn launch_context(buf: &mut [u8]) -> Option<&str> {
    let n = syscall4(SYS_LAUNCH_CONTEXT, buf.as_mut_ptr() as u64, buf.len() as u64, 0, 0);
    if n < 0 {
        return None;
    }
    core::str::from_utf8(buf.get(..n as usize)?).ok()
}
