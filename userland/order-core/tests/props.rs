//! Property-style tests with a fixed-seed generator: no sequence of
//! accepted requests passes a limit, and no input makes arithmetic wrap or
//! the core panic.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::type_complexity,
    clippy::field_reassign_with_default,
    clippy::explicit_counter_loop
)]

mod common;

use std::collections::HashMap;

use common::*;
use order_core::abi::{Limits, RawOrderIn, SpawnIn, TightenIn};
use order_core::num::{fmt_fixed, in_collar, notional};
use order_core::reason::Reason;

#[derive(Default, Clone)]
struct Level {
    buy: u128,
    sell: u64,
    n: u64,
}

fn random_limits(rng: &mut Rng) -> Limits {
    Limits {
        q_ord: 1 + rng.below(80),
        v_ord: rng.below(400_000_000),
        k_max: rng.below(1_000_000_000),
        s_max: rng.below(400),
        collar_bps: rng.below(2_501) as u32,
        // Mostly open rates so the signing path is reached often.
        orders_per_round: u32::from(rng.below(6) != 0),
        msgs_per_round: if rng.below(6) == 0 {
            rng.below(2) as u32
        } else {
            2
        },
        throttle: rng.below(30) as u32,
    }
}

/// Random sessions with children, tightening, cancels and reenables. A
/// model replays every SIGNED decision and checks it against the limits in
/// force at that moment.
#[test]
fn no_sequence_of_accepted_requests_passes_a_limit() {
    let mut rng = Rng(0x9e37_79b9_7f4a_7c15);
    let mut total_signed = 0u64;
    for _session in 0..200 {
        let limits = random_limits(&mut rng);
        let mut b = test_book();
        b.set_allowed(&ctx(0), order_core::num::Symbol::BtcUsdt, true)
            .unwrap();
        let mut p = draft_params("p", limits);
        p.unit = 15;
        if b.session_open(&ctx(0), &p).is_err() {
            continue;
        }
        b.root_grant(10).unwrap();
        b.bind_caution(30).unwrap();
        let sid = b.session().unwrap().id;
        let mut pids = vec![10u64];
        let mut next_pid = 11u64;
        let mut levels: HashMap<u64, Level> = HashMap::new();
        let mut session = Level::default();
        let mut per_round: HashMap<u64, (u32, u32)> = HashMap::new();
        let mut c = TestClock::default();
        let mut round = 1000u64;
        for _step in 0..120 {
            if rng.below(3) == 0 {
                round += 1 + rng.below(2);
            }
            match rng.below(10) {
                0 => {
                    // Spawn a child of a random pid with random limits.
                    let parent = pids[rng.below(pids.len() as u64) as usize];
                    let l = random_limits(&mut rng);
                    let bytes = SpawnIn {
                        program: 1,
                        limits: l,
                        role: *b"child\0\0\0\0\0\0\0\0\0\0\0",
                    }
                    .encode();
                    if let Ok(plan) = b.spawn_check(&ctx(parent), &sign_caps(), &bytes, false) {
                        let eff = b.effective_limits(parent).unwrap();
                        assert!(l.all_le(&eff), "granted wider than the parent");
                        let d = b.spawn_commit(&ctx(next_pid), &plan, next_pid);
                        assert_eq!(d.reason, Reason::Granted);
                        pids.push(next_pid);
                        next_pid += 1;
                    }
                }
                1 => {
                    // Tighten with random values; must never loosen.
                    let before = b.session().unwrap().limits;
                    let t = TightenIn {
                        mask: rng.below(256) as u32,
                        session_id: sid,
                        limits: random_limits(&mut rng),
                    };
                    let d = b.tighten_call(&ctx(30), &tighten_caps(), &t.encode(), false);
                    let after = b.session().unwrap().limits;
                    assert!(after.all_le(&before));
                    if d.reason == Reason::TightenLoosens {
                        assert_eq!(after, before);
                    }
                }
                2 => {
                    let seq = rng.below(40);
                    let pid = pids[rng.below(pids.len() as u64) as usize];
                    let d = call(&mut b, &mut c, pid, &cancel_raw(seq, round));
                    if d.reason == Reason::Signed {
                        let e = per_round.entry(round).or_default();
                        e.1 += 1;
                        let eff = b.effective_limits(pid).unwrap();
                        assert!(e.1 <= eff.msgs_per_round);
                        assert!(e.1 <= 2);
                    }
                }
                3 => {
                    let _ = b.session_reenable(&ctx(0));
                    if b.session().unwrap().orders_signed == 0 {
                        session.n = 0;
                        for l in levels.values_mut() {
                            l.n = 0;
                        }
                    }
                }
                _ => {
                    let pid = pids[rng.below(pids.len() as u64) as usize];
                    let side = 1 + rng.below(2) as u32;
                    let qty = 1 + rng.below(90);
                    let p_ref = p.p_ref;
                    let price = p_ref - p_ref / 20 - 50 + rng.below(p_ref / 10 + 100);
                    // Limits before the call, for the model.
                    let eff = b.effective_limits(pid).unwrap();
                    let s_lim = b.session().unwrap().limits;
                    let path: Vec<(u64, Limits)> = {
                        let mut v = vec![];
                        let mut cur = pid;
                        while let Some(g) = b.grants().iter().find(|g| g.pid == cur) {
                            v.push((g.pid, g.limits));
                            if g.parent_pid == 0 {
                                break;
                            }
                            cur = g.parent_pid;
                        }
                        v
                    };
                    let d = call(
                        &mut b,
                        &mut c,
                        pid,
                        &new_raw(side, 1 + rng.below(2) as u32, qty, price, round),
                    );
                    if d.reason != Reason::Signed {
                        continue;
                    }
                    total_signed += 1;
                    let n = notional(qty, price);
                    assert!(qty <= eff.q_ord);
                    assert!(n <= u128::from(eff.v_ord));
                    assert!(in_collar(price, p_ref, eff.collar_bps));
                    let e = per_round.entry(round).or_default();
                    e.0 += 1;
                    e.1 += 1;
                    assert!(e.0 <= eff.orders_per_round && e.0 <= 1);
                    assert!(e.1 <= eff.msgs_per_round && e.1 <= 2);
                    let charge = |l: &mut Level, lim: &Limits| {
                        if side == 1 {
                            l.buy += n;
                            assert!(l.buy <= u128::from(lim.k_max));
                        } else {
                            l.sell += qty;
                            assert!(l.sell <= lim.s_max);
                        }
                        assert!(l.n < u64::from(lim.throttle), "throttle compared with >=");
                        l.n += 1;
                    };
                    charge(&mut session, &s_lim);
                    for (gp, gl) in &path {
                        charge(levels.entry(*gp).or_default(), gl);
                    }
                    let s = b.session().unwrap();
                    assert_eq!(s.buy_notional, session.buy);
                    assert_eq!(s.sell_qty, session.sell);
                }
            }
        }
    }
    assert!(
        total_signed > 200,
        "the generator must reach the signing path ({total_signed})"
    );
}

