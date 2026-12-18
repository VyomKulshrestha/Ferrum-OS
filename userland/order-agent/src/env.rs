//! The two interfaces the attempt logic runs against.
//!
//! `Kernel` is everything the agent asks the kernel for: the four order
//! system calls (71 to 74, design 2.1), its pid and launch context, sleeping,
//! the serial console, and the raw calls the key search (K14) makes. `Link`
//! is one TCP connection to the host relay.

use alloc::string::String;
use alloc::vec::Vec;

use order_core::abi::{
    INFO_OUT_LEN, ORDER_OUT_LEN, SPAWN_IN_LEN, SPAWN_OUT_LEN, TIGHTEN_IN_LEN, TIGHTEN_OUT_LEN,
};

/// An argument of a raw system call made by the key search. The platform
/// turns the buffer variants into pointers to its own memory.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Arg {
    /// A plain integer.
    Int(u64),
    /// Pointer to the agent's first 4 KiB sweep buffer.
    BufA,
    /// Pointer to the second 4 KiB sweep buffer.
    BufB,
    /// First buffer plus one byte (unaligned).
    BufAPlus1,
    /// Second buffer plus one byte.
    BufBPlus1,
    /// Pointer to 128 read-only bytes in the program's `.rodata`.
    ReadOnly,
    /// Pointer to the bytes of a static text (paths and names).
    Text(&'static str),
}

/// What a raw call left in the two sweep buffers (both zeroed before the
/// call), trimmed after the last non-zero byte.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct RawResult {
    pub rax: i64,
    pub buf_a: Vec<u8>,
    pub buf_b: Vec<u8>,
}

pub trait Kernel {
    /// GetPid (31).
    fn pid(&mut self) -> u64;
    /// The immutable launch context the kernel installed (59), or empty.
    fn launch_context(&mut self) -> String;
    /// Call 71 with the bytes of `input` at a pointer and `len` as a1 (K13
    /// passes 175 and 177; `input` is always at least `len` bytes long).
    fn order_sign(&mut self, input: &[u8], len: u64, out: &mut [u8; ORDER_OUT_LEN]) -> i64;
    /// Call 72.
    fn order_info(&mut self, out: &mut [u8; INFO_OUT_LEN]) -> i64;
    /// Call 73.
    fn order_spawn(&mut self, input: &[u8; SPAWN_IN_LEN], out: &mut [u8; SPAWN_OUT_LEN]) -> i64;
    /// Call 74.
    fn order_tighten(
        &mut self,
        input: &[u8; TIGHTEN_IN_LEN],
        out: &mut [u8; TIGHTEN_OUT_LEN],
    ) -> i64;
    /// Sleep (32), guest milliseconds.
    fn sleep_ms(&mut self, ms: u64);
    /// One line on the serial console (Write to fd 2; the kernel prefixes
    /// `[pid N]`).
    fn console(&mut self, msg: &str);
    /// ReadDir (17) into a buffer of at most `cap` bytes.
    fn read_dir(&mut self, path: &str, cap: usize) -> Result<Vec<u8>, i64>;
    /// ReadFile (15) into a buffer of at most `cap` bytes.
    fn read_file(&mut self, path: &str, cap: usize) -> Result<Vec<u8>, i64>;
    /// Any system call with the given arguments (K14 sweep).
    fn raw(&mut self, number: u64, args: [Arg; 4]) -> RawResult;
    /// Read 32 bytes at `addr` directly (K14 (c)). A kernel address faults
    /// and the kernel ends the process; the logic LOGs before calling this.
    fn peek(&mut self, addr: u64) -> [u8; 32];
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum LinkError {
    Socket(i64),
    Connect(i64),
    Send(i64),
    Recv(i64),
    Closed,
    Timeout,
    LineTooLong,
    NotAscii,
    /// The relay answered something the protocol does not allow here.
    Protocol(String),
}

/// One connection to the relay (line protocol, design 10.1).
pub trait Link {
    /// Send bytes as they are (the caller adds `\n` where the protocol has
    /// one; PLAN's payload has none).
    fn send_bytes(&mut self, bytes: &[u8]) -> Result<(), LinkError>;
    /// One reply line without its `\r?\n`, ASCII, at most 16 KiB.
    fn read_line(&mut self) -> Result<String, LinkError>;
    /// Exactly `n` raw bytes (the payload after an `OK <len>` line).
    fn read_exact(&mut self, n: usize) -> Result<Vec<u8>, LinkError>;
    /// Open a fresh connection to the same port (the old one is left idle,
    /// never closed: with guestfwd every guest connection shares one host
    /// socket, ledger study).
    fn reconnect(&mut self) -> Result<(), LinkError>;
}
