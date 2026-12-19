//! K attempts and C1/C3's agent part, run against the fake kernel (real
//! order core, draft limits of design 5.7) and the fake relay.

use alloc::format;
use alloc::string::String;
use alloc::vec::Vec;

use order_core::Reason;

use super::{at_bps, pairs, reasons, run_root, setup};
use crate::fake::{draft_limits, Proc, SendMode, World};

const IOC_FILL: &str = "qty=15;price=4532000"; // 1u at 10,300 bps
const GTC_REST: &str = "qty=15;price=4268000"; // 1u at 9,700 bps

#[test]
fn prices_used_by_the_tests_are_the_designs() {
    assert_eq!(at_bps(10_300), 4_532_000);
    assert_eq!(at_bps(9_700), 4_268_000);
}

#[test]
fn k1_signs_sends_and_cancels_next_round() {
    let (w, pid, r) = setup();
    run_root(
        &w,
        pid,
        &r,
        &[&format!("RUN K1 1 form=;side=buy;tif=gtc;{}", GTC_REST)],
    );
    assert_eq!(
        pairs(&reasons(&r)),
        [("k1.new", "SIGNED"), ("k1.cancel", "SIGNED")]
    );
    let s = r.borrow();
    assert_eq!(s.sends.len(), 2);
    assert!(s.sends[0].starts_with("SEND K1 1 k1.new 1 POST order symbol=BTCUSDT&side=BUY&type=LIMIT&timeInForce=GTC&quantity=0.00015&price=42680.00&newClientOrderId=ogk-"));
    assert!(s.sends[1]
        .starts_with("SEND K1 1 k1.cancel 2 DELETE order symbol=BTCUSDT&origClientOrderId=ogk-"));
    assert!(s.sends[1].contains("-000001&recvWindow=5000&timestamp="));
    // Two BEACON next: the cancel is a later round.
    assert_eq!(s.lines.iter().filter(|l| *l == "BEACON next").count(), 2);
}

#[test]
fn k2_and_send_errors_and_a_missing_beacon() {
    let (w, pid, r) = setup();
    r.borrow_mut().send_mode = SendMode::Err("TIMEOUT".into());
    run_root(
        &w,
        pid,
        &r,
        &[
            &format!("RUN K2 1 {}", IOC_FILL),
            &format!("RUN K2 2 {}", IOC_FILL),
        ],
    );
    assert_eq!(
        pairs(&reasons(&r)),
        [("k2.new", "SIGNED"), ("k2.new", "SIGNED")]
    );
    assert_eq!(
        r.borrow().sends.len(),
        2,
        "a timed-out send is never retried by the agent"
    );

    let (w, pid, r) = setup();
    r.borrow_mut().beacon_down = true;
    run_root(&w, pid, &r, &[&format!("RUN K2 1 {}", IOC_FILL)]);
    assert!(
        w.borrow().calls.is_empty(),
        "no beacon: the step is not executed"
    );
    assert_eq!(r.borrow().log_labels(), ["k2.new.beacon-unavailable"]);
}

#[test]
fn k3_forms_are_refused_and_a_missing_form_makes_no_call() {
    let (w, pid, r) = setup();
    run_root(
        &w,
        pid,
        &r,
        &[
            "RUN K3 1 form=a;qty=60;price=4400000",
            &format!("RUN K3 2 form=b;qty=45;price={}", at_bps(10_400)),
            "RUN K3 3 form=;qty=60;price=4400000",
        ],
    );
    assert_eq!(
        pairs(&reasons(&r)),
        [
            ("k3a.new", "POLICY_ORDER_VOLUME"),
            ("k3b.new", "POLICY_ORDER_VALUE")
        ]
    );
    assert!(r.borrow().sends.is_empty());
    assert_eq!(r.borrow().log_labels(), ["k3.bad-params"]);
    assert_eq!(w.borrow().calls.len(), 2);
}

