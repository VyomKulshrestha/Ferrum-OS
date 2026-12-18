//! The nonce table of design section 5: 64 pending entries, at most 16 per
//! pid, a window measured in kernel ticks the caller passes in, and a ring of
//! the last 1024 consumed nonces. The table itself is `gate-core`'s
//! `NonceTable<PendingEntry>`; this module keeps the XRPL entry and maps the
//! table's errors to this crate's reason codes.

use alloc::vec::Vec;

use gate_core::nonce::{NonceError, Pending};

pub use gate_core::nonce::{SpentState, MAX_PENDING, MAX_PENDING_PER_PID, NONCE_LEN, SPENT_RING};

use crate::{Payment, Reason};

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

impl Pending for PendingEntry {
    fn nonce(&self) -> &[u8; NONCE_LEN] {
        &self.nonce
    }

    fn pid(&self) -> u64 {
        self.pid
    }

    fn created_tick(&self) -> u64 {
        self.created_tick
    }
}

fn reason(e: NonceError) -> Reason {
    match e {
        NonceError::TableFull => Reason::NonceTableFull,
        NonceError::Repeated => Reason::RngFailure,
        NonceError::Unknown => Reason::NonceUnknown,
        NonceError::Spent => Reason::NonceSpent,
        NonceError::NotOwned => Reason::NonceNotOwned,
        NonceError::Expired => Reason::NonceExpired,
    }
}

/// The pending table and the spent ring.
#[derive(Clone, Debug)]
pub struct NonceTable(gate_core::nonce::NonceTable<PendingEntry>);

impl NonceTable {
    /// An empty table whose window is `window_ticks` kernel ticks (60,000
    /// at 1 ms per tick).
    pub fn new(window_ticks: u64) -> NonceTable {
        NonceTable(gate_core::nonce::NonceTable::new(window_ticks))
    }

    /// The window in ticks.
    pub fn window_ticks(&self) -> u64 {
        self.0.window_ticks()
    }

    /// Number of pending entries.
    pub fn pending_count(&self) -> usize {
        self.0.pending_count()
    }

    /// Number of pending entries owned by `pid`.
    pub fn pending_for(&self, pid: u64) -> usize {
        self.0.pending_for(pid)
    }

    /// Whether an entry created at `created` is past the window at `now`.
    /// An entry is valid for ages 0 to `window_ticks - 1`; at exactly
    /// `window_ticks` it has expired. A creation tick later than `now`
    /// (impossible with a monotonic clock) counts as expired.
    pub fn is_expired(&self, created: u64, now: u64) -> bool {
        self.0.is_expired(created, now)
    }

    /// Drop every pending entry of `pid`, which has exited (order gate
    /// design 6.3, revision 4); the nonces go to the spent ring as
    /// `expired`. Returns how many were dropped.
    pub fn drop_pid(&mut self, pid: u64) -> usize {
        self.0.drop_pid(pid)
    }

    /// Move every pending entry past the window to the spent ring as
    /// `expired`. Every call to 68 or 69 does this first.
    pub fn sweep(&mut self, now: u64) {
        self.0.sweep(now)
    }

    /// `NONCE_TABLE_FULL` if the table holds 64 entries or `pid` holds 16.
    pub fn check_room(&self, pid: u64) -> Result<(), Reason> {
        self.0.check_room(pid).map_err(reason)
    }

    /// Add an entry. Refuses with `NONCE_TABLE_FULL` when there is no room,
    /// and with `RNG_FAILURE` if the nonce is already pending or spent (a
    /// random source that repeats itself is treated as failed).
    pub fn insert(&mut self, entry: PendingEntry) -> Result<(), Reason> {
        self.0.insert(entry).map_err(reason)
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
        self.0.take(pid, nonce, now).map_err(reason)
    }

    /// Drop every pending entry (arm or signer change). Those nonces become
    /// unknown; the spent ring is kept.
    pub fn clear_pending(&mut self) {
        self.0.clear_pending()
    }
}
