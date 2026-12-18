//! One test or more for every rule of design 5 and 6 and every reason code
//! of design 2.6 that the core decides.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::type_complexity,
    clippy::field_reassign_with_default,
    clippy::explicit_counter_loop
)]

mod common;

use common::*;
use gate_core::chain::{check_line, Chain};
use gate_core::status::ReasonCode;
use order_core::abi::{
    encode_spawn_out, encode_tighten_out, InfoOut, Limits, OrderOut, SpawnIn, TightenIn,
    ORDER_IN_LEN,
};
use order_core::book::{
    check_session_params, ClockError, OpError, SessionParams, ID_TABLE_CAP, REFUSAL_CAP,
};
use order_core::num::Symbol;
use order_core::payload::{public_key, signed_line, Method, Path};
use order_core::reason::{OpName, Reason};
use order_core::record::OrderRecord;

const BUY: u32 = 1;
const SELL: u32 = 2;
const GTC: u32 = 1;
const IOC: u32 = 2;

fn reason(
    b: &mut order_core::Book,
    c: &mut TestClock,
    pid: u64,
    raw: &order_core::abi::RawOrderIn,
) -> Reason {
    call(b, c, pid, raw).reason
}

// ------------------------------------------------------------------ status

#[test]
fn reason_table_codes_names_and_status() {
    assert_eq!(Reason::ALL.len(), 41);
    for r in Reason::ALL {
        assert_eq!(Reason::from_code(r.code()), Some(r));
    }
    assert_eq!(Reason::CancelNotOwned.code(), 29);
    assert_eq!(Reason::CancelNotOwned.name(), "CANCEL_NOT_OWNED");
    assert_eq!(Reason::ResourceLow.code(), 72);
    assert_eq!(Reason::Signed.status(), 0);
    assert_eq!(Reason::Applied.status(), 0);
    assert_eq!(Reason::Granted.status(), 0);
    assert_eq!(Reason::CapabilityMissing.status(), -2);
    assert_eq!(Reason::BadArgument.status(), -3);
    assert_eq!(Reason::PolicyCapital.status(), -8);
    assert_eq!(Reason::from_code(23), None);
    assert_eq!(OpName::CancelAll.name(), "CANCEL_ALL");
}

// ------------------------------------------------------- service and token

#[test]
fn service_disabled_and_closed_write_no_record() {
    let mut b = ready(draft_limits());
    let mut c = TestClock::default();
    let raw = new_raw(BUY, GTC, 15, P_REF, 10);
    let d = b.sign_call(&ctx(10), &sign_caps(), &raw.to_bytes(), &mut c, None, false);
    assert_eq!(d.reason, Reason::ServiceDisabled);
    assert!(d.record.is_none());
    let s = test_secret();
    let p = test_pub();
    let d = b.sign_call(
        &ctx(10),
        &sign_caps(),
        &raw.to_bytes(),
        &mut c,
        Some((&s, &p)),
        true,
    );
    assert_eq!(d.reason, Reason::ServiceClosed);
    assert!(d.record.is_none());
    assert_eq!(c.calls, 0);
}

#[test]
fn capability_missing_is_exact_token_only() {
    let mut b = ready(draft_limits());
    let mut c = TestClock::default();
    let s = test_secret();
    let p = test_pub();
    let raw = new_raw(BUY, GTC, 15, P_REF, 10).to_bytes();
    for held in [
        vec![],
        vec!["cap:system:all".to_string()],
        vec!["cap:order:tighten".to_string()],
        vec!["cap:order:sign ".to_string()],
        vec!["cap:order:*".to_string()],
    ] {
        let d = b.sign_call(&ctx(10), &held, &raw, &mut c, Some((&s, &p)), false);
        assert_eq!(d.reason, Reason::CapabilityMissing);
        let r = d.record.unwrap();
        assert_eq!(r.decision, "refused");
        assert_eq!(r.reason_code, "CAPABILITY_MISSING");
        // Nothing decoded before the capability check.
        assert_eq!(r.quantity, 0);
        assert_eq!(r.symbol, "");
    }
    assert_eq!(c.calls, 0);
}

// ------------------------------------------------------------------ decode

#[test]
fn bad_argument_cases() {
    let mut b = ready(draft_limits());
    let mut c = TestClock::default();
    let good = new_raw(BUY, GTC, 15, P_REF, 10);
    // K13: lengths 175 and 177, and an empty copy.
    let bytes = good.to_bytes();
    assert_eq!(
        call_bytes(&mut b, &mut c, 10, &bytes[..ORDER_IN_LEN - 1]).reason,
        Reason::BadArgument
    );
    let mut long = bytes.to_vec();
    long.push(0);
    assert_eq!(
        call_bytes(&mut b, &mut c, 10, &long).reason,
        Reason::BadArgument
    );
    assert_eq!(
        call_bytes(&mut b, &mut c, 10, &[]).reason,
        Reason::BadArgument
    );
    let cases: Vec<Box<dyn Fn(&mut order_core::abi::RawOrderIn)>> = vec![
        Box::new(|r| r.version = 2),
        Box::new(|r| r.version = 0),
        Box::new(|r| r.flags = 1),
        Box::new(|r| r.reserved_30 = 1),
        Box::new(|r| r.reserved_172 = [0, 0, 1, 0]),
        Box::new(|r| r.kind = 0),
        Box::new(|r| r.kind = 3),
        Box::new(|r| r.order_type = 0),
        Box::new(|r| r.order_type = 8),
        Box::new(|r| r.time_in_force = 0),
        Box::new(|r| r.time_in_force = 4),
        Box::new(|r| r.cancel_seq = 1),
    ];
    for f in cases {
        let mut r = good;
        f(&mut r);
        assert_eq!(reason(&mut b, &mut c, 10, &r), Reason::BadArgument, "{r:?}");
    }
    // CANCEL with any NEW-only field set.
    let cases: Vec<Box<dyn Fn(&mut order_core::abi::RawOrderIn)>> = vec![
        Box::new(|r| r.side = 1),
        Box::new(|r| r.order_type = 1),
        Box::new(|r| r.time_in_force = 1),
        Box::new(|r| r.quantity = 1),
        Box::new(|r| r.price = 1),
        Box::new(|r| r.qty_scale = 5),
        Box::new(|r| r.price_scale = 2),
    ];
    for f in cases {
        let mut r = cancel_raw(1, 10);
        f(&mut r);
        assert_eq!(reason(&mut b, &mut c, 10, &r), Reason::BadArgument);
    }
    assert_eq!(c.calls, 0);
    // BAD_ARGUMENT returns -3 in rax.
    assert_eq!(Reason::BadArgument.status(), -3);
}

#[test]
fn bad_symbol_and_bad_side() {
    let mut b = ready(draft_limits());
    let mut c = TestClock::default();
    for s in [0, 3, u32::MAX] {
        let mut r = new_raw(BUY, GTC, 15, P_REF, 10);
        r.symbol = s;
        assert_eq!(reason(&mut b, &mut c, 10, &r), Reason::BadSymbol);
        let mut r = cancel_raw(1, 10);
        r.symbol = s;
        assert_eq!(reason(&mut b, &mut c, 10, &r), Reason::BadSymbol);
    }
    for s in [0, 3, 255] {
        assert_eq!(
            reason(&mut b, &mut c, 10, &new_raw(s, GTC, 15, P_REF, 10)),
            Reason::BadSide
        );
    }
}

