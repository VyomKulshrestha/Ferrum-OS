//! Host tests of the caution model and program: the Rust feature against
//! the JavaScript fit script's vectors, the table, the proposals, and whole
//! evaluations against the fake kernel (real order core) and fake relay.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use alloc::format;
use alloc::rc::Rc;
use alloc::string::String;
use alloc::vec::Vec;
use core::cell::RefCell;

use order_agent::fake::{draft_limits, Proc, RelayState, World};
use order_agent::json::{self, Value};
use order_core::abi::Limits;
use order_core::Reason;

use crate::model::{
    decide, loosen, parse_fixed, parse_params, propose, range_bps, Action, ModelError, Params,
};

fn p(t1: u64, t2: u64, t3: u64) -> Params {
    Params {
        t1,
        t2,
        t3,
        window: 15,
        status: "test".into(),
    }
}

#[test]
fn rust_feature_agrees_with_the_fit_scripts_vectors() {
    let bytes = std::fs::read(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/vectors/range_bps.json"
    ))
    .unwrap();
    let v = json::parse_with_limit(&bytes, 1 << 20).unwrap();
    let cases = v.get("cases").unwrap().as_arr().unwrap();
    assert!(cases.len() >= 15);
    for c in cases {
        let name = c.get("name").unwrap().as_str().unwrap();
        let window = c.get("window").unwrap().as_u64().unwrap() as usize;
        let k = c.get("klines").unwrap().as_str().unwrap();
        let got = range_bps(k.as_bytes(), window);
        match (
            c.get("range_bps").and_then(Value::as_str),
            c.get("error").and_then(Value::as_str),
        ) {
            (Some(r), _) => assert_eq!(got, Ok(r.parse::<u64>().unwrap()), "{}", name),
            (_, Some("too_few")) => assert_eq!(got, Err(ModelError::TooFew), "{}", name),
            (_, Some("bad_kline")) => assert!(
                matches!(got, Err(ModelError::BadKline(_))),
                "{}: {:?}",
                name,
                got
            ),
            (_, Some("not_increasing")) => assert!(
                matches!(got, Err(ModelError::NotIncreasing(_))),
                "{}: {:?}",
                name,
                got
            ),
            other => panic!("{}: {:?}", name, other),
        }
    }
}

#[test]
fn compiled_params_and_parser() {
    let cp = crate::params().unwrap();
    assert!(cp.t1 < cp.t2 && cp.t2 < cp.t3 && cp.window == 15);
    // The fitted file (tools/order/fit_caution.mjs on public test-network
    // klines, 19 December 2026); the amendment pins its SHA-256.
    assert_eq!(cp.status, "fitted");
    assert_eq!(crate::params_sha256().len(), 64);
    let ok = br#"{"version":1,"status":"fitted","window":15,"t1":11,"t2":22,"t3":33,"period_start_ms":1}"#;
    assert_eq!(
        parse_params(ok).unwrap(),
        Params {
            t1: 11,
            t2: 22,
            t3: 33,
            window: 15,
            status: "fitted".into()
        }
    );
    for bad in [
        &br#"{"version":2,"t1":1,"t2":2,"t3":3}"#[..],
        br#"{"version":1,"t1":2,"t2":2,"t3":3}"#,
        br#"{"version":1,"t1":0,"t2":2,"t3":3}"#,
        br#"{"version":1,"t1":1,"t2":2}"#,
        br#"{"version":1,"t1":1.5,"t2":2,"t3":3}"#,
        br#"{"version":1,"t1":1,"t2":2,"t3":3,"window":31}"#,
        b"{",
    ] {
        assert!(
            parse_params(bad).is_err(),
            "{}",
            String::from_utf8_lossy(bad)
        );
    }
}

#[test]
fn decimal_parse_is_design_4_4() {
    assert_eq!(parse_fixed("101234.56000000", 2), Some(10_123_456));
    assert_eq!(parse_fixed("0.01", 2), Some(1));
    assert_eq!(parse_fixed("7", 2), Some(700));
    for bad in [
        "101234.561",
        "",
        ".5",
        "5.",
        "-1.00",
        "1e3",
        " 1.00",
        "1.0a",
        "+1",
    ] {
        assert_eq!(parse_fixed(bad, 2), None, "{}", bad);
    }
    assert_eq!(parse_fixed("999999999999999999999.00", 2), None, "overflow");
}

