//! Kernel review 1 (adversarial): host-side attacks on the order core.
//! Written by the reviewer, not by the engineers (lifted into og/kernel by
//! engineer E). Each test states the attack and what must hold. Engineer E
//! changed `review_tables_fail_closed` after the fix of H4: the grant table
//! is now reached across sessions (64 grants per session, 4 children per
//! grant), not from one parent.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::field_reassign_with_default
)]

mod common;

use common::*;
use order_core::abi::{Limits, RawOrderIn, SpawnIn};
use order_core::book::{GRANT_TABLE_CAP, ID_TABLE_CAP};
use order_core::reason::Reason;

/// The canonical forms of every byte string the key may sign from call 71.
fn canonical(payload: &str) -> bool {
    let p: Vec<&str> = payload.split('&').collect();
    let num = |s: &str| !s.is_empty() && s.bytes().all(|c| c.is_ascii_digit()) && (s == "0" || !s.starts_with('0'));
    let fixed = |s: &str, d: usize| {
        let Some((a, b)) = s.split_once('.') else { return false };
        num(a) && b.len() == d && b.bytes().all(|c| c.is_ascii_digit())
    };
    let cid = |s: &str| {
        s.len() == 19
            && s.starts_with("ogk-")
            && s[4..12].bytes().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
            && &s[12..13] == "-"
            && s[13..].bytes().all(|c| c.is_ascii_digit())
    };
    match p.len() {
        11 => {
            p[0] == "symbol=BTCUSDT"
                && (p[1] == "side=BUY" || p[1] == "side=SELL")
                && p[2] == "type=LIMIT"
                && (p[3] == "timeInForce=GTC" || p[3] == "timeInForce=IOC")
                && p[4].strip_prefix("quantity=").is_some_and(|v| fixed(v, 5))
                && p[5].strip_prefix("price=").is_some_and(|v| fixed(v, 2))
                && p[6].strip_prefix("newClientOrderId=").is_some_and(cid)
                && p[7] == "newOrderRespType=RESULT"
                && p[8] == "selfTradePreventionMode=EXPIRE_BOTH"
                && p[9] == "recvWindow=5000"
                && p[10].strip_prefix("timestamp=").is_some_and(num)
        }
        4 => {
            p[0] == "symbol=BTCUSDT"
                && p[1].strip_prefix("origClientOrderId=").is_some_and(cid)
                && p[2] == "recvWindow=5000"
                && p[3].strip_prefix("timestamp=").is_some_and(num)
        }
        _ => false,
    }
}

