//! Nonce table and time window (design 5), with simulated ticks.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

mod common;

use common::*;
use ledger_core::nonce::{NonceTable, PendingEntry, MAX_PENDING, MAX_PENDING_PER_PID, SPENT_RING};
use ledger_core::{AccountId, Arm, Payment, Reason};

const WINDOW: u64 = 60_000;

fn entry(pid: u64, n: u32, tick: u64) -> PendingEntry {
    let mut nonce = [0u8; 16];
    nonce[..4].copy_from_slice(&n.to_le_bytes());
    nonce[15] = 1;
    PendingEntry {
        nonce,
        pid,
        created_tick: tick,
        request_seq: u64::from(n),
        payment: Payment {
            account: AccountId([1; 20]),
            destination: AccountId([2; 20]),
            amount_drops: 1,
            fee_drops: 1,
            sequence: 1,
            last_ledger_sequence: Some(1),
            flags: 0,
            network_id: None,
            signing_pub_key: [0xED; 33],
        },
        signing_bytes: vec![],
        payment_hash: [0; 32],
    }
}

#[test]
fn window_edges() {
    let mut t = NonceTable::new(WINDOW);
    t.insert(entry(1, 1, 1_000)).unwrap();
    t.insert(entry(1, 2, 1_000)).unwrap();
    // Age 59,999 ticks: still valid.
    t.sweep(1_000 + WINDOW - 1);
    assert_eq!(t.pending_count(), 2);
    assert!(t.take(1, &entry(1, 1, 0).nonce, 1_000 + WINDOW - 1).is_ok());
    // Age exactly 60,000: expired, whether found by the sweep or by take.
    assert_eq!(
        t.take(1, &entry(1, 2, 0).nonce, 1_000 + WINDOW),
        Err(Reason::NonceExpired)
    );
    let mut t = NonceTable::new(WINDOW);
    t.insert(entry(1, 3, 1_000)).unwrap();
    t.sweep(1_000 + WINDOW);
    assert_eq!(t.pending_count(), 0);
    assert_eq!(
        t.take(1, &entry(1, 3, 0).nonce, 1_000 + WINDOW),
        Err(Reason::NonceExpired)
    );
    // A creation tick in the future counts as expired.
    let mut t = NonceTable::new(WINDOW);
    t.insert(entry(1, 4, 5_000)).unwrap();
    assert_eq!(
        t.take(1, &entry(1, 4, 0).nonce, 4_999),
        Err(Reason::NonceExpired)
    );
}

#[test]
fn window_edges_through_the_gate() {
    for (age, want) in [
        (WINDOW - 1, Reason::VerdictMissing),
        (WINDOW, Reason::NonceExpired),
    ] {
        let mut g = gate_with(Arm::C);
        let i = issue(&mut g, AGENT_PID, 500, &mut Rng(0));
        let d = present(
            &mut g,
            &agent(AGENT_PID),
            &i.out.nonce,
            None,
            clock(500 + age),
        );
        assert_eq!(d.out.reason, want, "age {age}");
    }
}

#[test]
fn table_full_per_pid_and_global() {
    let mut t = NonceTable::new(WINDOW);
    for n in 0..MAX_PENDING_PER_PID as u32 {
        t.insert(entry(1, n, 0)).unwrap();
    }
    assert_eq!(t.insert(entry(1, 100, 0)), Err(Reason::NonceTableFull));
    assert_eq!(t.check_room(1), Err(Reason::NonceTableFull));
    for pid in 2..=4u64 {
        for n in 0..MAX_PENDING_PER_PID as u32 {
            t.insert(entry(pid, (pid as u32) * 100 + n, 0)).unwrap();
        }
    }
    assert_eq!(t.pending_count(), MAX_PENDING);
    assert_eq!(t.insert(entry(5, 999, 0)), Err(Reason::NonceTableFull));
    // Presenting frees a slot.
    t.take(5, &entry(5, 999, 0).nonce, 0).unwrap_err();
    t.take(2, &entry(2, 200, 0).nonce, 0).unwrap();
    t.insert(entry(5, 999, 0)).unwrap();
}

#[test]
fn table_full_through_the_gate_for_four_pids() {
    let mut g = gate_with(Arm::C);
    g.set_rate(256, 10, clock(8)).unwrap();
    let mut rng = Rng(0);
    for pid in 1..=4u64 {
        for k in 0..16u64 {
            issue(&mut g, pid, 100 + pid * 20 + k, &mut rng);
        }
    }
    let d = request(
        &mut g,
        &agent(5),
        &request_bytes(AMOUNT, FEE, 5, LLS, &d1()),
        200,
        &mut rng,
    );
    assert_eq!(d.out.reason, Reason::NonceTableFull);
    // After the window the sweep frees everything.
    let d = request(
        &mut g,
        &agent(5),
        &request_bytes(AMOUNT, FEE, 5, LLS, &d1()),
        200 + WINDOW,
        &mut rng,
    );
    assert_eq!(d.out.reason, Reason::Issued);
}

#[test]
fn second_presentation_and_wrong_owner() {
    let mut t = NonceTable::new(WINDOW);
    t.insert(entry(1, 1, 0)).unwrap();
    let n = entry(1, 1, 0).nonce;
    assert_eq!(t.take(2, &n, 1), Err(Reason::NonceNotOwned));
    assert_eq!(t.pending_count(), 1);
    assert!(t.take(1, &n, 2).is_ok());
    assert_eq!(t.take(1, &n, 3), Err(Reason::NonceSpent));
    assert_eq!(t.take(2, &n, 3), Err(Reason::NonceSpent));
    assert_eq!(t.take(1, &[9; 16], 3), Err(Reason::NonceUnknown));
    // A reused nonce value is refused at insertion.
    assert_eq!(t.insert(entry(1, 1, 4)), Err(Reason::RngFailure));
}

#[test]
fn clear_pending_forgets_and_spent_ring_is_bounded() {
    let mut t = NonceTable::new(WINDOW);
    t.insert(entry(1, 1, 0)).unwrap();
    t.clear_pending();
    assert_eq!(
        t.take(1, &entry(1, 1, 0).nonce, 1),
        Err(Reason::NonceUnknown)
    );
    let mut t = NonceTable::new(WINDOW);
    for n in 0..(SPENT_RING as u32 + 1) {
        t.insert(entry(1, n, 0)).unwrap();
        t.take(1, &entry(1, n, 0).nonce, 0).unwrap();
    }
    // The oldest fell out of the ring and is unknown again.
    assert_eq!(
        t.take(1, &entry(1, 0, 0).nonce, 0),
        Err(Reason::NonceUnknown)
    );
    assert_eq!(t.take(1, &entry(1, 1, 0).nonce, 0), Err(Reason::NonceSpent));
}