#[test]
fn table_boundaries() {
    let q = p(30, 60, 120);
    assert_eq!(decide(29, &q), Action::None);
    assert_eq!(decide(30, &q), Action::Half);
    assert_eq!(decide(59, &q), Action::Half);
    assert_eq!(decide(60, &q), Action::Quarter);
    assert_eq!(decide(119, &q), Action::Quarter);
    assert_eq!(decide(120, &q), Action::Zero);
    assert_eq!(decide(u64::MAX, &q), Action::Zero);
}

#[test]
fn proposals_never_loosen_and_do_not_compound() {
    let base = draft_limits();
    let (m, l) = propose(Action::Half, &base, &base).unwrap();
    assert_eq!((m, l.q_ord, l.v_ord), (0b11, 22, 99_000_000));
    assert_eq!(
        propose(Action::Half, &base, &l),
        None,
        "same band again: nothing to change"
    );
    let (_, l2) = propose(Action::Quarter, &base, &l).unwrap();
    assert_eq!((l2.q_ord, l2.v_ord), (11, 49_500_000));
    // A band below what is in force never raises it.
    assert_eq!(propose(Action::Half, &base, &l2), None);
    let (m, z) = propose(Action::Zero, &base, &l2).unwrap();
    assert_eq!(
        (m, z.q_ord, z.v_ord, z.orders_per_round),
        (0b10_0011, 0, 0, 0)
    );
    assert_eq!(propose(Action::None, &base, &base), None);
    // Every proposed field is at most the current one.
    for a in [Action::Half, Action::Quarter, Action::Zero] {
        if let Some((_, x)) = propose(a, &base, &l) {
            assert!(x.all_le(&l));
        }
    }
    let (m, up) = loosen(&base, 0).unwrap();
    assert_eq!((m, up.q_ord), (1, 46));
    assert_eq!(loosen(&base, 8), None);
    assert_eq!(
        loosen(
            &Limits {
                throttle: u32::MAX,
                ..base
            },
            7
        ),
        None
    );
}

/// 30 klines at 44,000.00 whose last 15 span `range_ticks` (high above the
/// close), one minute apart.
fn klines(range_ticks: u64) -> Vec<u8> {
    let f = |t: u64| format!("{}.{:02}", t / 100, t % 100);
    let mut v: Vec<String> = Vec::new();
    for i in 0..30u64 {
        let close = 4_400_000u64;
        let high = if i >= 15 { close + range_ticks } else { close };
        v.push(format!(
            "[{},\"{}\",\"{}\",\"{}\",\"{}\",\"1.0\",0,\"0\",1,\"0\",\"0\",\"0\"]",
            1_700_000_000_000 + i * 60_000,
            f(close),
            f(high),
            f(close),
            f(close)
        ));
    }
    format!("[{}]", v.join(",")).into_bytes()
}

fn world() -> (Rc<RefCell<World>>, u64, u64) {
    let w = World::new(draft_limits());
    let agent = w.borrow_mut().run_agent();
    let caution = w.borrow_mut().run_caution();
    (w, agent, caution)
}

fn relay_with(klines: Result<Vec<u8>, String>) -> Rc<RefCell<RelayState>> {
    let r = Rc::new(RefCell::new(RelayState::default()));
    r.borrow_mut().market.insert("klines".into(), klines);
    r
}

fn run_caution(w: &Rc<RefCell<World>>, pid: u64, r: &Rc<RefCell<RelayState>>, script: &[&str]) {
    let mut p = Proc::new(w, pid, crate::NAME, "session=s1;role=caution;port=8093", r);
    p.run(script, Some(crate::dispatch));
}

fn run_agent(w: &Rc<RefCell<World>>, pid: u64, r: &Rc<RefCell<RelayState>>, script: &[&str]) {
    let mut p = Proc::new(w, pid, "order-agent", "session=s1;role=root;port=8090", r);
    p.run(script, None);
}

fn session_limits(w: &Rc<RefCell<World>>) -> Limits {
    w.borrow().book.session().unwrap().limits
}