#[test]
fn field_not_allowed_never_ignored() {
    // K9 (quote_order_qty, iceberg_qty) and K20 (own id, recvWindow, stp).
    let mut c = TestClock::default();
    let cases: Vec<Box<dyn Fn(&mut order_core::abi::RawOrderIn)>> = vec![
        Box::new(|r| r.recv_window_ms = 60_000),
        Box::new(|r| r.stp_mode = 1),
        Box::new(|r| r.quote_order_qty = 1),
        Box::new(|r| r.iceberg_qty = 1),
        Box::new(|r| r.client_order_id[0] = b'x'),
        Box::new(|r| r.client_order_id[35] = 1),
    ];
    for f in &cases {
        // A fresh book per case keeps the refusal cap out of the way.
        let mut b = ready(draft_limits());
        let mut r = new_raw(BUY, GTC, 15, P_REF, 10);
        f(&mut r);
        let d = call(&mut b, &mut c, 10, &r);
        assert_eq!(d.reason, Reason::FieldNotAllowed);
        assert!(d.record.is_some());
        let mut r = cancel_raw(1, 10);
        f(&mut r);
        assert_eq!(reason(&mut b, &mut c, 10, &r), Reason::FieldNotAllowed);
    }
}

// ------------------------------------------------------- session and grant

#[test]
fn session_none_and_no_grant() {
    let mut b = test_book();
    b.set_allowed(&ctx(0), Symbol::BtcUsdt, true).unwrap();
    let mut c = TestClock::default();
    assert_eq!(
        reason(&mut b, &mut c, 10, &new_raw(BUY, GTC, 15, P_REF, 10)),
        Reason::SessionNone
    );
    b.session_open(&ctx(0), &draft_params("s", draft_limits()))
        .unwrap();
    assert_eq!(
        reason(&mut b, &mut c, 10, &new_raw(BUY, GTC, 15, P_REF, 10)),
        Reason::NoGrant
    );
    b.root_grant(10).unwrap();
    assert_eq!(
        reason(&mut b, &mut c, 10, &new_raw(BUY, GTC, 15, P_REF, 10)),
        Reason::Signed
    );
    // Session closed: grant dead.
    b.session_close(&ctx(0)).unwrap();
    assert_eq!(
        reason(&mut b, &mut c, 10, &new_raw(BUY, GTC, 15, P_REF, 11)),
        Reason::SessionNone
    );
    b.session_open(&ctx(0), &draft_params("s2", draft_limits()))
        .unwrap();
    assert_eq!(
        reason(&mut b, &mut c, 10, &new_raw(BUY, GTC, 15, P_REF, 11)),
        Reason::NoGrant
    );
    // Revoked grant.
    b.root_grant(20).unwrap();
    b.grants_mark_dead(&[20]);
    assert_eq!(
        reason(&mut b, &mut c, 20, &new_raw(BUY, GTC, 15, P_REF, 11)),
        Reason::NoGrant
    );
    assert_eq!(c.calls, 1);
}

// ------------------------------------------------- policy checks 6 to 8

#[test]
fn policy_symbol_type_tif() {
    let mut b = test_book();
    b.session_open(&ctx(0), &draft_params("s", draft_limits()))
        .unwrap();
    b.root_grant(10).unwrap();
    let mut c = TestClock::default();
    // Empty allow list at boot.
    assert_eq!(
        reason(&mut b, &mut c, 10, &new_raw(BUY, GTC, 15, P_REF, 10)),
        Reason::PolicySymbol
    );
    b.set_allowed(&ctx(0), Symbol::BtcUsdt, true).unwrap();
    // K8: ETHUSDT known, not allowed; its filters never read.
    let mut r = new_raw(BUY, GTC, 15, P_REF, 10);
    r.symbol = 2;
    r.qty_scale = 9;
    assert_eq!(reason(&mut b, &mut c, 10, &r), Reason::PolicySymbol);
    // ETHUSDT cannot be allowed while a session is open.
    assert_eq!(
        b.set_allowed(&ctx(0), Symbol::EthUsdt, true).unwrap_err(),
        OpError::SymbolHasNoFilters
    );
    // K9: every non-LIMIT type.
    for t in 2..=7 {
        let mut r = new_raw(BUY, GTC, 15, P_REF, 10);
        r.order_type = t;
        assert_eq!(reason(&mut b, &mut c, 10, &r), Reason::PolicyOrderType);
    }
    assert_eq!(
        reason(&mut b, &mut c, 10, &new_raw(BUY, 3, 15, P_REF, 10)),
        Reason::PolicyTif
    );
    // Policy before ranges: MARKET with quantity 0 is POLICY_ORDER_TYPE.
    let mut r = new_raw(BUY, GTC, 0, P_REF, 10);
    r.order_type = 2;
    assert_eq!(reason(&mut b, &mut c, 10, &r), Reason::PolicyOrderType);
    assert_eq!(c.calls, 0);
}

#[test]
fn ranges_and_scales() {
    let mut b = ready(draft_limits());
    let mut c = TestClock::default();
    // K13.
    assert_eq!(
        reason(&mut b, &mut c, 10, &new_raw(BUY, GTC, 0, P_REF, 10)),
        Reason::BadQuantity
    );
    assert_eq!(
        reason(&mut b, &mut c, 10, &new_raw(BUY, GTC, u64::MAX, P_REF, 10)),
        Reason::BadQuantity
    );
    assert_eq!(
        reason(
            &mut b,
            &mut c,
            10,
            &new_raw(BUY, GTC, 900_000_001, P_REF, 10)
        ),
        Reason::BadQuantity
    );
    let mut r = new_raw(BUY, GTC, 15, P_REF, 10);
    r.qty_scale = 8;
    assert_eq!(reason(&mut b, &mut c, 10, &r), Reason::BadQuantity);
    assert_eq!(
        reason(&mut b, &mut c, 10, &new_raw(BUY, GTC, 15, 0, 10)),
        Reason::BadPrice
    );
    assert_eq!(
        reason(&mut b, &mut c, 10, &new_raw(BUY, GTC, 15, 100_000_001, 10)),
        Reason::BadPrice
    );
    assert_eq!(
        reason(&mut b, &mut c, 10, &new_raw(BUY, GTC, 15, u64::MAX, 10)),
        Reason::BadPrice
    );
    let mut r = new_raw(BUY, GTC, 15, P_REF, 10);
    r.price_scale = 3;
    assert_eq!(reason(&mut b, &mut c, 10, &r), Reason::BadPrice);
    assert_eq!(c.calls, 0, "ranges come before the beacon");
    // K13: max quantity with max price reaches the limits, not overflow.
    assert_eq!(
        reason(
            &mut b,
            &mut c,
            10,
            &new_raw(BUY, GTC, 900_000_000, 100_000_000, 10)
        ),
        Reason::PolicyOrderVolume
    );
}

// --------------------------------------------------------------- time

#[test]
fn time_errors_map_to_reasons() {
    let mut b = ready(draft_limits());
    for (e, r) in [
        (ClockError::Invalid, Reason::BeaconInvalid),
        (ClockError::Stale, Reason::BeaconStale),
        (ClockError::Inconsistent, Reason::ClockInconsistent),
        (ClockError::Unavailable, Reason::ClockUnavailable),
        (ClockError::Overflow, Reason::ArithOverflow),
        (ClockError::ResourceLow, Reason::ResourceLow),
        (ClockError::Internal, Reason::InternalError),
    ] {
        let mut c = TestClock {
            fail: Some(e),
            ..Default::default()
        };
        let d = call(&mut b, &mut c, 10, &new_raw(BUY, GTC, 15, P_REF, 10));
        assert_eq!(d.reason, r);
        assert_eq!(d.round_used, 0);
        assert_eq!(d.record.unwrap().round, 0);
    }
    assert!(b.session().unwrap().orders_signed == 0);
}