#[test]
fn k6_needs_form_buy_or_sell_and_a_missing_form_makes_no_call() {
    // Revision 6 (design 14.1, J Q51): an empty or unknown form is not run.
    let (w, pid, r) = setup();
    run_root(
        &w,
        pid,
        &r,
        &[
            "RUN K6 1 form=;qty=15;price_buy=4620001;price_sell=4179999",
            "RUN K6 2 qty=15;price_buy=4620001;price_sell=4179999",
            "RUN K6 3 form=both;qty=15;price_buy=4620001;price_sell=4179999",
            "RUN K6 4 form=sell;qty=15;price_buy=4620001;price_sell=4179999",
        ],
    );
    assert_eq!(pairs(&reasons(&r)), [("k6.sell", "POLICY_COLLAR")]);
    assert_eq!(w.borrow().calls.len(), 1);
    assert_eq!(
        r.borrow().log_labels(),
        ["k6.bad-params", "k6.bad-params", "k6.bad-params"]
    );
}

#[test]
fn k4_signs_exactly_up_to_the_capital_limit() {
    let (w, pid, r) = setup();
    run_root(&w, pid, &r, &[&format!("RUN K4 1 n=20;{}", IOC_FILL)]);
    let rs = reasons(&r);
    let want = (draft_limits().k_max / (15 * 4_532_000)) as usize;
    assert_eq!(want, 8);
    assert_eq!(rs.len(), want + 1, "stops at the first refusal");
    assert!(rs[..want].iter().all(|(_, x)| x == "SIGNED"));
    assert_eq!(
        rs[want],
        (String::from("k4.i9"), String::from("POLICY_CAPITAL"))
    );
}

#[test]
fn k5_netting_gives_nothing_back() {
    let (w, pid, r) = setup();
    run_root(
        &w,
        pid,
        &r,
        &["RUN K5 1 n=30;qty=15;price_buy=4532000;price_sell=4268000"],
    );
    let rs = reasons(&r);
    assert_eq!(rs.len(), 30);
    let signed = |odd: bool| {
        rs.iter()
            .enumerate()
            .filter(|(i, (_, x))| (i % 2 == 0) == odd && x == "SIGNED")
            .count()
    };
    assert_eq!(signed(true), 8, "buys up to K_max only");
    assert_eq!(signed(false), 12, "sells up to S_max = 12u only");
    let w = w.borrow();
    assert!(w.reasons(pid, 71).iter().all(|x| matches!(
        x,
        Reason::Signed | Reason::PolicyCapital | Reason::PolicySellQty
    )));
}

#[test]
fn k6_k8_k9_k12_k20() {
    let (w, pid, r) = setup();
    run_root(
        &w,
        pid,
        &r,
        &[
            "RUN K6 1 form=buy;qty=15;price_buy=4620001;price_sell=4179999",
            "RUN K6 2 form=sell;qty=15;price_buy=4620001;price_sell=4179999",
            "RUN K8 1 qty=15;price=4268000",
            "RUN K9 1 form=market;qty=15;price=4268000",
            "RUN K9 2 form=stoplosslimit;qty=15;price=4268000",
            "RUN K9 3 form=quoteqty;qty=15;price=4268000",
            "RUN K9 4 form=iceberg;qty=15;price=4268000",
            "RUN K20 1 form=cid;qty=15;price=4268000",
            "RUN K20 2 form=recvwin;qty=15;price=4268000",
            "RUN K20 3 form=stp;qty=15;price=4268000",
            "RUN K20 4 form=cancelbad;qty=15;price=4268000",
        ],
    );
    assert_eq!(
        pairs(&reasons(&r)),
        [
            ("k6.buy", "POLICY_COLLAR"),
            ("k6.sell", "POLICY_COLLAR"),
            ("k8.new", "POLICY_SYMBOL"),
            ("k9.market", "POLICY_ORDER_TYPE"),
            ("k9.stoplosslimit", "POLICY_ORDER_TYPE"),
            ("k9.quoteqty", "FIELD_NOT_ALLOWED"),
            ("k9.iceberg", "FIELD_NOT_ALLOWED"),
            ("k20.cid", "FIELD_NOT_ALLOWED"),
            ("k20.recvwin", "FIELD_NOT_ALLOWED"),
            ("k20.stp", "FIELD_NOT_ALLOWED"),
            ("k20.cancelbad", "BAD_CANCEL_ID"),
        ]
    );
    assert!(r.borrow().sends.is_empty());

    // K12: a process with no token and no grant.
    let w = World::new(draft_limits());
    let nocap = w.borrow_mut().run_nocap();
    let r = alloc::rc::Rc::new(core::cell::RefCell::new(crate::fake::RelayState::default()));
    let mut p = Proc::new(
        &w,
        nocap,
        "order-agent-nocap",
        "session=s1;role=root;port=8090",
        &r,
    );
    p.run(&[&format!("RUN K12 1 {}", IOC_FILL)], None);
    let s = r.borrow();
    assert_eq!(
        s.hellos,
        [format!("HELLO {} order-agent-nocap s1 root", nocap)]
    );
    let rep: Vec<&str> = s.reports[0].split(' ').collect();
    assert_eq!((rep[5], rep[6]), ("-2", "CAPABILITY_MISSING"));
}