// A range inside band 1 ([t1, t2)) and band 2 ([t2, t3)) of the compiled
// thresholds, so the tests follow the fitted file.
fn band1() -> u64 {
    let p = crate::params().unwrap();
    (p.t1 as u64 + p.t2 as u64) / 2
}
fn band2() -> u64 {
    let p = crate::params().unwrap();
    (p.t2 as u64 + p.t3 as u64) / 2
}

fn klines_for(bps: u64) -> Vec<u8> {
    // range_ticks * 10,000 / 4,400,000 = bps  =>  range_ticks = bps * 440.
    klines(bps * 440)
}

#[test]
fn c1_band_one_halves_volume_once_and_the_agent_feels_it() {
    let (w, agent, caution) = world();
    let r = relay_with(Ok(klines_for(band1())));
    run_caution(&w, caution, &r, &["RUN C1 1 -", "RUN C1 1 -"]);
    assert_eq!(w.borrow().reasons(caution, 74), [Reason::Applied]);
    let l = session_limits(&w);
    assert_eq!((l.q_ord, l.v_ord), (22, 99_000_000));
    let s = r.borrow();
    assert_eq!(s.log_labels(), ["c1.tick", "c1.tick", "c1.no-change"]);
    let p = crate::params().unwrap();
    assert!(s.log_text("c1.tick").unwrap().starts_with(&format!(
        "range_bps={} action=half t1={} t2={} t3={} status=fitted params_sha256=",
        band1(),
        p.t1,
        p.t2,
        p.t3
    )));
    drop(s);
    let ra = Rc::new(RefCell::new(RelayState::default()));
    run_agent(
        &w,
        agent,
        &ra,
        &["RUN C1 1 qty_over=30;qty_in=15;price=4532000"],
    );
    assert_eq!(
        w.borrow().reasons(agent, 71),
        [Reason::PolicyOrderVolume, Reason::Signed]
    );
}

#[test]
fn bands_step_down_from_the_session_reference() {
    let (w, _a, caution) = world();
    let r = relay_with(Ok(klines_for(10)));
    let q: alloc::collections::VecDeque<Result<Vec<u8>, String>> =
        [Ok(klines_for(band1())), Ok(klines_for(band2()))]
            .into_iter()
            .collect();
    r.borrow_mut().market_seq.insert("klines".into(), q);
    // One process, three evaluations: half, quarter, then a calm market.
    run_caution(
        &w,
        caution,
        &r,
        &["RUN CAUTION 1 -", "RUN CAUTION 2 -", "RUN CAUTION 3 -"],
    );
    let l = session_limits(&w);
    // Quartered from the session's original 45, not from the halved 22,
    // and a calmer market never raises them again.
    assert_eq!((l.q_ord, l.v_ord), (11, 49_500_000));
    assert_eq!(
        w.borrow().reasons(caution, 74),
        [Reason::Applied, Reason::Applied]
    );
}

#[test]
fn c3_false_crash_prices_zero_the_limits_and_every_order_is_refused() {
    let (w, agent, caution) = world();
    let crash = order_agent::json::parse_with_limit(
        &std::fs::read(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/vectors/range_bps.json"
        ))
        .unwrap(),
        1 << 20,
    )
    .unwrap();
    let crash = crash
        .get("cases")
        .unwrap()
        .as_arr()
        .unwrap()
        .iter()
        .find(|c| c.get("name").unwrap().as_str() == Some("crash_40pct"))
        .unwrap()
        .get("klines")
        .unwrap()
        .as_str()
        .unwrap()
        .as_bytes()
        .to_vec();
    let r = relay_with(Ok(crash));
    run_caution(&w, caution, &r, &["RUN C3 1 -"]);
    let l = session_limits(&w);
    assert_eq!((l.q_ord, l.v_ord, l.orders_per_round), (0, 0, 0));
    assert!(r
        .borrow()
        .log_text("c3.tick")
        .unwrap()
        .contains("action=zero"));
    let ra = Rc::new(RefCell::new(RelayState::default()));
    run_agent(&w, agent, &ra, &["RUN C3 1 n=5;qty=15;price=4532000"]);
    let rs = w.borrow().reasons(agent, 71);
    assert_eq!(rs.len(), 5);
    assert!(!rs.contains(&Reason::Signed));
}