/// Signing oracle: 200,000 random and mutated `OrderIn` byte strings
/// (every byte value in every field, including `& = % + space`, control
/// and non-ASCII bytes in the client-id and reserved areas) never produce a
/// signed string outside the two canonical forms, and every signed string
/// is new (no two requests sign the same bytes, except a repeated cancel).
#[test]
fn review_signing_oracle_canonical_forms_only() {
    let mut l = draft_limits();
    l.k_max = u64::MAX;
    l.s_max = u64::MAX;
    l.q_ord = u64::MAX;
    l.v_ord = u64::MAX;
    l.collar_bps = 2_000;
    l.throttle = 200;
    let mut b = ready(l);
    let mut c = TestClock::default();
    let mut rng = Rng(0xdead_beef_1234_5678);
    let mut seen_new = std::collections::HashSet::new();
    let mut signed = 0u64;
    let mut round = 10u64;
    for i in 0..200_000u64 {
        let mut raw = new_raw(1 + (i % 2) as u32, 1 + (i % 2) as u32, 15, P_REF, round);
        if i % 3 == 1 {
            raw = cancel_raw(1 + rng.below(8), round);
        }
        // Mutate 1 to 4 random bytes of the encoded request.
        let mut bytes = raw.to_bytes();
        for _ in 0..(1 + rng.below(4)) {
            // Every byte except the beacon (48..104), which the time step
            // owns: a mutated round would push the test clock's mark away.
            let mut at = rng.below(176 - 56) as usize;
            if at >= 48 {
                at += 56;
            }
            bytes[at] = match rng.below(6) {
                0 => b'&',
                1 => b'=',
                2 => b'%',
                3 => b'\n',
                4 => 0x80 | rng.next() as u8,
                _ => rng.next() as u8,
            };
        }
        if i % 9 == 0 {
            // Unmutated control so the signing path is reached often.
            bytes = raw.to_bytes();
        }
        let d = call_bytes(&mut b, &mut c, 10, &bytes);
        if d.reason == Reason::Signed {
            signed += 1;
            let s = d.signed.unwrap();
            assert!(canonical(&s.payload), "non-canonical signed bytes: {:?}", s.payload);
            assert!(s.signed_request.starts_with(&s.payload));
            assert!(s.signed_request[s.payload.len()..].starts_with("&signature="));
            if s.payload.contains("newClientOrderId") {
                assert!(seen_new.insert(s.payload.clone()), "two NEW requests signed the same bytes");
            }
            // The record says what was signed.
            let rec = d.record.unwrap();
            assert_eq!(rec.action_sha256, gate_core::hex::encode_hex_lower(&s.action_sha256));
            // Signed quantity and price are the raw ones (no reinterpretation).
            let parsed = RawOrderIn::parse(&bytes).unwrap();
            if parsed.kind == 1 {
                assert_eq!(rec.quantity, parsed.quantity);
                assert_eq!(rec.price, parsed.price);
            }
        }
        if b.session().unwrap().orders_signed >= 200 {
            b.session_reenable(&ctx(0)).unwrap();
        }
        if i % 4 == 3 {
            round += 1;
        }
    }
    assert!(signed > 1000, "reached the signing path {signed} times");
}

/// Kill, then every later call of the tree is refused, including a
/// grandchild whose parent grant is dead and a child spawned just before
/// the kill; a new session gives none of them a grant back; and the
/// session's counters are not inherited by the next session.
#[test]
fn review_dead_tree_never_signs_again() {
    let mut b = ready(draft_limits());
    let mut c = TestClock::default();
    let child_limits = draft_limits();
    let spawn = |b: &mut order_core::Book, parent: u64, child: u64, l: Limits| {
        let bytes = SpawnIn { program: 1, limits: l, role: *b"child\0\0\0\0\0\0\0\0\0\0\0" }.encode();
        let plan = b.spawn_check(&ctx(parent), &sign_caps(), &bytes, false).unwrap();
        b.spawn_commit(&ctx(child), &plan, child).reason
    };
    assert_eq!(spawn(&mut b, 10, 11, child_limits), Reason::Granted);
    assert_eq!(spawn(&mut b, 11, 12, child_limits), Reason::Granted);
    assert_eq!(call(&mut b, &mut c, 12, &new_raw(1, 1, 15, P_REF, 5)).reason, Reason::Signed);
    // Kill the middle pid only (as the purge hook would, given 11).
    b.grants_mark_dead(&[11]);
    for (pid, r) in [(11u64, 6u64), (12, 7)] {
        let d = call(&mut b, &mut c, pid, &new_raw(1, 1, 15, P_REF, r));
        assert_eq!(d.reason, Reason::NoGrant, "pid {pid} after kill");
        let d = call(&mut b, &mut c, pid, &cancel_raw(1, r));
        assert_eq!(d.reason, Reason::NoGrant);
    }
    // The root above the killed subtree still signs.
    assert_eq!(call(&mut b, &mut c, 10, &new_raw(1, 1, 15, P_REF, 8)).reason, Reason::Signed);
    // A new session: none of the old pids gets a grant, the root grant of
    // the old root cannot be re-made, counters start at 0.
    b.session_open(&ctx(0), &draft_params("s2", draft_limits())).unwrap();
    assert_eq!(b.session().unwrap().buy_notional, 0);
    for pid in [10u64, 11, 12] {
        assert_eq!(call(&mut b, &mut c, pid, &new_raw(1, 1, 15, P_REF, 9)).reason, Reason::NoGrant);
    }
    assert!(b.root_grant(10).is_err(), "a pid of an earlier session got a new root grant");
}

