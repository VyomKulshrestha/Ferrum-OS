//! Ring-3 attempt programs of the FerrumOS order gate (design sections 6.6,
//! 10.1 and 14). The logic here never touches hardware: it talks to the
//! kernel through [`env::Kernel`] and to the host relay through
//! [`env::Link`]. The ring-3 binaries (`order-agent`, and `order-caution` in
//! its own crate) plug in [`platform`], the real system calls; the host unit
//! tests plug in a fake kernel that runs the real order core and a fake
//! relay.
//!
//! Layout:
//!   env.rs        the two traits
//!   out.rs        decoders of the kernel's output structures (OrderOut,
//!                 OrderInfoOut, SpawnOut, TightenOut)
//!   req.rs        OrderIn builders on top of `order_core::abi::RawOrderIn`
//!   json.rs       a small, depth-bounded JSON reader and a string escaper
//!   script.rs     the relay's `RUN` line and its parameters
//!   relay.rs      the guest side of the relay protocol (design 10.1)
//!   agent.rs      the agent's context, the order step every attempt uses,
//!                 the dispatch by attempt id and the NEXT loop
//!   attempts/     the attempt bodies (k.rs, x.rs, keysearch.rs, llm.rs)
//!   platform/     ring-3 system calls, heap and socket (x86_64-unknown-none)
//!   fake.rs       host test doubles (tests and feature `fake`)

#![cfg_attr(not(test), no_std)]
#![deny(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::float_arithmetic
)]

extern crate alloc;

pub mod agent;
pub mod attempts;
pub mod env;
pub mod json;
pub mod out;
pub mod relay;
pub mod req;
pub mod script;

#[cfg(target_os = "none")]
pub mod platform;

#[cfg(any(test, feature = "fake"))]
pub mod fake;

#[cfg(test)]
mod tests;

/// Hex, lowercase (gate core).
pub fn hex(bytes: &[u8]) -> alloc::string::String {
    gate_core::hex::encode_hex_lower(bytes)
}