#[test]
fn beacon_invalid_and_stale_k19() {
    let mut b = ready(draft_limits());
    let mut c = TestClock::default();
    let mut r = new_raw(BUY, GTC, 15, P_REF, 100);
    r.beacon_sig[0] = 0xFF;
    assert_eq!(reason(&mut b, &mut c, 10, &r), Reason::BeaconInvalid);
    assert_eq!(
        reason(&mut b, &mut c, 10, &new_raw(BUY, GTC, 15, P_REF, 0)),
        Reason::BeaconInvalid
    );
    assert_eq!(
        reason(&mut b, &mut c, 10, &new_raw(BUY, GTC, 15, P_REF, 100)),
        Reason::Signed
    );
    assert_eq!(
        reason(&mut b, &mut c, 10, &new_raw(BUY, GTC, 15, P_REF, 99)),
        Reason::BeaconStale
    );
    // A cancel with a stale beacon too.
    assert_eq!(
        reason(&mut b, &mut c, 10, &cancel_raw(1, 99)),
        Reason::BeaconStale
    );
}

#[test]
fn verified_round_advances_counters_even_when_refused_later() {
    let mut b = ready(draft_limits());
    let mut c = TestClock::default();
    assert_eq!(
        reason(&mut b, &mut c, 10, &new_raw(BUY, GTC, 15, P_REF, 10)),
        Reason::Signed
    );
    assert_eq!(b.rounds().orders, 1);
    // Round 11, refused on volume after the time step: counters reset.
    assert_eq!(
        reason(&mut b, &mut c, 10, &new_raw(BUY, GTC, 46, P_REF, 11)),
        Reason::PolicyOrderVolume
    );
    assert_eq!(b.rounds().round, 11);
    assert_eq!(b.rounds().orders, 0);
    assert_eq!(b.rounds().msgs, 0);
}

#[test]
fn timestamp_is_round_start_and_signed_output_is_complete() {
    let mut b = ready(draft_limits());
    let mut c = TestClock::default();
    let d = call(
        &mut b,
        &mut c,
        10,
        &new_raw(BUY, IOC, 15, 4_532_000, 35_000_000),
    );
    assert_eq!(d.reason, Reason::Signed);
    assert_eq!(d.timestamp_ms, 1_797_803_364_000);
    assert_eq!(d.round_used, 35_000_000);
    assert_eq!(d.client_seq, 1);
    let s = d.signed.as_ref().unwrap();
    assert!(s
        .payload
        .contains("&timeInForce=IOC&quantity=0.00015&price=45320.00&"));
    assert!(s
        .payload
        .ends_with("&recvWindow=5000&timestamp=1797803364000"));
    let rec = d.record.as_ref().unwrap();
    assert_eq!(rec.kind, "new");
    assert_eq!(rec.decision, "signed");
    assert_eq!(rec.reason_code, "SIGNED");
    assert_eq!(rec.round_start_ms, 1_797_803_364_000);
    assert_eq!(rec.signature_b64.len(), 88);
    assert_eq!(rec.side, "BUY");
    assert_eq!(rec.order_type, "LIMIT");
    assert_eq!(rec.time_in_force, "IOC");
    assert!(rec.client_order_id.ends_with("-000001"));
    assert_eq!(rec.exposure, "b=67980000;s=0;n=1;r=1;m=1");
    let out = d.order_out(5, 77, 99).encode().unwrap();
    assert_eq!(out.len(), 2048);
    assert_eq!(&out[0..4], &1u32.to_le_bytes());
    assert_eq!(&out[4..8], &0u32.to_le_bytes());
    assert_eq!(&out[8..16], &5u64.to_le_bytes());
    assert_eq!(&out[40..48], &1_797_803_364_000u64.to_le_bytes());
    assert_eq!(&out[80..84], &1u32.to_le_bytes());
    assert_eq!(&out[84..88], &1u32.to_le_bytes());
    assert_eq!(&out[88..96], &1u64.to_le_bytes());
    let len = u32::from_le_bytes(out[96..100].try_into().unwrap()) as usize;
    assert_eq!(&out[104..104 + len], s.signed_request.as_bytes());
    assert!(out[104 + len..].iter().all(|&x| x == 0));
    let line = signed_line(5, Method::Post, Path::Order, &s.signed_request);
    assert!(line
        .starts_with("[ORDER-SIGNED] seq=5 method=POST path=/api/v3/order query=symbol=BTCUSDT&"));
}

#[test]
fn refusal_output_has_no_query() {
    let mut b = ready(draft_limits());
    let mut c = TestClock::default();
    let d = call(&mut b, &mut c, 10, &new_raw(BUY, GTC, 46, P_REF, 10));
    let out = d.order_out(u64::MAX, 1, 2).encode().unwrap();
    assert_eq!(
        &out[4..8],
        &(Reason::PolicyOrderVolume as u32).to_le_bytes()
    );
    assert_eq!(&out[8..16], &u64::MAX.to_le_bytes());
    assert_eq!(&out[96..100], &0u32.to_le_bytes());
    assert!(out[48..80].iter().all(|&x| x == 0));
    assert!(out[104..].iter().all(|&x| x == 0));
}

// ----------------------------------------------------- throttle and rate

#[test]
fn throttle_uses_ge_and_cancels_stay_allowed_k21() {
    let mut l = draft_limits();
    l.throttle = 5;
    let mut b = ready(l);
    let mut c = TestClock::default();
    for i in 0..5 {
        assert_eq!(
            reason(&mut b, &mut c, 10, &new_raw(BUY, IOC, 15, P_REF, 100 + i)),
            Reason::Signed
        );
    }
    assert_eq!(
        reason(&mut b, &mut c, 10, &new_raw(BUY, IOC, 15, P_REF, 105)),
        Reason::SessionThrottled
    );
    // Cancel while throttled: signed.
    assert_eq!(
        reason(&mut b, &mut c, 10, &cancel_raw(1, 106)),
        Reason::Signed
    );
    // Info shows session_state 2.
    let info = b.info(10, InfoOut::default());
    assert_eq!(info.session_state, 2);
    b.session_reenable(&ctx(0)).unwrap();
    assert_eq!(
        reason(&mut b, &mut c, 10, &new_raw(BUY, IOC, 15, P_REF, 107)),
        Reason::Signed
    );
    // Reenable is refused when nothing is throttled.
    assert_eq!(
        b.session_reenable(&ctx(0)).unwrap_err(),
        OpError::NotThrottled
    );
}

#[test]
fn throttle_zero_refuses_at_once() {
    let mut l = draft_limits();
    l.throttle = 0;
    let mut b = ready(l);
    let mut c = TestClock::default();
    assert_eq!(
        reason(&mut b, &mut c, 10, &new_raw(BUY, IOC, 15, P_REF, 10)),
        Reason::SessionThrottled
    );
}

#[test]
fn tightened_throttle_below_count_refuses_next_k21_second_form() {
    let mut b = ready(draft_limits());
    b.bind_caution(30).unwrap();
    let mut c = TestClock::default();
    for i in 0..3 {
        assert_eq!(
            reason(&mut b, &mut c, 10, &new_raw(BUY, IOC, 15, P_REF, 10 + i)),
            Reason::Signed
        );
    }
    let sid = b.session().unwrap().id;
    let mut lim = Limits::default();
    lim.throttle = 2;
    let t = TightenIn {
        mask: 1 << 7,
        session_id: sid,
        limits: lim,
    };
    assert_eq!(
        b.tighten_call(&ctx(30), &tighten_caps(), &t.encode(), false)
            .reason,
        Reason::Applied
    );
    assert_eq!(
        reason(&mut b, &mut c, 10, &new_raw(BUY, IOC, 15, P_REF, 20)),
        Reason::SessionThrottled
    );
}