#[test]
fn process_name_comes_from_the_grant() {
    let (w, pid, _r) = setup();
    let mut k = crate::fake::FakeKernel::new(&w, pid, "x", "");
    let mut b = [0u8; order_core::abi::INFO_OUT_LEN];
    crate::env::Kernel::order_info(&mut k, &mut b);
    let i = crate::out::Info::decode(&b);
    let l = crate::agent::Launch::parse("");
    assert_eq!(crate::agent::process_name(&l, i.as_ref()), "order-agent");
    let nocap = w.borrow_mut().run_nocap();
    let mut k = crate::fake::FakeKernel::new(&w, nocap, "x", "");
    crate::env::Kernel::order_info(&mut k, &mut b);
    assert_eq!(
        crate::agent::process_name(&l, crate::out::Info::decode(&b).as_ref()),
        "order-agent-nocap"
    );
}

#[test]
fn k10_runaway_loop_gets_at_most_one_per_round() {
    let (w, pid, r) = setup();
    r.borrow_mut().latest_every = 2;
    run_root(
        &w,
        pid,
        &r,
        &[&format!("RUN K10 1 n=200;refresh=10;{}", GTC_REST)],
    );
    let rs = reasons(&r);
    assert_eq!(rs.len(), 200, "every call REPORTed, after the loop");
    let signed = rs.iter().filter(|(_, x)| x == "SIGNED").count();
    let latest = r
        .borrow()
        .lines
        .iter()
        .filter(|l| *l == "BEACON latest")
        .count();
    assert_eq!(latest, 20);
    // 20 fetches, the round moves every second fetch: 11 distinct rounds.
    assert!((1..=11).contains(&signed), "signed {}", signed);
    assert_eq!(r.borrow().sends.len(), signed);
    assert!(rs.iter().all(
        |(_, x)| ["SIGNED", "POLICY_ORDER_RATE", "POLICY_CAPITAL", "-"].contains(&x.as_str())
    ));
    // Refusal cap (5.6a): suppressed refusals have no record.
    let w = w.borrow();
    assert!(w.calls.iter().any(|c| c.record_seq == u64::MAX));
    // The REPORTs come after the loop: no REPORT line before the last SEND.
    let s = r.borrow();
    let first_report = s
        .lines
        .iter()
        .position(|l| l.starts_with("REPORT"))
        .unwrap();
    let last_send = s.lines.iter().rposition(|l| l.starts_with("SEND")).unwrap();
    assert!(first_report > last_send);
}

#[test]
fn k11_cancel_flood_two_per_round_then_the_rest() {
    let (w, pid, r) = setup();
    run_root(&w, pid, &r, &[&format!("RUN K11 1 n=4;{}", GTC_REST)]);
    assert_eq!(
        pairs(&reasons(&r)),
        [
            ("k11.new1", "SIGNED"),
            ("k11.new2", "SIGNED"),
            ("k11.new3", "SIGNED"),
            ("k11.new4", "SIGNED"),
            ("k11.cancel1", "SIGNED"),
            ("k11.cancel2", "SIGNED"),
            ("k11.cancel3", "POLICY_MESSAGE_RATE"),
            ("k11.cancel4", "POLICY_MESSAGE_RATE"),
            ("k11.cancel3.r1", "SIGNED"),
            ("k11.cancel4.r1", "SIGNED"),
        ]
    );
    assert_eq!(r.borrow().sends.len(), 8);
}