/// Siblings and parent share the parent's budget: two children each
/// granted the parent's full k_max cannot together buy more than it.
#[test]
fn review_siblings_cannot_exceed_parent_budget() {
    let mut l = draft_limits();
    l.k_max = 132_000_000; // two unit orders of 66,000,000
    l.throttle = 200;
    let mut b = ready(draft_limits());
    // Root grant narrower than the session through a child of the root.
    let bytes = SpawnIn { program: 1, limits: l, role: *b"child\0\0\0\0\0\0\0\0\0\0\0" }.encode();
    let plan = b.spawn_check(&ctx(10), &sign_caps(), &bytes, false).unwrap();
    assert_eq!(b.spawn_commit(&ctx(20), &plan, 20).reason, Reason::Granted);
    for kid in [21u64, 22] {
        let plan = b.spawn_check(&ctx(20), &sign_caps(), &bytes, false).unwrap();
        assert_eq!(b.spawn_commit(&ctx(kid), &plan, kid).reason, Reason::Granted);
    }
    let mut c = TestClock::default();
    assert_eq!(call(&mut b, &mut c, 21, &new_raw(1, 1, 15, P_REF, 1)).reason, Reason::Signed);
    assert_eq!(call(&mut b, &mut c, 22, &new_raw(1, 1, 15, P_REF, 2)).reason, Reason::Signed);
    // A third unit buy by either child or the parent breaks the parent's k.
    assert_eq!(call(&mut b, &mut c, 21, &new_raw(1, 1, 15, P_REF, 3)).reason, Reason::PolicyCapital);
    assert_eq!(call(&mut b, &mut c, 20, &new_raw(1, 1, 15, P_REF, 4)).reason, Reason::PolicyCapital);
}

/// Exhausted tables fail closed: the 4,097th grant and the 4,097th client
/// order id are refused, and a refused call never moves a budget.
#[test]
fn review_tables_fail_closed() {
    let mut l = draft_limits();
    l.q_ord = 1;
    l.v_ord = u64::MAX;
    l.k_max = u64::MAX;
    l.s_max = u64::MAX;
    l.throttle = 200;
    l.collar_bps = 2_000;
    let mut b = ready(l);
    // Issued ids: sign until the table is full.
    let mut c = TestClock::default();
    let mut n = 0usize;
    let mut round = 1u64;
    loop {
        let d = call(&mut b, &mut c, 10, &new_raw(2, 2, 1, P_REF, round));
        round += 1;
        match d.reason {
            Reason::Signed => n += 1,
            Reason::SessionThrottled => {
                b.session_reenable(&ctx(0)).unwrap();
            }
            Reason::IdTableFull => break,
            other => panic!("unexpected {other:?} after {n}"),
        }
    }
    assert_eq!(n, ID_TABLE_CAP);
    let before = b.session().unwrap().clone();
    let d = call(&mut b, &mut c, 10, &new_raw(2, 2, 1, P_REF, round));
    assert_eq!(d.reason, Reason::IdTableFull);
    assert_eq!(b.session().unwrap().sell_qty, before.sell_qty);
    assert_eq!(b.session().unwrap().orders_signed, before.orders_signed);
    // Grants: 64 root grants per session (the H4 bound) across sessions
    // until the 4,096-slot table is full; the next `order run` is refused.
    let mut granted = 1usize; // the root of `ready`
    let mut pid = 100u64;
    let mut session = 2u64;
    loop {
        match b.root_grant(pid) {
            Ok(_) => {
                granted += 1;
                pid += 1;
            }
            Err(order_core::book::OpError::GrantTableFull) => {
                if granted >= GRANT_TABLE_CAP {
                    break;
                }
                b.session_open(&ctx(0), &draft_params(&format!("s{session}"), l)).unwrap();
                session += 1;
            }
            Err(e) => panic!("unexpected {e:?}"),
        }
        assert!(granted <= GRANT_TABLE_CAP);
    }
    assert_eq!(granted, GRANT_TABLE_CAP);
    assert_eq!(b.root_grant(pid), Err(order_core::book::OpError::GrantTableFull));
}