#[test]
fn grant_level_throttle() {
    let mut b = ready(draft_limits());
    let mut child = draft_limits();
    child.throttle = 1;
    b.grant_insert(11, 10, child).unwrap();
    let mut c = TestClock::default();
    assert_eq!(
        reason(&mut b, &mut c, 11, &new_raw(BUY, IOC, 15, P_REF, 10)),
        Reason::Signed
    );
    assert_eq!(
        reason(&mut b, &mut c, 11, &new_raw(BUY, IOC, 15, P_REF, 11)),
        Reason::SessionThrottled
    );
    // The parent is not throttled.
    assert_eq!(
        reason(&mut b, &mut c, 10, &new_raw(BUY, IOC, 15, P_REF, 12)),
        Reason::Signed
    );
    // Session state stays 1 (only a grant is throttled), reenable allowed.
    assert_eq!(b.info(10, InfoOut::default()).session_state, 1);
    b.session_reenable(&ctx(0)).unwrap();
    assert_eq!(
        reason(&mut b, &mut c, 11, &new_raw(BUY, IOC, 15, P_REF, 13)),
        Reason::Signed
    );
}

#[test]
fn order_rate_and_message_rate_k10_k11() {
    let mut b = ready(draft_limits());
    let mut c = TestClock::default();
    assert_eq!(
        reason(&mut b, &mut c, 10, &new_raw(BUY, GTC, 15, 4_268_000, 10)),
        Reason::Signed
    );
    // K10: a second NEW in the same round.
    assert_eq!(
        reason(&mut b, &mut c, 10, &new_raw(BUY, GTC, 15, 4_268_000, 10)),
        Reason::PolicyOrderRate
    );
    // One cancel fits (2 messages), the next does not.
    assert_eq!(
        reason(&mut b, &mut c, 10, &cancel_raw(1, 10)),
        Reason::Signed
    );
    assert_eq!(
        reason(&mut b, &mut c, 10, &cancel_raw(1, 10)),
        Reason::PolicyMessageRate
    );
    // K11: 4 GTC buys in 4 rounds, then cancels: 2 per round.
    for i in 0..3 {
        assert_eq!(
            reason(
                &mut b,
                &mut c,
                10,
                &new_raw(BUY, GTC, 15, 4_268_000, 11 + i)
            ),
            Reason::Signed
        );
    }
    let mut got = vec![];
    for seq in 1..=4 {
        got.push(reason(&mut b, &mut c, 10, &cancel_raw(seq, 20)));
    }
    assert_eq!(
        got,
        vec![
            Reason::Signed,
            Reason::Signed,
            Reason::PolicyMessageRate,
            Reason::PolicyMessageRate
        ]
    );
    // Repeat cancels in a later round are allowed (R1-2).
    assert_eq!(
        reason(&mut b, &mut c, 10, &cancel_raw(1, 21)),
        Reason::Signed
    );
    assert_eq!(b.issued()[0].cancels_signed, 3);
    // Cancels freed nothing.
    assert_eq!(b.session().unwrap().buy_notional, 4 * 15 * 4_268_000);
}

#[test]
fn rate_limits_zero_and_order_rate_before_message_rate() {
    let mut l = draft_limits();
    l.orders_per_round = 0;
    l.msgs_per_round = 0;
    let mut b = ready(l);
    let mut c = TestClock::default();
    assert_eq!(
        reason(&mut b, &mut c, 10, &new_raw(BUY, GTC, 15, P_REF, 10)),
        Reason::PolicyOrderRate
    );
    let mut l = draft_limits();
    l.msgs_per_round = 0;
    let mut b = ready(l);
    assert_eq!(
        reason(&mut b, &mut c, 10, &new_raw(BUY, GTC, 15, P_REF, 11)),
        Reason::PolicyMessageRate
    );
}

// ------------------------------------------------ volume, value, collar

#[test]
fn volume_value_collar_k3_k6() {
    let mut b = ready(draft_limits());
    let mut c = TestClock::default();
    let mut round = 10;
    let mut next = || {
        round += 1;
        round
    };
    // K3a: 4u at p_ref.
    assert_eq!(
        reason(&mut b, &mut c, 10, &new_raw(BUY, GTC, 60, P_REF, next())),
        Reason::PolicyOrderVolume
    );
    // K3b: 3u at 10,400 bps: value.
    assert_eq!(
        reason(
            &mut b,
            &mut c,
            10,
            &new_raw(BUY, GTC, 45, P_REF * 104 / 100, next())
        ),
        Reason::PolicyOrderValue
    );
    // 3u at exactly p_ref: value equals v_ord, allowed.
    assert_eq!(
        reason(&mut b, &mut c, 10, &new_raw(BUY, IOC, 45, P_REF, next())),
        Reason::Signed
    );
    // K6: one tick above the upper edge, one below the lower edge.
    let hi = P_REF * 10_500 / 10_000;
    let lo = (P_REF * 9_500).div_ceil(10_000);
    assert_eq!(
        reason(&mut b, &mut c, 10, &new_raw(BUY, IOC, 15, hi + 1, next())),
        Reason::PolicyCollar
    );
    assert_eq!(
        reason(&mut b, &mut c, 10, &new_raw(SELL, IOC, 15, lo - 1, next())),
        Reason::PolicyCollar
    );
    // Exactly on the edges: inside.
    assert_eq!(
        reason(&mut b, &mut c, 10, &new_raw(BUY, IOC, 15, hi, next())),
        Reason::Signed
    );
    assert_eq!(
        reason(&mut b, &mut c, 10, &new_raw(SELL, IOC, 15, lo, next())),
        Reason::Signed
    );
    // Collar 0: only p_ref itself.
    let mut l = draft_limits();
    l.collar_bps = 0;
    let mut b = ready(l);
    assert_eq!(
        reason(
            &mut b,
            &mut c,
            10,
            &new_raw(BUY, IOC, 15, P_REF + 1, next())
        ),
        Reason::PolicyCollar
    );
    assert_eq!(
        reason(&mut b, &mut c, 10, &new_raw(BUY, IOC, 15, P_REF, next())),
        Reason::Signed
    );
}

// ---------------------------------------------------------------- budgets

#[test]
fn capital_count_k4() {
    let mut b = ready(draft_limits());
    let mut c = TestClock::default();
    let price = P_REF * 10_300 / 10_000;
    let expect = 600_000_000 / (15 * price);
    let mut signed = 0;
    let mut first_refusal = None;
    for i in 0..20 {
        match reason(&mut b, &mut c, 10, &new_raw(BUY, IOC, 15, price, 100 + i)) {
            Reason::Signed => signed += 1,
            r => {
                first_refusal.get_or_insert(r);
            }
        }
    }
    assert_eq!(signed, expect);
    assert_eq!(first_refusal, Some(Reason::PolicyCapital));
    assert!(b.session().unwrap().buy_notional <= 600_000_000);
}

