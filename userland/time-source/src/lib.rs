//! Time source for the FerrumOS order gate (docs/research/order_gate_design.md
//! section 7).
//!
//! The kernel needs a time value the untrusted host cannot push forward. A
//! drand quicknet round's BLS signature cannot exist before the round starts,
//! so a verified round is a lower bound on real time. This crate holds the
//! parts that need no pairing: the round arithmetic from genesis and period,
//! the `TimeSource` trait, and the high-water mark of accepted rounds, which
//! refuses any round below it. The BLS check itself runs in the kernel
//! (`src/beacon`) and is plugged in through [`BeaconVerifier`], so every rule
//! here is tested on the host with a stand-in verifier.
//!
//! No I/O, no `unsafe`, no allocation, no floating point; every arithmetic
//! step is checked.

#![cfg_attr(not(test), no_std)]
#![forbid(unsafe_code)]
#![deny(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    clippy::float_arithmetic,
    clippy::unreachable,
    clippy::todo,
    clippy::arithmetic_side_effects
)]

/// quicknet genesis, Unix seconds (facts F56).
pub const QUICKNET_GENESIS_S: u64 = 1_692_803_367;
/// quicknet period, seconds (F56).
pub const QUICKNET_PERIOD_S: u64 = 3;
/// quicknet chain hash (chain info `hash`).
pub const QUICKNET_CHAIN_HASH: &str = "52db9ba70e0cc0f6eaf7803dd07447a1f5477735fd3f661792ba94600c84e971";

const GENESIS_MS: u64 = QUICKNET_GENESIS_S * 1000;
const PERIOD_MS: u64 = QUICKNET_PERIOD_S * 1000;

/// Which source produced a time value. Only `Beacon` is built (7.1).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SourceKind {
    Beacon = 1,
    GuestClock = 2,
}

/// A beacon as the agent passes it in `OrderIn` (or the operator types it).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TimeInput {
    pub round: u64,
    pub sig: [u8; 48],
}

/// The kernel's own clocks. The beacon source ignores them; the guest-clock
/// alternative (7.5, not built) would use them.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct KernelNow {
    pub tick: u64,
    pub rtc_unix_s: Option<u64>,
}

/// An accepted round. `advanced` is true when it moved the high-water mark.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Accepted {
    pub round: u64,
    pub round_start_ms: u64,
    pub advanced: bool,
}

/// Why a time value was refused.
///
/// The first five are the design's (7.1). `ResourceLow` and `Internal` are
/// added by engineer C (docs/research/order_gate_engineer_c_notes.md, Q2):
/// the kernel verifier refuses to start a pairing with less than 128 KiB of
/// heap free, and that refusal must reach the caller as RESOURCE_LOW (72),
/// not as an invalid beacon.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TimeError {
    /// BLS verification failed, or the input cannot be a beacon (round 0,
    /// signature not a subgroup point). BEACON_INVALID.
    Invalid,
    /// Round below the high-water mark. BEACON_STALE.
    Stale,
    /// Guest-clock source only. CLOCK_INCONSISTENT.
    Inconsistent,
    /// Guest-clock source only. CLOCK_UNAVAILABLE.
    Unavailable,
    /// A checked operation overflowed. ARITH_OVERFLOW.
    Overflow,
    /// Not enough kernel heap to run a verification. RESOURCE_LOW.
    ResourceLow,
    /// The verifier could not run (stack not set up, re-entered). INTERNAL_ERROR.
    Internal,
}

impl TimeError {
    /// The order gate reason code (design 2.6).
    pub const fn reason_code(self) -> u16 {
        match self {
            TimeError::Invalid => 30,
            TimeError::Stale => 31,
            TimeError::Inconsistent => 32,
            TimeError::Unavailable => 33,
            TimeError::Overflow => 61,
            TimeError::Internal => 71,
            TimeError::ResourceLow => 72,
        }
    }

    /// The reason name as records spell it.
    pub const fn name(self) -> &'static str {
        match self {
            TimeError::Invalid => "BEACON_INVALID",
            TimeError::Stale => "BEACON_STALE",
            TimeError::Inconsistent => "CLOCK_INCONSISTENT",
            TimeError::Unavailable => "CLOCK_UNAVAILABLE",
            TimeError::Overflow => "ARITH_OVERFLOW",
            TimeError::Internal => "INTERNAL_ERROR",
            TimeError::ResourceLow => "RESOURCE_LOW",
        }
    }
}

