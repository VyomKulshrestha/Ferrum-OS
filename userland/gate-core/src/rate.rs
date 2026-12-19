//! Rate limits (order gate design 1.2): the tick window the XRPL gate uses
//! (unchanged logic of `ledger-core` `RateWindow`), and the per-round
//! counters of design 5.4.

use alloc::vec::Vec;

/// Most ticks a [`TickWindow`] holds.
pub const MAX_TICKS: usize = 256;

/// A sliding window over the decision ticks of accepted requests, at most
/// [`MAX_TICKS`].
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct TickWindow {
    ticks: Vec<u64>,
}

impl TickWindow {
    /// An empty window.
    pub fn new() -> TickWindow {
        TickWindow { ticks: Vec::new() }
    }

    /// Forget every tick.
    pub fn clear(&mut self) {
        self.ticks.clear();
    }

    fn in_window(now: u64, t: u64, window_ticks: u64) -> bool {
        // A tick exactly `window_ticks` old still counts, and a tick from
        // the future (never produced by a monotonic clock) counts too: both
        // readings refuse more.
        now.saturating_sub(t) <= window_ticks
    }

    /// Number of accepted requests within `window_ticks` of `now`.
    pub fn count(&self, now: u64, window_ticks: u64) -> usize {
        self.ticks
            .iter()
            .filter(|&&t| Self::in_window(now, t, window_ticks))
            .count()
    }

    /// Whether one more request may be accepted: refuses when the count
    /// already equals `rate` (and always when `rate` is 0).
    pub fn allows(&self, now: u64, window_ticks: u64, rate: u32) -> bool {
        self.count(now, window_ticks) < rate as usize
    }

    /// Remember an accepted request. Ticks outside the window are dropped
    /// first; the window never holds more than [`MAX_TICKS`].
    pub fn record(&mut self, now: u64, window_ticks: u64) {
        self.ticks
            .retain(|&t| Self::in_window(now, t, window_ticks));
        if self.ticks.len() >= MAX_TICKS {
            self.ticks.remove(0);
        }
        self.ticks.push(now);
    }
}

/// Counters per round of the time source (design 5.4). `round` is the
/// high-water mark: a newer round resets both counters, the same round
/// keeps them. The caller refuses an older round before it gets here.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct RoundCounter {
    /// The highest round accepted so far.
    pub round: u64,
    /// New orders counted in `round`.
    pub orders: u32,
    /// Messages counted in `round`.
    pub msgs: u32,
}

impl RoundCounter {
    /// Move to `round` if it is newer than the high-water mark (counters
    /// reset); keep the counters for the same round. Returns `false`, and
    /// changes nothing, for a round below the mark.
    pub fn advance(&mut self, round: u64) -> bool {
        if round > self.round {
            *self = RoundCounter {
                round,
                orders: 0,
                msgs: 0,
            };
            true
        } else {
            round == self.round
        }
    }
}
