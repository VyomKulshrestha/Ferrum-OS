//! The order gate core (order gate design sections 2 to 6 and 9.2): the
//! request ABI between ring 3 and the kernel, integer prices and quantities,
//! the exposure book with every limit of plan 6.2, grants and the
//! tighten-only interface, the exact bytes the exchange key signs, and the
//! audit record of this action type.
//!
//! Nothing here touches hardware. The kernel (`src/order/`) owns the key,
//! the lock, the time source and the COM2 writer, and passes the secret and
//! the accepted round in as arguments.

#![cfg_attr(not(test), no_std)]
#![forbid(unsafe_code)]
#![deny(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    clippy::float_arithmetic,
    clippy::unreachable,
    clippy::todo
)]

extern crate alloc;

pub mod abi;
pub mod book;
pub mod num;
pub mod payload;
pub mod reason;
pub mod record;

pub use book::{Book, Clock, ClockError, Decision, TimeAccepted};
pub use reason::Reason;
pub use record::OrderRecord;

/// The exchange order action type (design 1.2).
pub struct OrderAction;

impl gate_core::ActionType for OrderAction {
    type Reason = Reason;
    type Record = OrderRecord;
    const SIGN_TOKEN: &'static str = TOKEN_SIGN;
    const POLICY_PREFIX: &'static str = "[ORDER-POLICY] ";
    const HEAD_PREFIX: &'static str = "[ORDER-HEAD] ";
    const HEAD_TAG: &'static str = "FERRUM-ORDER-HEAD-V1";
}

/// Exact token for calls 71 and 73 (design 6.1).
pub const TOKEN_SIGN: &str = "cap:order:sign";
/// Exact token for call 74 (design 6.1).
pub const TOKEN_TIGHTEN: &str = "cap:order:tighten";
/// COM2 prefix of the signed-request line (design 6.5, 9.1).
pub const SIGNED_PREFIX: &str = "[ORDER-SIGNED] ";
