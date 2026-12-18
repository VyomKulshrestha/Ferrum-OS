//! Cache of the last 4 verified beacons (design 7.3, R1-19).
//!
//! Each entry is `(round, SHA-256(signature))` of a beacon that verified. A
//! hit skips the pairing; a miss verifies. Only verified pairs are inserted,
//! so the cache cannot make an invalid beacon pass: a changed signature or a
//! signature presented for another round has another key.
//!
//! A second, negative cache (review 1 T1) keeps the last 16 pairs that
//! failed, with the failure, so a repeated invalid beacon is refused without
//! another pairing. Verification is deterministic, so a remembered failure
//! can never hide a valid beacon.

use sha2::{Digest, Sha256};
use spin::Mutex;

pub const ENTRIES: usize = 4;

#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Key {
    round: u64,
    sig_hash: [u8; 32],
}

struct Cache {
    slots: [Option<Key>; ENTRIES],
    next: usize,
}

static CACHE: Mutex<Cache> = Mutex::new(Cache { slots: [None; ENTRIES], next: 0 });

pub const NEG_ENTRIES: usize = 16;

struct NegCache {
    slots: [Option<(Key, super::Error)>; NEG_ENTRIES],
    next: usize,
}

static NEG: Mutex<NegCache> = Mutex::new(NegCache { slots: [None; NEG_ENTRIES], next: 0 });

/// The remembered failure for `k`, if it failed recently.
pub fn failed(k: &Key) -> Option<super::Error> {
    NEG.lock().slots.iter().flatten().find(|(key, _)| key == k).map(|(_, e)| *e)
}

/// Remember a failed pair, replacing the oldest entry.
pub fn insert_failed(k: Key, e: super::Error) {
    let mut c = NEG.lock();
    if c.slots.iter().flatten().any(|(key, _)| *key == k) {
        return;
    }
    let i = c.next;
    c.slots[i] = Some((k, e));
    c.next = (i + 1) % NEG_ENTRIES;
}

pub fn key(round: u64, sig: &[u8; 48]) -> Key {
    let mut sig_hash = [0u8; 32];
    sig_hash.copy_from_slice(&Sha256::digest(sig));
    Key { round, sig_hash }
}

/// Callers hold interrupts off (`verify_on_stack`), so the lock is never
/// contended by an interrupt handler.
pub fn contains(k: &Key) -> bool {
    CACHE.lock().slots.iter().any(|s| s.as_ref() == Some(k))
}

/// Insert a verified pair, replacing the oldest entry.
pub fn insert(k: Key) {
    let mut c = CACHE.lock();
    if c.slots.iter().any(|s| s.as_ref() == Some(&k)) {
        return;
    }
    let i = c.next;
    c.slots[i] = Some(k);
    c.next = (i + 1) % ENTRIES;
}

/// Empty both caches (self-tests).
pub fn clear() {
    x86_64::instructions::interrupts::without_interrupts(|| {
        let mut c = CACHE.lock();
        c.slots = [None; ENTRIES];
        c.next = 0;
        let mut n = NEG.lock();
        n.slots = [None; NEG_ENTRIES];
        n.next = 0;
    });
}