/// Random bytes and random extreme field values: the core never panics,
/// and whatever it signs is inside every range.
#[test]
fn no_input_makes_arithmetic_wrap() {
    let mut rng = Rng(0x1234_5678_9abc_def1);
    let mut l = draft_limits();
    l.k_max = u64::MAX;
    l.s_max = u64::MAX;
    l.q_ord = u64::MAX;
    l.v_ord = u64::MAX;
    l.collar_bps = 2_000;
    l.throttle = 200;
    let mut b = ready(l);
    let mut c = TestClock::default();
    let extremes = [
        0u64,
        1,
        2,
        99,
        100_000_000,
        100_000_001,
        900_000_000,
        900_000_001,
        u64::MAX / 2,
        u64::MAX - 1,
        u64::MAX,
    ];
    let mut round = 1u64;
    for i in 0..4000 {
        let mut raw = if i % 4 == 0 {
            let mut bytes = [0u8; 176];
            for x in bytes.iter_mut() {
                *x = rng.next() as u8;
            }
            RawOrderIn::parse(&bytes).unwrap()
        } else {
            new_raw(
                1 + rng.below(2) as u32,
                1 + rng.below(2) as u32,
                extremes[rng.below(11) as usize],
                extremes[rng.below(11) as usize],
                round,
            )
        };
        if i % 7 == 0 {
            raw.beacon_round = extremes[rng.below(11) as usize];
        }
        round += 1;
        let d = call(&mut b, &mut c, 10, &raw);
        if d.reason == Reason::Signed {
            assert!(raw.quantity >= 1 && raw.quantity <= 900_000_000);
            assert!(raw.price >= 1 && raw.price <= 100_000_000);
            assert!(d.signed.unwrap().signed_request.len() <= 1536);
        }
        if b.session().unwrap().orders_signed >= 200 {
            b.session_reenable(&ctx(0)).unwrap();
        }
    }
    // Pure functions at the edges.
    for v in extremes {
        for d in 0..=19u8 {
            let s = fmt_fixed(v, d).unwrap();
            let digits: String = s.chars().filter(|c| *c != '.').collect();
            assert_eq!(
                digits.trim_start_matches('0'),
                v.to_string().trim_start_matches('0')
            );
        }
        assert!(fmt_fixed(v, 20).is_none());
        for p in extremes {
            let _ = in_collar(v, p, u32::MAX);
            let _ = in_collar(v, p, 0);
            assert_eq!(notional(v, p), u128::from(v) * u128::from(p));
        }
    }
}

/// Spawn and tighten inputs of random bytes never panic.
#[test]
fn random_spawn_and_tighten_bytes() {
    let mut rng = Rng(42);
    let mut b = ready(draft_limits());
    b.bind_caution(30).unwrap();
    for _ in 0..3000 {
        let mut s = [0u8; 96];
        for x in s.iter_mut() {
            *x = rng.next() as u8;
        }
        if rng.below(2) == 0 {
            s[0..4].copy_from_slice(&1u32.to_le_bytes());
            s[4..16].fill(0);
            s[8] = 1;
            s[64..80].fill(0);
        }
        if let Ok(plan) = b.spawn_check(&ctx(10), &sign_caps(), &s, false) {
            b.spawn_failed(&ctx(10), &plan);
        }
        let mut t = [0u8; 80];
        for x in t.iter_mut() {
            *x = rng.next() as u8;
        }
        let before = b.session().unwrap().limits;
        let _ = b.tighten_call(&ctx(30), &tighten_caps(), &t, false);
        assert!(b.session().unwrap().limits.all_le(&before));
    }
}
