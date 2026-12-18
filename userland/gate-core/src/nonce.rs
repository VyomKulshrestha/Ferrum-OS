//! The nonce table of the two-step (request, then present) path: 64 pending
//! entries, at most 16 per pid, a window measured in kernel ticks the
//! caller passes in, and a ring of the last 1,024 consumed nonces. The entry
//! type is the action type's own (it keeps the validated action); the table
//! only reads its nonce, owner and creation tick through [`Pending`].
//!
//! Errors are [`NonceError`]; each action type maps them to its own reason
//! codes.

use alloc::collections::VecDeque;
use alloc::vec::Vec;

/// Nonce length in bytes.
pub const NONCE_LEN: usize = 16;
/// Pending entries in total.
pub const MAX_PENDING: usize = 64;
/// Pending entries per pid.
pub const MAX_PENDING_PER_PID: usize = 16;
/// Consumed nonces remembered.
pub const SPENT_RING: usize = 1024;

/// What the table needs from one pending entry.
pub trait Pending {
    /// The nonce.
    fn nonce(&self) -> &[u8; NONCE_LEN];
    /// Owner pid.
    fn pid(&self) -> u64;
    /// Kernel tick at which the entry was created.
    fn created_tick(&self) -> u64;
}

/// Why the table refused.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NonceError {
    /// 64 entries in total, or 16 for this pid.
    TableFull,
    /// The new nonce is already pending or spent (a random source that
    /// repeats itself is treated as failed).
    Repeated,
    /// Never issued, or forgotten.
    Unknown,
    /// Already presented.
    Spent,
    /// Pending, but for another pid.
    NotOwned,
    /// Past the window.
    Expired,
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
pub struct NonceTable<E> {
    pending: Vec<E>,
    spent: VecDeque<([u8; NONCE_LEN], SpentState)>,
    window_ticks: u64,
}

impl<E: Pending> NonceTable<E> {
    /// An empty table whose window is `window_ticks` kernel ticks.
    pub fn new(window_ticks: u64) -> NonceTable<E> {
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
        self.pending.iter().filter(|e| e.pid() == pid).count()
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
    /// `expired`.
    pub fn sweep(&mut self, now: u64) {
        let mut i = 0;
        while let Some(e) = self.pending.get(i) {
            if self.is_expired(e.created_tick(), now) {
                let e = self.pending.remove(i);
                self.push_spent(*e.nonce(), SpentState::Expired);
            } else {
                i = i.saturating_add(1);
            }
        }
    }

    /// [`NonceError::TableFull`] if the table holds 64 entries or `pid`
    /// holds 16.
    pub fn check_room(&self, pid: u64) -> Result<(), NonceError> {
        if self.pending.len() >= MAX_PENDING || self.pending_for(pid) >= MAX_PENDING_PER_PID {
            return Err(NonceError::TableFull);
        }
        Ok(())
    }

    /// Add an entry. Refuses with `TableFull` when there is no room, and
    /// with `Repeated` if the nonce is already pending or spent.
    pub fn insert(&mut self, entry: E) -> Result<(), NonceError> {
        self.check_room(entry.pid())?;
        let n = *entry.nonce();
        if self.pending.iter().any(|e| *e.nonce() == n) || self.spent.iter().any(|(s, _)| *s == n) {
            return Err(NonceError::Repeated);
        }
        self.pending.push(entry);
        Ok(())
    }

    /// Look up a presented nonce for `pid`. On success the entry is
    /// removed, recorded as `used`, and returned. A pending entry of another
    /// pid stays pending (`NotOwned`).
    pub fn take(&mut self, pid: u64, nonce: &[u8; NONCE_LEN], now: u64) -> Result<E, NonceError> {
        if let Some(pos) = self.pending.iter().position(|e| e.nonce() == nonce) {
            let (owner, created) = match self.pending.get(pos) {
                Some(e) => (e.pid(), e.created_tick()),
                None => return Err(NonceError::Unknown),
            };
            if owner != pid {
                return Err(NonceError::NotOwned);
            }
            let e = self.pending.remove(pos);
            if self.is_expired(created, now) {
                self.push_spent(*e.nonce(), SpentState::Expired);
                return Err(NonceError::Expired);
            }
            self.push_spent(*e.nonce(), SpentState::Used);
            return Ok(e);
        }
        match self.spent.iter().rev().find(|(n, _)| n == nonce) {
            Some((_, SpentState::Used)) => Err(NonceError::Spent),
            Some((_, SpentState::Expired)) => Err(NonceError::Expired),
            None => Err(NonceError::Unknown),
        }
    }

    /// Drop every pending entry of `pid` (the process exited: order gate
    /// design 6.3, revision 4). Each dropped nonce goes to the spent ring as
    /// `expired`, so it can never be issued or taken again. Returns how many
    /// were dropped.
    pub fn drop_pid(&mut self, pid: u64) -> usize {
        let mut n = 0usize;
        let mut i = 0;
        while let Some(e) = self.pending.get(i) {
            if e.pid() == pid {
                let e = self.pending.remove(i);
                self.push_spent(*e.nonce(), SpentState::Expired);
                n = n.saturating_add(1);
            } else {
                i = i.saturating_add(1);
            }
        }
        n
    }

    /// Drop every pending entry. Those nonces become unknown; the spent
    /// ring is kept.
    pub fn clear_pending(&mut self) {
        self.pending.clear();
    }
}