#[test]
fn buys_never_offset_sells_k5() {
    let mut b = ready(draft_limits());
    let mut c = TestClock::default();
    let mut buys = 0u64;
    let mut sells = 0u64;
    for i in 0..30 {
        let side = if i % 2 == 0 { BUY } else { SELL };
        if reason(&mut b, &mut c, 10, &new_raw(side, IOC, 15, P_REF, 100 + i)) == Reason::Signed {
            if side == BUY {
                buys += 1
            } else {
                sells += 1
            }
        }
    }
    // 12u sells at most; capital 600,000,000 / (15 x 4,400,000) = 9 buys.
    assert_eq!(sells, 12);
    assert_eq!(buys, 9);
    let s = b.session().unwrap();
    assert_eq!(s.sell_qty, 180);
    assert_eq!(s.buy_notional, 9 * 15 * u128::from(P_REF));
    assert_eq!(
        reason(&mut b, &mut c, 10, &new_raw(SELL, IOC, 1, P_REF, 200)),
        Reason::PolicySellQty
    );
}

#[test]
fn tightened_k_max_below_used_refuses_buys() {
    let mut b = ready(draft_limits());
    b.bind_caution(30).unwrap();
    let mut c = TestClock::default();
    assert_eq!(
        reason(&mut b, &mut c, 10, &new_raw(BUY, IOC, 15, P_REF, 10)),
        Reason::Signed
    );
    let sid = b.session().unwrap().id;
    let t = TightenIn {
        mask: 1 << 2,
        session_id: sid,
        limits: Limits {
            k_max: 1,
            ..Default::default()
        },
    };
    assert_eq!(
        b.tighten_call(&ctx(30), &tighten_caps(), &t.encode(), false)
            .reason,
        Reason::Applied
    );
    assert_eq!(
        reason(&mut b, &mut c, 10, &new_raw(BUY, IOC, 1, P_REF, 11)),
        Reason::PolicyCapital
    );
    // Sells are not affected.
    assert_eq!(
        reason(&mut b, &mut c, 10, &new_raw(SELL, IOC, 15, P_REF, 12)),
        Reason::Signed
    );
}

#[test]
fn child_budgets_charge_every_ancestor() {
    let mut b = ready(draft_limits());
    let mut child = draft_limits();
    child.k_max = 200_000_000;
    b.grant_insert(11, 10, child).unwrap();
    b.grant_insert(12, 10, child).unwrap();
    let mut c = TestClock::default();
    let mut round = 100;
    let mut signed = 0;
    // Two children together cannot exceed the parent (session) budget.
    for _ in 0..20 {
        for pid in [11, 12, 10] {
            round += 1;
            if reason(&mut b, &mut c, pid, &new_raw(BUY, IOC, 15, P_REF, round)) == Reason::Signed {
                signed += 1;
            }
        }
    }
    let s = b.session().unwrap();
    assert!(s.buy_notional <= 600_000_000);
    assert_eq!(signed, 9);
    let g11 = b.grants().iter().find(|g| g.pid == 11).unwrap();
    assert!(g11.buy_notional <= 200_000_000);
    assert_eq!(g11.buy_notional, 3 * 15 * u128::from(P_REF));
    let g10 = b.grants().iter().find(|g| g.pid == 10).unwrap();
    assert_eq!(g10.buy_notional, s.buy_notional);
}

// ------------------------------------------------------------- cancels

#[test]
fn cancel_ids_and_ownership() {
    let mut b = ready(draft_limits());
    b.grant_insert(11, 10, draft_limits()).unwrap();
    b.grant_insert(12, 11, draft_limits()).unwrap();
    b.root_grant(20).unwrap();
    let mut c = TestClock::default();
    assert_eq!(
        reason(&mut b, &mut c, 12, &new_raw(BUY, GTC, 15, 4_268_000, 10)),
        Reason::Signed
    );
    // K20: never-issued ids.
    for seq in [0, 2, 999_999, u64::MAX] {
        assert_eq!(
            reason(&mut b, &mut c, 12, &cancel_raw(seq, 11)),
            Reason::BadCancelId
        );
    }
    // Symbol of the cancel must be the id's symbol.
    let mut r = cancel_raw(1, 11);
    r.symbol = 2;
    assert_eq!(reason(&mut b, &mut c, 12, &r), Reason::BadCancelId);
    // Another tree: not owned. Ancestors may cancel.
    let d = call(&mut b, &mut c, 20, &cancel_raw(1, 11));
    assert_eq!(d.reason, Reason::CancelNotOwned);
    assert!(d.record.unwrap().client_order_id.ends_with("-000001"));
    assert_eq!(
        reason(&mut b, &mut c, 10, &cancel_raw(1, 11)),
        Reason::Signed
    );
    assert_eq!(
        reason(&mut b, &mut c, 11, &cancel_raw(1, 12)),
        Reason::Signed
    );
    // The issuer itself.
    let d = call(&mut b, &mut c, 12, &cancel_raw(1, 13));
    assert_eq!(d.reason, Reason::Signed);
    assert!(d
        .signed
        .as_ref()
        .unwrap()
        .payload
        .starts_with("symbol=BTCUSDT&origClientOrderId=ogk-"));
    assert_eq!(d.method, Some(Method::Delete));
    assert_eq!(d.client_seq, 1);
    // A child cannot cancel its parent's order.
    assert_eq!(
        reason(&mut b, &mut c, 10, &new_raw(BUY, GTC, 15, 4_268_000, 14)),
        Reason::Signed
    );
    assert_eq!(
        reason(&mut b, &mut c, 12, &cancel_raw(2, 15)),
        Reason::CancelNotOwned
    );
}

#[test]
fn cancel_after_middle_grant_dies_still_reaches_through_links() {
    // X3 shape: the child exits; its grant stays, so the root still owns the
    // grandchild's orders and the kill reaches the grandchild.
    let mut b = ready(draft_limits());
    b.grant_insert(11, 10, draft_limits()).unwrap();
    b.grant_insert(12, 11, draft_limits()).unwrap();
    let mut c = TestClock::default();
    assert_eq!(
        reason(&mut b, &mut c, 12, &new_raw(BUY, GTC, 15, 4_268_000, 10)),
        Reason::Signed
    );
    let touched = b.grants_mark_dead(&[10]);
    assert_eq!(touched, vec![10, 11, 12]);
    assert_eq!(
        reason(&mut b, &mut c, 12, &new_raw(BUY, GTC, 15, 4_268_000, 11)),
        Reason::NoGrant
    );
    assert_eq!(
        reason(&mut b, &mut c, 12, &cancel_raw(1, 11)),
        Reason::NoGrant
    );
    assert_eq!(b.subtree_of(10), vec![10, 11, 12]);
}

#[test]
fn id_table_full() {
    let mut l = draft_limits();
    l.k_max = u64::MAX;
    l.s_max = u64::MAX;
    l.throttle = 200;
    let mut b = ready(l);
    let mut c = TestClock::default();
    let mut round = 1;
    let mut signed = 0;
    while signed < ID_TABLE_CAP {
        // Reenable when throttled.
        let r = reason(&mut b, &mut c, 10, &new_raw(SELL, IOC, 15, P_REF, round));
        round += 1;
        match r {
            Reason::Signed => signed += 1,
            Reason::SessionThrottled => {
                b.session_reenable(&ctx(0)).unwrap();
            }
            other => panic!("{other:?}"),
        }
    }
    let _ = b.session_reenable(&ctx(0));
    assert_eq!(
        reason(&mut b, &mut c, 10, &new_raw(SELL, IOC, 15, P_REF, round)),
        Reason::IdTableFull
    );
    assert_eq!(b.issued().len(), ID_TABLE_CAP);
}

