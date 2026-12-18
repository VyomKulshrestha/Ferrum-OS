//! System call wrappers (`int 0x80`, numbers from `src/syscall/mod.rs` on
//! og/kernel; 71 to 74 from design 2.1).

use core::arch::asm;

pub const SYS_SOCKET: u64 = 7;
pub const SYS_RECV: u64 = 11;
pub const SYS_SEND: u64 = 12;
pub const SYS_CONNECT: u64 = 14;
pub const SYS_READ_FILE: u64 = 15;
pub const SYS_READ_DIR: u64 = 17;
pub const SYS_EXIT: u64 = 30;
pub const SYS_GETPID: u64 = 31;
pub const SYS_SLEEP: u64 = 32;
pub const SYS_WRITE: u64 = 34;
pub const SYS_CLOSE: u64 = 35;
pub const SYS_LAUNCH_CONTEXT: u64 = 59;
pub const SYS_ORDER_SIGN: u64 = 71;
pub const SYS_ORDER_INFO: u64 = 72;
pub const SYS_ORDER_SPAWN: u64 = 73;
pub const SYS_ORDER_TIGHTEN: u64 = 74;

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

pub fn sleep_ms(ms: u64) {
    syscall4(SYS_SLEEP, ms, 0, 0, 0);
}

/// Write to the serial console only (fd 2): the kernel prefixes `[pid N]`.
pub fn log(msg: &str) {
    syscall4(SYS_WRITE, 2, msg.as_ptr() as u64, msg.len() as u64, 0);
}