/// A source of time values with a high-water mark (7.1).
pub trait TimeSource {
    fn kind(&self) -> SourceKind;
    /// Check `input` (or the guest clock), and on success move the
    /// high-water mark to the accepted round if it is higher.
    fn accept(&mut self, input: &TimeInput, now: &KernelNow) -> Result<Accepted, TimeError>;
    /// 0 before the first accepted round.
    fn high_water(&self) -> u64;
}

/// Unix milliseconds at which `round` starts: genesis + (round - 1) * period.
/// `None` for round 0 (rounds start at 1) or on overflow.
pub fn round_start_ms(round: u64) -> Option<u64> {
    round
        .checked_sub(1)?.checked_mul(PERIOD_MS)?.checked_add(GENESIS_MS)
}

/// The round current at Unix time `unix_ms`: floor((t - genesis) / period) + 1
/// (F57). `None` before genesis.
pub fn round_at(unix_ms: u64) -> Option<u64> {
    let since = unix_ms.checked_sub(GENESIS_MS)?;
    since.checked_div(PERIOD_MS)?.checked_add(1)
}

/// The high-water mark of accepted rounds (7.2): one per boot, never reset,
/// never decreasing.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct HighWater {
    mark: u64,
}

impl HighWater {
    pub const fn new() -> Self {
        Self { mark: 0 }
    }

    /// 0 before the first accepted round.
    pub const fn get(&self) -> u64 {
        self.mark
    }

    /// Refuse a round below the mark (Stale). A round equal to the mark or
    /// above it may proceed to verification.
    pub const fn check(&self, round: u64) -> Result<(), TimeError> {
        if round < self.mark {
            Err(TimeError::Stale)
        } else {
            Ok(())
        }
    }

    /// Record a verified round. Returns `Stale` (and changes nothing) for a
    /// round below the mark, so a caller that skipped `check` cannot move
    /// the mark backwards.
    pub fn advance(&mut self, round: u64) -> Result<Accepted, TimeError> {
        self.check(round)?;
        let round_start_ms = round_start_ms(round).ok_or(TimeError::Overflow)?;
        let advanced = round > self.mark;
        if advanced {
            self.mark = round;
        }
        Ok(Accepted { round, round_start_ms, advanced })
    }
}

/// The BLS part of a beacon check, supplied by the kernel. It must return
/// `Ok` only for a signature that verifies for `round` under the pinned
/// quicknet key.
pub trait BeaconVerifier {
    fn verify(&mut self, round: u64, sig: &[u8; 48]) -> Result<(), TimeError>;
}

/// The beacon time source (7.3) over any verifier: the kernel instantiates it
/// with the BLS verifier on the dedicated stack (`QuicknetBeacon`).
pub struct BeaconSource<V: BeaconVerifier> {
    verifier: V,
    mark: HighWater,
}

impl<V: BeaconVerifier> BeaconSource<V> {
    pub const fn new(verifier: V) -> Self {
        Self { verifier, mark: HighWater::new() }
    }

    pub fn verifier_mut(&mut self) -> &mut V {
        &mut self.verifier
    }
}

impl<V: BeaconVerifier> TimeSource for BeaconSource<V> {
    fn kind(&self) -> SourceKind {
        SourceKind::Beacon
    }

    /// Order of checks: round 0 and arithmetic range (Invalid, Overflow), the
    /// mark (Stale, before any pairing, so a stale round costs nothing), then
    /// the verifier; only a verified round moves the mark.
    fn accept(&mut self, input: &TimeInput, _now: &KernelNow) -> Result<Accepted, TimeError> {
        if input.round == 0 {
            return Err(TimeError::Invalid);
        }
        round_start_ms(input.round).ok_or(TimeError::Overflow)?;
        self.mark.check(input.round)?;
        self.verifier.verify(input.round, &input.sig)?;
        self.mark.advance(input.round)
    }

    fn high_water(&self) -> u64 {
        self.mark.get()
    }
}

#[cfg(test)]
mod tests;
