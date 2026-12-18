//! XRPL Payment construction, canonical serialization and Ed25519 signing.
//!
//! This crate is the pure part of the FerrumOS ledger gate. It turns a plain
//! XRP-to-XRP `Payment` into the exact bytes XRPL signs, signs them with an
//! Ed25519 key, and returns the signed transaction blob and its transaction
//! id. It has no I/O, no floating point and no `unsafe`, and every public
//! function returns an [`Error`] instead of panicking.
//!
//! Byte layouts follow the XRPL binary format documentation and xrpl-py
//! 5.2.1; `tests/vectors.rs` checks every output against vectors produced by
//! xrpl-py (see `vectors/`).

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

mod address;
mod error;
mod hex;
mod payment;

pub mod abi;
pub mod b64;
pub mod chain;
pub mod gate;
pub mod json;
pub mod nonce;
pub mod policy;
pub mod reason;
pub mod record;
pub mod time;
pub mod verdict;

pub use gate::{Caller, Clock, Decision, Gate, GateConfig, GateError, OpError, OperatorOutcome};
pub use policy::{Arm, SignerChoice};
pub use reason::Reason;
pub use verdict::{SignerKey, RELICTEK_SIGNER};

pub use address::{
    account_id_from_ed25519_public_key, account_id_from_public_key, AccountId, ACCOUNT_ID_LEN,
    ADDRESS_MAX_LEN, ADDRESS_MIN_LEN, XRPL_ALPHABET,
};
pub use error::Error;
pub use hex::{decode_hex, encode_hex_lower, encode_hex_upper};
pub use payment::{
    ed25519_public_key_from_secret, ed25519_secret_from_entropy, Payment, SignedPayment,
    HASH_PREFIX_TRANSACTION_ID, HASH_PREFIX_TRANSACTION_SIGN, MAX_DROPS, NETWORK_ID_MAX_OMITTED,
    TF_FULLY_CANONICAL_SIG,
};

/// The XRPL Payment as one action type of the shared gate layer
/// (`gate-core`, order gate design 1). The record schema, reason codes,
/// prefixes and head tag are this crate's, unchanged.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct XrplPayment;

impl gate_core::ActionType for XrplPayment {
    type Reason = Reason;
    type Record = record::RecordFields;
    const SIGN_TOKEN: &'static str = "cap:ledger:sign";
    const POLICY_PREFIX: &'static str = record::POLICY_PREFIX;
    const HEAD_PREFIX: &'static str = record::HEAD_PREFIX;
    const HEAD_TAG: &'static str = record::HEAD_TAG;
}