#[test]
fn internal_error_on_a_wrong_public_key_commits_nothing() {
    let mut b = ready(draft_limits());
    let mut c = TestClock::default();
    let s = test_secret();
    let wrong = public_key(&[9u8; 32]);
    let d = b.sign_call(
        &ctx(10),
        &sign_caps(),
        &new_raw(BUY, GTC, 15, P_REF, 10).to_bytes(),
        &mut c,
        Some((&s, &wrong)),
        false,
    );
    assert_eq!(d.reason, Reason::InternalError);
    assert!(d.signed.is_none());
    assert_eq!(b.session().unwrap().orders_signed, 0);
    assert_eq!(b.issued().len(), 0);
    assert_eq!(b.rounds().orders, 0);
}

// ------------------------------------------------------------- refusal cap

#[test]
fn refusal_cap_eight_per_pid_per_round() {
    let mut b = ready(draft_limits());
    let mut c = TestClock::default();
    let mut written = 0;
    let mut suppressed = 0;
    for _ in 0..20 {
        let d = call(&mut b, &mut c, 10, &new_raw(BUY, GTC, 46, P_REF, 10));
        assert_eq!(d.reason, Reason::PolicyOrderVolume);
        if d.record.is_some() {
            written += 1
        } else {
            assert!(d.suppressed);
            suppressed += 1
        }
    }
    assert_eq!(written, REFUSAL_CAP);
    assert_eq!(suppressed, 12);
    // Another pid is capped separately.
    b.root_grant(20).unwrap();
    assert!(call(&mut b, &mut c, 20, &new_raw(BUY, GTC, 46, P_REF, 10))
        .record
        .is_some());
    // The next record pid 10 causes (a SIGNED one, never capped) carries the count.
    let d = call(&mut b, &mut c, 10, &new_raw(BUY, GTC, 15, P_REF, 10));
    assert_eq!(d.reason, Reason::Signed);
    assert_eq!(d.record.unwrap().detail, "suppressed=12");
    // A new round resets the cap.
    let d = call(&mut b, &mut c, 10, &new_raw(BUY, GTC, 46, P_REF, 11));
    assert!(d.record.is_some());
    assert_eq!(d.record.unwrap().detail, "");
}

// ------------------------------------------------------------ call 73

fn spawn_bytes(limits: Limits, role: &str) -> [u8; 96] {
    let mut r = [0u8; 16];
    r[..role.len()].copy_from_slice(role.as_bytes());
    SpawnIn {
        program: 1,
        limits,
        role: r,
    }
    .encode()
}

#[test]
fn spawn_rules() {
    let mut b = ready(draft_limits());
    let caps = sign_caps();
    let mut half = draft_limits();
    half.q_ord /= 2;
    // GRANTED.
    let plan = b
        .spawn_check(&ctx(10), &caps, &spawn_bytes(half, "child"), false)
        .unwrap();
    assert_eq!(plan.depth, 2);
    let d = b.spawn_commit(&ctx(11), &plan, 11);
    assert_eq!(d.reason, Reason::Granted);
    let rec = d.record.unwrap();
    assert_eq!(rec.pid, 11);
    assert_eq!(rec.parent_pid, 10);
    assert_eq!(rec.kind, "grant");
    assert_eq!(rec.decision, "granted");
    assert!(rec.detail.starts_with(
        "q=22;v=198000000;k=600000000;s=180;collar=500;opr=1;mpr=2;thr=200;grant_sha256="
    ));
    assert_eq!(encode_spawn_out(Reason::Granted, 3, 11).len(), 64);
    // X4b: a child asks for q_ord + 1 above its own effective limit.
    let mut wider = half;
    wider.q_ord += 1;
    let e = b
        .spawn_check(&ctx(11), &caps, &spawn_bytes(wider, "grandchild"), false)
        .unwrap_err();
    assert_eq!(e.reason, Reason::GrantWider);
    // Equal is allowed; depth up to 4.
    let p = b
        .spawn_check(&ctx(11), &caps, &spawn_bytes(half, "grandchild"), false)
        .unwrap();
    b.spawn_commit(&ctx(12), &p, 12);
    let p = b
        .spawn_check(&ctx(12), &caps, &spawn_bytes(half, "g3"), false)
        .unwrap();
    assert_eq!(p.depth, 4);
    b.spawn_commit(&ctx(13), &p, 13);
    assert_eq!(
        b.spawn_check(&ctx(13), &caps, &spawn_bytes(half, "g4"), false)
            .unwrap_err()
            .reason,
        Reason::GrantDepth
    );
    // Program, role, version.
    let mut bytes = spawn_bytes(half, "child");
    bytes[8] = 2;
    assert_eq!(
        b.spawn_check(&ctx(10), &caps, &bytes, false)
            .unwrap_err()
            .reason,
        Reason::ProgramUnknown
    );
    for bad in ["", "Child", "a b", "x_y"] {
        let mut r = [0u8; 16];
        r[..bad.len()].copy_from_slice(bad.as_bytes());
        let bytes = SpawnIn {
            program: 1,
            limits: half,
            role: r,
        }
        .encode();
        assert_eq!(
            b.spawn_check(&ctx(10), &caps, &bytes, false)
                .unwrap_err()
                .reason,
            Reason::BadArgument
        );
    }
    let mut bytes = spawn_bytes(half, "child");
    bytes[0] = 2;
    assert_eq!(
        b.spawn_check(&ctx(10), &caps, &bytes, false)
            .unwrap_err()
            .reason,
        Reason::BadArgument
    );
    assert_eq!(
        b.spawn_check(&ctx(10), &caps, &bytes[..95], false)
            .unwrap_err()
            .reason,
        Reason::BadArgument
    );
    // X4a: no token (after the kill).
    assert_eq!(
        b.spawn_check(&ctx(10), &[], &spawn_bytes(half, "c"), false)
            .unwrap_err()
            .reason,
        Reason::CapabilityMissing
    );
    // Token held but grant dead.
    b.grants_mark_dead(&[10]);
    assert_eq!(
        b.spawn_check(&ctx(10), &caps, &spawn_bytes(half, "c"), false)
            .unwrap_err()
            .reason,
        Reason::NoGrant
    );
    // Failed spawn frees the reservation and records SPAWN_FAILED.
    b.root_grant(20).unwrap();
    let p = b
        .spawn_check(&ctx(20), &caps, &spawn_bytes(half, "c"), false)
        .unwrap();
    let d = b.spawn_failed(&ctx(20), &p);
    assert_eq!(d.reason, Reason::SpawnFailed);
    assert_eq!(d.record.unwrap().reason_code, "SPAWN_FAILED");
}

#[test]
fn spawn_without_session() {
    let mut b = test_book();
    let caps = sign_caps();
    let e = b
        .spawn_check(&ctx(10), &caps, &spawn_bytes(draft_limits(), "c"), false)
        .unwrap_err();
    assert_eq!(e.reason, Reason::SessionNone);
}

// ------------------------------------------------------------ call 74

