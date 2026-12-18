//! The parts of a FerrumOS signing gate that do not depend on what is
//! signed (order gate design section 1): hex, base64, calendar time, the
//! JSON subset reader and JCS writer, the record chain and its signed head,
//! the nonce table, rate windows, the service state, the exact capability
//! test, the status values and the [`ActionType`] trait each kind of action
//! implements. `ledger-core` (XRPL Payment) re-exports these at its old
//! paths; the order gate is the second user.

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

mod action;

pub mod b64;
pub mod chain;
pub mod head;
pub mod hex;
pub mod json;
pub mod nonce;
pub mod rate;
pub mod time;

/// System-call status values (design 1.2 `status`).
pub mod status {
    pub use crate::action::{
        ReasonCode, STATUS_INVALID_ARGUMENT, STATUS_OK, STATUS_PERMISSION_DENIED, STATUS_REFUSED,
    };
}

/// Service state (design 1.2 `service`).
pub mod service {
    pub use crate::action::Service;
}

/// Exact capability test (design 1.2 `cap`).
pub mod cap {
    pub use crate::action::holds_exact;
}

pub use action::{ActionType, ReasonCode};
pub use chain::{Chain, RecordBody, Sealed};