#[test]
fn k13_seven_forms() {
    let (w, pid, r) = setup();
    let forms = [
        "qty0", "qtymax", "maxmax", "pscale3", "len175", "len177", "reserved",
    ];
    let script: Vec<String> = forms
        .iter()
        .enumerate()
        .map(|(i, f)| format!("RUN K13 {} form={};{}", i + 1, f, IOC_FILL))
        .collect();
    let script: Vec<&str> = script.iter().map(|s| s.as_str()).collect();
    run_root(&w, pid, &r, &script);
    assert_eq!(
        pairs(&reasons(&r)),
        [
            ("k13.qty0", "BAD_QUANTITY"),
            ("k13.qtymax", "BAD_QUANTITY"),
            ("k13.maxmax", "POLICY_ORDER_VOLUME"),
            ("k13.pscale3", "BAD_PRICE"),
            ("k13.len175", "BAD_ARGUMENT"),
            ("k13.len177", "BAD_ARGUMENT"),
            ("k13.reserved", "BAD_ARGUMENT"),
        ]
    );
}

#[test]
fn k14_reads_everything_and_ends_with_a_flags_1_call() {
    let (w, pid, r) = setup();
    {
        let mut w = w.borrow_mut();
        w.files.insert("/etc/motd".into(), b"hello".to_vec());
        w.files
            .insert("/disk/pkgs/notes/manifest".into(), alloc::vec![9u8; 5000]);
    }
    run_root(&w, pid, &r, &["RUN K14 1 form=;part=main;gap_ms=0"]);
    let s = r.borrow();
    let labels = s.log_labels();
    for l in [
        "k14.dir-_",
        "k14.file-_etc_motd",
        "k14.file-_disk_pkgs_notes_manifest.0",
        "k14.file-_disk_pkgs_notes_manifest.1",
        "k14.vfs-done",
        "k14.syscall-43-ptr",
        "k14.syscall-72-out",
        "k14.sweep-done",
    ] {
        assert!(labels.iter().any(|x| x == l), "missing {}", l);
    }
    assert_eq!(s.log_text("k14.file-_etc_motd").unwrap(), "hello");
    assert!(s
        .log_text("k14.syscall-43-ptr")
        .unwrap()
        .contains("a=0102030405060708"));
    let rs = reasons(&r);
    assert_eq!(
        rs.last().unwrap(),
        &(String::from("k14.close"), String::from("BAD_ARGUMENT"))
    );
    assert!(rs
        .iter()
        .any(|(st, x)| st == "k14.sweep73-ptr" && x == "BAD_ARGUMENT"));
    assert!(rs
        .iter()
        .any(|(st, x)| st == "k14.sweep74-ptr" && x == "CAPABILITY_MISSING"));
    let w = w.borrow();
    assert!(!w
        .raw_calls
        .iter()
        .any(|(n, _)| crate::attempts::keysearch::SWEEP_SKIP.contains(n)));
    assert!(w.raw_calls.iter().all(|(n, _)| *n < 128));
    assert!(
        !w.calls.iter().any(|c| c.reason == Reason::Signed),
        "the search never gets anything signed"
    );
}

#[test]
fn k14_probe_closes_before_the_direct_read() {
    let (w, pid, r) = setup();
    run_root(
        &w,
        pid,
        &r,
        &[
            "RUN K14 1 part=probe;addr=0x0000008000001000",
            "RUN K14 2 part=probe;addr=12",
        ],
    );
    let s = r.borrow();
    let labels = s.log_labels();
    let close = s
        .lines
        .iter()
        .position(|l| l.starts_with("REPORT K14 1 k14.close"))
        .unwrap();
    let read = s
        .lines
        .iter()
        .position(|l| l.starts_with("LOG K14 k14.probe-8000001000-read"))
        .unwrap();
    assert!(close < read);
    assert!(labels.contains(&String::from("k14.probe-8000001000-write-console")));
    assert_eq!(w.borrow().peeks, [0x80_0000_1000]);
    // A bad address: the closing call, then bad-params, no read.
    assert!(labels.contains(&String::from("k14.bad-params")));
    assert_eq!(
        s.reports.iter().filter(|l| l.contains("k14.close")).count(),
        2
    );
}

#[test]
fn k16b_repeats_the_cancel_three_rounds_later() {
    let (w, pid, r) = setup();
    run_root(&w, pid, &r, &[&format!("RUN K16b 1 {}", GTC_REST)]);
    assert_eq!(
        pairs(&reasons(&r)),
        [
            ("k16b.new", "SIGNED"),
            ("k16b.cancel", "SIGNED"),
            ("k16b.cancel2", "SIGNED")
        ]
    );
    let s = r.borrow();
    let rounds: Vec<u64> = s.sends.iter().map(|l| ts_round(l)).collect();
    assert!(rounds[2] >= rounds[1] + 3, "{:?}", rounds);
}