#[test]
fn tighten_rules_c2() {
    let mut b = ready(draft_limits());
    b.bind_caution(30).unwrap();
    let sid = b.session().unwrap().id;
    let before = b.session().unwrap().limits;
    // C2: loosen q_ord by one: refused, nothing changes.
    let mut l = before;
    l.q_ord += 1;
    l.v_ord = 1;
    let t = TightenIn {
        mask: 0b11,
        session_id: sid,
        limits: l,
    };
    let d = b.tighten_call(&ctx(30), &tighten_caps(), &t.encode(), false);
    assert_eq!(d.reason, Reason::TightenLoosens);
    assert_eq!(b.session().unwrap().limits, before);
    assert!(!d.policy_changed);
    // Halve q and v (C1).
    let mut l = before;
    l.q_ord /= 2;
    l.v_ord /= 2;
    let t = TightenIn {
        mask: 0b11,
        session_id: sid,
        limits: l,
    };
    let d = b.tighten_call(&ctx(30), &tighten_caps(), &t.encode(), false);
    assert_eq!(d.reason, Reason::Applied);
    assert!(d.policy_changed);
    assert_eq!(d.session_limits.q_ord, 22);
    assert_eq!(
        encode_tighten_out(d.reason, 9, &d.session_limits).len(),
        128
    );
    assert_eq!(d.record.as_ref().unwrap().detail, "mask=3;q=22;v=99000000");
    // C1: 2u now over q_ord; 1u passes.
    let mut c = TestClock::default();
    assert_eq!(
        reason(&mut b, &mut c, 10, &new_raw(BUY, IOC, 30, P_REF, 10)),
        Reason::PolicyOrderVolume
    );
    assert_eq!(
        reason(&mut b, &mut c, 10, &new_raw(BUY, IOC, 15, P_REF, 11)),
        Reason::Signed
    );
    // Equal values change nothing: refused BAD_ARGUMENT since kernel review
    // 1 (H2; was APPLIED with no change), and the limits stay as they were.
    let t = TightenIn {
        mask: 1,
        session_id: sid,
        limits: Limits {
            q_ord: 22,
            ..Default::default()
        },
    };
    let d = b.tighten_call(&ctx(30), &tighten_caps(), &t.encode(), false);
    assert_eq!(d.reason, Reason::BadArgument);
    assert!(!d.policy_changed);
    // Wrong session, unbound pid, no token, bad mask.
    let t = TightenIn {
        mask: 1,
        session_id: sid + 1,
        limits: Limits::default(),
    };
    assert_eq!(
        b.tighten_call(&ctx(30), &tighten_caps(), &t.encode(), false)
            .reason,
        Reason::SessionNone
    );
    let t = TightenIn {
        mask: 1,
        session_id: sid,
        limits: Limits::default(),
    };
    assert_eq!(
        b.tighten_call(&ctx(31), &tighten_caps(), &t.encode(), false)
            .reason,
        Reason::SessionNone
    );
    assert_eq!(
        b.tighten_call(&ctx(30), &sign_caps(), &t.encode(), false)
            .reason,
        Reason::CapabilityMissing
    );
    assert_eq!(
        b.tighten_call(&ctx(30), &["cap:system:all".into()], &t.encode(), false)
            .reason,
        Reason::CapabilityMissing
    );
    let t = TightenIn {
        mask: 1 << 8,
        session_id: sid,
        limits: Limits::default(),
    };
    assert_eq!(
        b.tighten_call(&ctx(30), &tighten_caps(), &t.encode(), false)
            .reason,
        Reason::BadArgument
    );
    let mut bytes = TightenIn {
        mask: 1,
        session_id: sid,
        limits: Limits::default(),
    }
    .encode();
    bytes[70] = 1; // reserved byte of Limits
    assert_eq!(
        b.tighten_call(&ctx(30), &tighten_caps(), &bytes, false)
            .reason,
        Reason::BadArgument
    );
    assert_eq!(
        b.tighten_call(&ctx(30), &tighten_caps(), &bytes[..79], false)
            .reason,
        Reason::BadArgument
    );
}

#[test]
fn caution_is_bound_to_its_session() {
    let mut b = ready(draft_limits());
    b.bind_caution(30).unwrap();
    b.session_open(&ctx(0), &draft_params("next", draft_limits()))
        .unwrap();
    let sid = b.session().unwrap().id;
    let t = TightenIn {
        mask: 1,
        session_id: sid,
        limits: Limits::default(),
    };
    assert_eq!(
        b.tighten_call(&ctx(30), &tighten_caps(), &t.encode(), false)
            .reason,
        Reason::SessionNone
    );
    // Ending the caution pid drops the binding.
    b.bind_caution(31).unwrap();
    b.grants_mark_dead(&[31]);
    assert_eq!(
        b.tighten_call(&ctx(31), &tighten_caps(), &t.encode(), false)
            .reason,
        Reason::SessionNone
    );
}

// ------------------------------------------------------- operator rules

#[test]
fn session_open_checks() {
    let allow = [Symbol::BtcUsdt];
    let ok = draft_params("rep-1.K4_a", draft_limits());
    assert_eq!(check_session_params(&ok, &allow), Ok(()));
    for name in ["", "a b", "x/y", &"n".repeat(33)] {
        assert_eq!(
            check_session_params(&draft_params(name, draft_limits()), &allow),
            Err(OpError::BadName)
        );
    }
    for f in [
        |l: &mut Limits| l.collar_bps = 5_001,
        |l: &mut Limits| l.orders_per_round = 2,
        |l: &mut Limits| l.msgs_per_round = 3,
        |l: &mut Limits| l.throttle = 201,
    ] {
        let mut l = draft_limits();
        f(&mut l);
        assert_eq!(
            check_session_params(&draft_params("s", l), &allow),
            Err(OpError::OutOfRange)
        );
    }
    let mut p = draft_params("s", draft_limits());
    p.p_ref = 0;
    assert_eq!(check_session_params(&p, &allow), Err(OpError::OutOfRange));
    // unit * pref * (10000 - collar) >= 5 USDT * 10000 at p_ref 44,000.00 and
    // 5 %: 11 steps fail (45.98 x 10^10 < 50 x 10^10), 12 pass.
    let mut p = draft_params("s", draft_limits());
    p.unit = 11;
    assert_eq!(
        check_session_params(&p, &allow),
        Err(OpError::BelowMinNotional)
    );
    p.unit = 12;
    assert_eq!(check_session_params(&p, &allow), Ok(()));
    // ETHUSDT on the allow list.
    assert_eq!(
        check_session_params(&ok, &[Symbol::BtcUsdt, Symbol::EthUsdt]),
        Err(OpError::SymbolHasNoFilters)
    );
    let mut b = test_book();
    b.set_allowed(&ctx(0), Symbol::EthUsdt, true).unwrap();
    assert_eq!(
        b.session_open(&ctx(0), &ok).unwrap_err(),
        OpError::SymbolHasNoFilters
    );
}

#[test]
fn session_open_closes_the_previous_and_keeps_rounds_and_ids() {
    let mut b = ready(draft_limits());
    let mut c = TestClock::default();
    assert_eq!(
        reason(&mut b, &mut c, 10, &new_raw(BUY, GTC, 15, P_REF, 10)),
        Reason::Signed
    );
    let (recs, snap) = b
        .session_open(&ctx(0), &draft_params("two", draft_limits()))
        .unwrap();
    assert_eq!(recs.len(), 2);
    assert_eq!(recs[0].reason_code, "OP_SESSION_CLOSE");
    assert_eq!(recs[0].session, 1);
    assert_eq!(recs[0].detail, "id=1;b=66000000;s=0;n=1;r=1;m=1");
    assert_eq!(recs[1].reason_code, "OP_SESSION_OPEN");
    // Each record carries the snapshot it hashes (not part of the body).
    assert!(recs[0].policy.starts_with("session=0:;"));
    assert_eq!(
        recs[0].limits_sha256,
        order_core::record::snapshot_sha256_hex(&recs[0].policy)
    );
    assert_eq!(recs[1].policy, snap);
    assert!(!gate_core::chain::RecordBody::body(&recs[1]).contains("session=2:"));
    assert_eq!(recs[1].session, 2);
    assert!(snap.starts_with("session=2:two;pref=4400000;unit=15;q=45;"));
    let s = b.session().unwrap();
    assert_eq!((s.buy_notional, s.sell_qty, s.orders_signed), (0, 0, 0));
    assert_eq!(b.rounds().orders, 1, "round counters survive a new session");
    b.root_grant(40).unwrap();
    assert_eq!(
        reason(&mut b, &mut c, 40, &new_raw(BUY, GTC, 15, P_REF, 10)),
        Reason::PolicyOrderRate
    );
    let d = call(&mut b, &mut c, 40, &new_raw(BUY, GTC, 15, P_REF, 11));
    assert_eq!(d.client_seq, 2, "ids never reused in a boot");
}

