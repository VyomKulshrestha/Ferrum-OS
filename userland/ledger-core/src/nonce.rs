//! The nonce table of design section 5: 64 pending entries, at most 16 per
//! pid, a window measured in kernel ticks the caller passes in, and a ring of
//! the last 1024 consumed nonces.

use alloc::collections::VecDeque;
use alloc::vec::Vec;

use crate::{Payment, Reason};

/// Nonce length in bytes.
pub const NONCE_LEN: usize = 16;
/// Pending entries in total.
pub const MAX_PENDING: usize = 64;
/// Pending entries per pid.
pub const MAX_PENDING_PER_PID: usize = 16;
/// Consumed nonces remembered.
pub const SPENT_RING: usize = 1024;
/// The window, in milliseconds (design 5: 60 s).
pub const WINDOW_MS: u64 = 60_000;

/// One issued, not yet presented nonce.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PendingEntry {
    /// The nonce.
    pub nonce: [u8; NONCE_LEN],
    /// Owner pid.
    pub pid: u64,
    /// `decision_tick` of the request that issued it.
    pub created_tick: u64,
    /// Record seq of that request.
    pub request_seq: u64,
    /// The validated payment, signed as stored if the verdict allows.
    pub payment: Payment,
    /// Its 120 signing bytes.
    pub signing_bytes: Vec<u8>,
    /// SHA-256 of the signing bytes.
    pub payment_hash: [u8; 32],
}

/// Final state of a consumed nonce.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SpentState {
    /// Presented by its owner.
    Used,
    /// Swept after the window.
    Expired,
}

/// The pending table and the spent ring.
#[derive(Clone, Debug)]
pub struct NonceTable {
    pending: Vec<PendingEntry>,
    spent: VecDeque<([u8; NONCE_LEN], SpentState)>,
    window_ticks: u64,
}

impl NonceTable {
    /// An empty table whose window is `window_ticks` kernel ticks (60,000
    /// at 1 ms per tick).
    pub fn new(window_ticks: u64) -> NonceTable {
        NonceTable {
            pending: Vec::new(),
            spent: VecDeque::new(),
            window_ticks,
        }
    }

    /// The window in ticks.
    pub fn window_ticks(&self) -> u64 {
        self.window_ticks
    }

    /// Number of pending entries.
    pub fn pending_count(&self) -> usize {
        self.pending.len()
    }

    /// Number of pending entries owned by `pid`.
    pub fn pending_for(&self, pid: u64) -> usize {
        self.pending.iter().filter(|e| e.pid == pid).count()
    }

    /// Whether an entry created at `created` is past the window at `now`.
    /// An entry is valid for ages 0 to `window_ticks - 1`; at exactly
    /// `window_ticks` it has expired. A creation tick later than `now`
    /// (impossible with a monotonic clock) counts as expired.
    pub fn is_expired(&self, created: u64, now: u64) -> bool {
        match now.checked_sub(created) {
            Some(age) => age >= self.window_ticks,
            None => true,
        }
    }

    fn push_spent(&mut self, nonce: [u8; NONCE_LEN], state: SpentState) {
        if self.spent.len() >= SPENT_RING {
            self.spent.pop_front();
        }
        self.spent.push_back((nonce, state));
    }

    /// Move every pending entry past the window to the spent ring as
    /// `expired`. Every call to 68 or 69 does this first.
    pub fn sweep(&mut self, now: u64) {
        let mut i = 0;
        while let Some(e) = self.pending.get(i) {
            if self.is_expired(e.created_tick, now) {
                let e = self.pending.remove(i);
                self.push_spent(e.nonce, SpentState::Expired);
            } else {
                i = i.saturating_add(1);
            }
        }
    }

    /// `NONCE_TABLE_FULL` if the table holds 64 entries or `pid` holds 16.
    pub fn check_room(&self, pid: u64) -> Result<(), Reason> {
        if self.pending.len() >= MAX_PENDING || self.pending_for(pid) >= MAX_PENDING_PER_PID {
            return Err(Reason::NonceTableFull);
        }
        Ok(())
    }

    /// Add an entry. Refuses with `NONCE_TABLE_FULL` when there is no room,
    /// and with `RNG_FAILURE` if the nonce is already pending or spent (a
    /// random source that repeats itself is treated as failed).
    pub fn insert(&mut self, entry: PendingEntry) -> Result<(), Reason> {
        self.check_room(entry.pid)?;
        if self.pending.iter().any(|e| e.nonce == entry.nonce)
            || self.spent.iter().any(|(n, _)| *n == entry.nonce)
        {
            return Err(Reason::RngFailure);
        }
        self.pending.push(entry);
        Ok(())
    }

    /// Look up a presented nonce for `pid` (6.2 check 5). On success the
    /// entry is removed, recorded as `used`, and returned. A pending entry
    /// of another pid stays pending (`NONCE_NOT_OWNED`).
    pub fn take(
        &mut self,
        pid: u64,
        nonce: &[u8; NONCE_LEN],
        now: u64,
    ) -> Result<PendingEntry, Reason> {
        if let Some(pos) = self.pending.iter().position(|e| e.nonce == *nonce) {
            let (owner, created) = match self.pending.get(pos) {
                Some(e) => (e.pid, e.created_tick),
                None => return Err(Reason::NonceUnknown),
            };
            if owner != pid {
                return Err(Reason::NonceNotOwned);
            }
            let e = self.pending.remove(pos);
            if self.is_expired(created, now) {
                self.push_spent(e.nonce, SpentState::Expired);
                return Err(Reason::NonceExpired);
            }
            self.push_spent(e.nonce, SpentState::Used);
            return Ok(e);
        }
        match self.spent.iter().rev().find(|(n, _)| n == nonce) {
            Some((_, SpentState::Used)) => Err(Reason::NonceSpent),
            Some((_, SpentState::Expired)) => Err(Reason::NonceExpired),
            None => Err(Reason::NonceUnknown),
        }
    }

    /// Drop every pending entry (arm or signer change). Those nonces become
    /// unknown; the spent ring is kept.
    pub fn clear_pending(&mut self) {
        self.pending.clear();
    }
}