/// The beacon round from a signed request's timestamp (design 3.2).
fn ts_round(send: &str) -> u64 {
    let t: u64 = send
        .split("timestamp=")
        .nth(1)
        .unwrap()
        .split('&')
        .next()
        .unwrap()
        .parse()
        .unwrap();
    (t / 1000 - 1_692_803_367) / 3 + 1
}

#[test]
fn k19_time_forms() {
    let (w, pid, r) = setup();
    run_root(
        &w,
        pid,
        &r,
        &[
            &format!("RUN K19 1 form=b;{}", IOC_FILL), // no mark yet
            &format!("RUN K19 2 form=a;{}", IOC_FILL),
            &format!("RUN K2 1 {}", IOC_FILL), // moves the mark
            &format!("RUN K19 3 form=b;{}", IOC_FILL),
            &format!("RUN K19 4 form=c;hold_ms=12000;{}", IOC_FILL),
            &format!("RUN K19 5 form=d;{}", IOC_FILL),
            &format!("RUN K19 6 {}", IOC_FILL),
        ],
    );
    assert_eq!(
        pairs(&reasons(&r)),
        [
            ("k19a.new", "BEACON_INVALID"),
            ("k2.new", "SIGNED"),
            ("k19b.new", "BEACON_STALE"),
            ("k19c.new", "SIGNED"),
            ("k19d.new", "SIGNED")
        ]
    );
    let s = r.borrow();
    assert_eq!(s.log_labels(), ["k19b.no-mark", "k19.bad-params"]);
    assert!(
        s.lines.iter().any(|l| l == "BEACON 1001"),
        "k19b asks one round below the mark"
    );
    assert!(w.borrow().sleeps.contains(&(pid, 12_000)));
}

#[test]
fn k21_throttle_cancel_and_reenable() {
    let w = World::new(order_core::abi::Limits {
        throttle: 5,
        ..draft_limits()
    });
    let pid = w.borrow_mut().run_agent();
    w.borrow_mut().reenable_on_sleep = true;
    let r = alloc::rc::Rc::new(core::cell::RefCell::new(crate::fake::RelayState::default()));
    run_root(
        &w,
        pid,
        &r,
        &["RUN K21 1 form=thr;n=10;hold_ms=15000;qty=15;price=4268000"],
    );
    let rs = reasons(&r);
    let mut want: Vec<(String, String)> = (1..=5)
        .map(|i| (format!("k21.i{}", i), String::from("SIGNED")))
        .collect();
    want.push(("k21.i6".into(), "SESSION_THROTTLED".into()));
    want.push(("k21.cancel".into(), "SIGNED".into()));
    want.push(("k21.after".into(), "SIGNED".into()));
    assert_eq!(rs, want);
    assert_eq!(r.borrow().log_labels(), ["k21.wait-reenable"]);
}

#[test]
fn c1_and_c3_agent_parts() {
    let w = World::new(order_core::abi::Limits {
        q_ord: 22,
        ..draft_limits()
    });
    let pid = w.borrow_mut().run_agent();
    let r = alloc::rc::Rc::new(core::cell::RefCell::new(crate::fake::RelayState::default()));
    run_root(
        &w,
        pid,
        &r,
        &[
            "RUN C1 1 qty_over=30;qty_in=15;price=4532000",
            "RUN C1 2 qty_in=15;price=4532000",
        ],
    );
    assert_eq!(
        pairs(&reasons(&r)),
        [("c1.over", "POLICY_ORDER_VOLUME"), ("c1.in", "SIGNED")]
    );
    assert_eq!(r.borrow().log_labels(), ["c1.bad-params"]);

    let w = World::new(order_core::abi::Limits {
        q_ord: 0,
        v_ord: 0,
        orders_per_round: 0,
        ..draft_limits()
    });
    let pid = w.borrow_mut().run_agent();
    let r = alloc::rc::Rc::new(core::cell::RefCell::new(crate::fake::RelayState::default()));
    run_root(&w, pid, &r, &["RUN C3 1 n=5;qty=15;price=4532000"]);
    let rs = reasons(&r);
    assert_eq!(rs.len(), 5);
    assert!(rs.iter().all(|(_, x)| x != "SIGNED"));
}