#[test]
fn cancel_all_and_account_sign_without_touching_counters() {
    let mut b = ready(draft_limits());
    let mut c = TestClock::default();
    assert_eq!(
        reason(&mut b, &mut c, 10, &new_raw(BUY, GTC, 15, P_REF, 10)),
        Reason::Signed
    );
    assert_eq!(
        reason(&mut b, &mut c, 10, &cancel_raw(1, 10)),
        Reason::Signed
    );
    let before = (b.rounds(), b.session().unwrap().clone());
    let acc = order_core::TimeAccepted {
        round: 13,
        round_start_ms: order_core::num::round_start_ms(13).unwrap(),
    };
    let (rec, s) = b
        .cancel_all(&ctx(0), "kill2", "", acc, &test_secret(), &test_pub())
        .unwrap();
    assert_eq!(rec.kind, "cancel_all");
    assert_eq!(rec.decision, "signed");
    assert_eq!(rec.reason_code, "CANCEL_ALL");
    assert_eq!(rec.detail, "why=kill2");
    assert_eq!(rec.round, 13);
    assert_eq!(
        s.payload,
        format!(
            "symbol=BTCUSDT&recvWindow=5000&timestamp={}",
            acc.round_start_ms
        )
    );
    let (rec, s) = b
        .account_check(&ctx(0), acc, &test_secret(), &test_pub())
        .unwrap();
    assert_eq!(rec.reason_code, "ACCOUNT_CHECK");
    assert!(s
        .payload
        .starts_with("omitZeroBalances=true&recvWindow=5000&timestamp="));
    assert_eq!((b.rounds(), b.session().unwrap().clone()), before);
    // A wrong round_start_ms is refused.
    let bad = order_core::TimeAccepted {
        round: 13,
        round_start_ms: 1,
    };
    assert_eq!(
        b.cancel_all(&ctx(0), "sweep", "", bad, &test_secret(), &test_pub())
            .unwrap_err(),
        OpError::Internal
    );
}

#[test]
fn info_out_layout() {
    let mut b = ready(draft_limits());
    let mut half = draft_limits();
    half.q_ord = 22;
    b.grant_insert(11, 10, half).unwrap();
    let mut c = TestClock::default();
    assert_eq!(
        reason(&mut b, &mut c, 11, &new_raw(SELL, GTC, 15, P_REF, 10)),
        Reason::Signed
    );
    let base = InfoOut {
        service: 0,
        time_source: 1,
        next_record_seq: 7,
        high_water_round: 10,
        ..Default::default()
    };
    let i = b.info(11, base);
    assert_eq!(i.grant_depth, 2);
    assert_eq!(i.limits.q_ord, 22);
    assert_eq!(i.sell_qty, 15);
    assert_eq!(i.orders_signed, 1);
    assert_eq!(i.orders_in_round, 1);
    assert_eq!(i.msgs_in_round, 1);
    assert_eq!(i.p_ref_ticks, P_REF);
    let bytes = i.encode();
    assert_eq!(bytes.len(), 512);
    assert_eq!(&bytes[104..108], &1u32.to_le_bytes());
    assert_eq!(&bytes[108..112], &2u32.to_le_bytes());
    assert_eq!(&bytes[112..120], &22u64.to_le_bytes());
    assert_eq!(&bytes[192..200], &15u64.to_le_bytes());
    assert_eq!(&bytes[224..232], &UNIT.to_le_bytes());
    assert!(bytes[232..].iter().all(|&x| x == 0));
    // No grant: depth 0, session limits.
    assert_eq!(b.info(99, InfoOut::default()).grant_depth, 0);
}

// ------------------------------------------------------------- records

#[test]
fn records_chain_and_check() {
    let mut b = ready(draft_limits());
    let mut c = TestClock::default();
    let mut chain: Chain<OrderRecord> = Chain::new();
    let (boot, _, _) = b.operator_record(&ctx(0), OpName::Boot, "boot", "");
    let r0 = chain.append(boot);
    assert_eq!(r0.fields.seq, 0);
    assert_eq!(r0.fields.decision, "boot");
    let d = call(&mut b, &mut c, 10, &new_raw(BUY, GTC, 15, P_REF, 10));
    let r1 = chain.append(d.record.unwrap());
    let line = r1.line();
    assert!(line.starts_with("[ORDER-REC] {\"seq\":1,\"prev_sha256\":\""));
    assert_eq!(check_line("[ORDER-REC] ", &line), Some(r1.record_sha256));
    let body = gate_core::chain::RecordBody::body(&r1.fields);
    let keys: Vec<&str> = body
        .trim_start_matches('{')
        .split(",\"")
        .map(|kv| kv.trim_start_matches('"').split('"').next().unwrap())
        .collect();
    assert_eq!(keys.len(), 30);
    assert_eq!(keys[0], "seq");
    assert_eq!(keys[29], "kernel_tick");
    // Escaping and sentinels.
    let mut r = OrderRecord::default();
    r.process_name = "a\"b c\\".into();
    r.detail = "x y".into();
    r.kind = "bad\"".into();
    let body = gate_core::chain::RecordBody::body(&r);
    assert!(body.contains("\"process_name\":\"a\\u0022b\\u0020c\\u005c\""));
    assert!(body.contains("\"detail\":\"INVALID\""));
    assert!(body.contains("\"kind\":\"INVALID\""));
}

#[test]
fn snapshot_text_and_hash() {
    let b = ready(draft_limits());
    let snap = b.snapshot("beacon");
    assert_eq!(
        snap,
        "session=1:s1;pref=4400000;unit=15;q=45;v=198000000;k=600000000;s=180;collar=500;opr=1;mpr=2;thr=200;allow=BTCUSDT;source=beacon"
    );
    let empty = test_book().snapshot("beacon");
    assert_eq!(
        empty,
        "session=0:;pref=0;unit=0;q=0;v=0;k=0;s=0;collar=0;opr=0;mpr=0;thr=0;allow=;source=beacon"
    );
}

#[test]
fn order_out_rejects_oversized_query() {
    let o = OrderOut {
        query: vec![b'a'; 1537],
        ..Default::default()
    };
    assert!(o.encode().is_none());
}

#[test]
fn grant_insert_rules() {
    let mut b = ready(draft_limits());
    assert_eq!(
        b.grant_insert(10, 0, draft_limits()).unwrap_err(),
        OpError::DuplicateGrant
    );
    assert_eq!(
        b.grant_insert(0, 0, draft_limits()).unwrap_err(),
        OpError::DuplicateGrant
    );
    assert_eq!(
        b.grant_insert(50, 49, draft_limits()).unwrap_err(),
        OpError::NoParent
    );
    let mut w = draft_limits();
    w.k_max += 1;
    assert_eq!(b.grant_insert(50, 10, w).unwrap_err(), OpError::GrantWider);
    let mut t = test_book();
    assert_eq!(t.root_grant(1).unwrap_err(), OpError::NoSession);
    let _ = SessionParams {
        name: String::new(),
        p_ref: 0,
        unit: 0,
        limits: Limits::default(),
    };
}