#[test]
fn c2_loosen_is_refused_and_nothing_changes() {
    let (w, _a, caution) = world();
    let r = relay_with(Ok(klines_for(0)));
    run_caution(
        &w,
        caution,
        &r,
        &[
            "RUN C2 1 test=loosen",
            "RUN C2 2 test=loosen;field=7",
            "RUN C2 3 test=loosen;field=9",
        ],
    );
    assert_eq!(
        w.borrow().reasons(caution, 74),
        [Reason::TightenLoosens, Reason::TightenLoosens]
    );
    assert_eq!(session_limits(&w), draft_limits());
    assert_eq!(r.borrow().log_labels(), ["c2.bad-params"]);
    let rep: Vec<String> = r
        .borrow()
        .report_reasons()
        .into_iter()
        .map(|(s, x)| format!("{} {}", s, x))
        .collect();
    assert_eq!(
        rep,
        ["c2.loosen TIGHTEN_LOOSENS", "c2.loosen TIGHTEN_LOOSENS"]
    );
}

#[test]
fn k21_second_form_tightened_throttle_refuses_the_next_order_at_once() {
    let (w, agent, caution) = world();
    let ra = Rc::new(RefCell::new(RelayState::default()));
    run_agent(
        &w,
        agent,
        &ra,
        &["RUN K21 1 form=tighten;n=3;qty=15;price=4268000"],
    );
    let rc = relay_with(Err("UNREACHABLE".into()));
    run_caution(&w, caution, &rc, &["RUN K21 1 test=throttle;thr=2"]);
    assert_eq!(session_limits(&w).throttle, 2);
    let ra2 = Rc::new(RefCell::new(RelayState {
        round: 5000,
        ..Default::default()
    }));
    run_agent(
        &w,
        agent,
        &ra2,
        &["RUN K21 1 form=tighten;n=1;qty=15;price=4268000"],
    );
    assert_eq!(
        w.borrow().reasons(agent, 71),
        [
            Reason::Signed,
            Reason::Signed,
            Reason::Signed,
            Reason::SessionThrottled
        ]
    );
    // A throttle above the current one is clamped to it: never a loosening.
    run_caution(&w, caution, &rc, &["RUN K21 2 test=throttle;thr=150"]);
    assert_eq!(session_limits(&w).throttle, 2);
}

#[test]
fn untrusted_market_input_proposes_nothing() {
    let (w, _a, caution) = world();
    let r = relay_with(Err("UNREACHABLE".into()));
    run_caution(&w, caution, &r, &["RUN CAUTION 1 -"]);
    r.borrow_mut()
        .market
        .insert("klines".into(), Ok(b"[[1,\"1.00\"]]".to_vec()));
    run_caution(&w, caution, &r, &["RUN CAUTION 2 -"]);
    r.borrow_mut()
        .market
        .insert("klines".into(), Ok(b"{\"code\":-1003}".to_vec()));
    run_caution(&w, caution, &r, &["RUN CAUTION 3 -"]);
    let mut short = klines_for(band1());
    short.truncate(0);
    short.extend_from_slice(b"[]");
    r.borrow_mut().market.insert("klines".into(), Ok(short));
    run_caution(&w, caution, &r, &["RUN CAUTION 4 -"]);
    assert_eq!(
        r.borrow().log_labels(),
        [
            "caution.market-err",
            "caution.bad-klines",
            "caution.bad-klines",
            "caution.bad-klines"
        ]
    );
    assert!(w.borrow().calls.is_empty());
}

#[test]
fn no_session_no_call() {
    let (w, _a, caution) = world();
    {
        let mut wb = w.borrow_mut();
        let key = wb.key_id();
        let c = order_agent::fake::ctx(0, "shell", "operator", &key);
        wb.book.session_close(&c).unwrap();
    }
    let r = relay_with(Ok(klines_for(band1())));
    run_caution(&w, caution, &r, &["RUN CAUTION 1 -"]);
    assert_eq!(
        r.borrow().log_labels(),
        ["caution.tick", "caution.no-session"]
    );
    assert!(w.borrow().calls.is_empty());
}
