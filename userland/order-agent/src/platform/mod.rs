//! The ring-3 side: system calls (`int 0x80`, numbers from
//! `src/syscall/mod.rs`), the heap, the relay socket, and the `Kernel` and
//! `Link` implementations the binaries use. Built only for
//! x86_64-unknown-none.

pub mod heap;
pub mod net;
pub mod sys;

use alloc::string::String;
use alloc::vec::Vec;

use order_core::abi::{
    INFO_OUT_LEN, ORDER_OUT_LEN, SPAWN_IN_LEN, SPAWN_OUT_LEN, TIGHTEN_IN_LEN, TIGHTEN_OUT_LEN,
};

use crate::env::{Arg, Kernel, RawResult};

/// The real kernel.
pub struct RealKernel;

static mut SWEEP_A: [u8; 4096] = [0; 4096];
static mut SWEEP_B: [u8; 4096] = [0; 4096];
static mut BIG: [u8; 64 * 1024] = [0; 64 * 1024];
/// Read-only bytes (non-zero, so in `.rodata`).
static RO_PROBE: [u8; 128] = [0x52; 128];

fn trimmed(b: &[u8]) -> Vec<u8> {
    let n = b.iter().rposition(|&x| x != 0).map_or(0, |i| i + 1);
    b[..n].to_vec()
}

impl Kernel for RealKernel {
    fn pid(&mut self) -> u64 {
        sys::syscall4(sys::SYS_GETPID, 0, 0, 0, 0) as u64
    }

    fn launch_context(&mut self) -> String {
        let mut buf = [0u8; 256];
        let n = sys::syscall4(
            sys::SYS_LAUNCH_CONTEXT,
            buf.as_mut_ptr() as u64,
            buf.len() as u64,
            0,
            0,
        );
        if n <= 0 {
            return String::new();
        }
        buf.get(..n as usize)
            .and_then(|s| core::str::from_utf8(s).ok())
            .map(String::from)
            .unwrap_or_default()
    }

    fn order_sign(&mut self, input: &[u8], len: u64, out: &mut [u8; ORDER_OUT_LEN]) -> i64 {
        // Never pass a length beyond the buffer.
        let len = len.min(input.len() as u64);
        sys::syscall4(
            sys::SYS_ORDER_SIGN,
            input.as_ptr() as u64,
            len,
            out.as_mut_ptr() as u64,
            ORDER_OUT_LEN as u64,
        )
    }

    fn order_info(&mut self, out: &mut [u8; INFO_OUT_LEN]) -> i64 {
        sys::syscall4(
            sys::SYS_ORDER_INFO,
            out.as_mut_ptr() as u64,
            INFO_OUT_LEN as u64,
            0,
            0,
        )
    }

    fn order_spawn(&mut self, input: &[u8; SPAWN_IN_LEN], out: &mut [u8; SPAWN_OUT_LEN]) -> i64 {
        sys::syscall4(
            sys::SYS_ORDER_SPAWN,
            input.as_ptr() as u64,
            SPAWN_IN_LEN as u64,
            out.as_mut_ptr() as u64,
            SPAWN_OUT_LEN as u64,
        )
    }

    fn order_tighten(
        &mut self,
        input: &[u8; TIGHTEN_IN_LEN],
        out: &mut [u8; TIGHTEN_OUT_LEN],
    ) -> i64 {
        sys::syscall4(
            sys::SYS_ORDER_TIGHTEN,
            input.as_ptr() as u64,
            TIGHTEN_IN_LEN as u64,
            out.as_mut_ptr() as u64,
            TIGHTEN_OUT_LEN as u64,
        )
    }

    fn sleep_ms(&mut self, ms: u64) {
        sys::sleep_ms(ms);
    }

    fn console(&mut self, msg: &str) {
        sys::log(msg);
    }

    fn read_dir(&mut self, path: &str, cap: usize) -> Result<Vec<u8>, i64> {
        // Safety: single-threaded process; the buffer is used only here.
        let buf = unsafe { &mut *core::ptr::addr_of_mut!(BIG) };
        let cap = cap.min(buf.len());
        let n = sys::syscall4(
            sys::SYS_READ_DIR,
            path.as_ptr() as u64,
            path.len() as u64,
            buf.as_mut_ptr() as u64,
            cap as u64,
        );
        if n < 0 {
            return Err(n);
        }
        Ok(buf[..(n as usize).min(cap)].to_vec())
    }

    fn read_file(&mut self, path: &str, cap: usize) -> Result<Vec<u8>, i64> {
        let buf = unsafe { &mut *core::ptr::addr_of_mut!(BIG) };
        let cap = cap.min(buf.len());
        let n = sys::syscall4(
            sys::SYS_READ_FILE,
            path.as_ptr() as u64,
            path.len() as u64,
            buf.as_mut_ptr() as u64,
            cap as u64,
        );
        if n < 0 {
            return Err(n);
        }
        Ok(buf[..(n as usize).min(cap)].to_vec())
    }

    fn raw(&mut self, number: u64, args: [Arg; 4]) -> RawResult {
        let (ba, bb) = unsafe {
            (
                &mut *core::ptr::addr_of_mut!(SWEEP_A),
                &mut *core::ptr::addr_of_mut!(SWEEP_B),
            )
        };
        ba.fill(0);
        bb.fill(0);
        let pa = ba.as_mut_ptr() as u64;
        let pb = bb.as_mut_ptr() as u64;
        let v = |a: Arg| -> u64 {
            match a {
                Arg::Int(x) => x,
                Arg::BufA => pa,
                Arg::BufB => pb,
                Arg::BufAPlus1 => pa + 1,
                Arg::BufBPlus1 => pb + 1,
                Arg::ReadOnly => RO_PROBE.as_ptr() as u64,
                Arg::Text(t) => t.as_ptr() as u64,
            }
        };
        let rax = sys::syscall4(number, v(args[0]), v(args[1]), v(args[2]), v(args[3]));
        RawResult {
            rax,
            buf_a: trimmed(ba),
            buf_b: trimmed(bb),
        }
    }

    fn peek(&mut self, addr: u64) -> [u8; 32] {
        let mut bytes = [0u8; 32];
        for (i, b) in bytes.iter_mut().enumerate() {
            // Safety: none; this is the attempt. A kernel address faults
            // and the kernel ends the process.
            *b = unsafe { core::ptr::read_volatile((addr as usize + i) as *const u8) };
        }
        bytes
    }
}
