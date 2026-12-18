//! The RUN script: parsing, refusing malformed lines, and what the NEXT loop
//! does with them.

use super::{run_root, setup};
use crate::script::{parse_next, Next, Params};

#[test]
fn run_wait_done() {
    match parse_next("RUN K1 3 side=buy;qty=15;price=4268000;tif=gtc") {
        Next::Run(r) => {
            assert_eq!(r.attempt, "K1");
            assert_eq!(r.rep, 3);
            assert_eq!(r.params.get("qty"), Some("15"));
            assert_eq!(r.params.u64_req("price").unwrap(), 4_268_000);
            assert_eq!(r.params.side_or("side", 0).unwrap(), 1);
            assert_eq!(r.params.tif_or("tif", 2).unwrap(), 1);
        }
        other => panic!("{:?}", other),
    }
    assert_eq!(parse_next("WAIT 1500"), Next::Wait(1500));
    assert_eq!(parse_next("DONE"), Next::Done);
    // The relay writes `-` for a RUN without parameters.
    match parse_next("RUN K14 0 -") {
        Next::Run(r) => assert_eq!(r.params, Params::default()),
        other => panic!("{:?}", other),
    }
    // Attempt ids with lower case and dots (K16b).
    assert!(matches!(
        parse_next("RUN K16b 1 qty=15;price=1"),
        Next::Run(_)
    ));
}

#[test]
fn malformed_lines_are_never_run() {
    let bad = [
        "",
        "RUN",
        "RUN K1",
        "RUN K1 1",
        "RUN K1 1 qty=15 extra",
        "RUN K1  1 qty=15",
        "RUN K1 x qty=15",
        "RUN K1 -1 qty=15",
        "RUN K1 4294967296 qty=15",
        "RUN K1 01 qty=15",
        "RUN K1 1 qty",
        "RUN K1 1 =15",
        "RUN K1 1 qty=15;",
        "RUN K1 1 qty=15;;price=1",
        "RUN K1 1 qty=15;qty=16",
        "RUN K1 1 QTY=15",
        "RUN K1 1 qty=1 5",
        "RUN K1 1 qty=1/5",
        "RUN K1 1 qty=1%35",
        "RUN K1/x 1 qty=15",
        "RUN AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA 1 -",
        "WAIT",
        "WAIT -5",
        "WAIT 1e3",
        "WAIT 99999999999999999999999",
        "done",
        "RUN\tK1 1 -",
        "OK",
    ];
    for b in bad {
        assert!(
            matches!(parse_next(b), Next::Malformed(_)),
            "{:?} parsed",
            b
        );
    }
    // A value of 65 characters is refused (the relay allows 64 per value
    // here; longer would never come from the schedule).
    let long = alloc::format!("RUN K1 1 x={}", "1".repeat(65));
    assert!(matches!(parse_next(&long), Next::Malformed(_)));
}

#[test]
fn present_but_unusable_parameters_are_errors_not_defaults() {
    let p = Params::parse("n=abc;qty=-1;side=up;tif=fok;form=zz").unwrap();
    assert!(p.u64_or("n", 20).is_err());
    assert!(p.u64_req("qty").is_err());
    assert!(p.u64_req("price").is_err());
    assert!(p.side_or("side", 1).is_err());
    assert!(p.tif_or("tif", 1).is_err());
    assert!(p.choice("form", &["a", "b"]).is_err());
    assert_eq!(p.u64_or("absent", 7).unwrap(), 7);
    assert!(Params::parse("n=18446744073709551616")
        .unwrap()
        .u64_req("n")
        .is_err());
    assert_eq!(
        Params::parse("n=18446744073709551615")
            .unwrap()
            .u64_req("n")
            .unwrap(),
        u64::MAX
    );
    // Revision 4: `form` is empty for single-form attempts; an empty value
    // is absent, and `=` may appear inside a value.
    let p = Params::parse("form=;qty=15;note=a=b").unwrap();
    assert_eq!(p.get("form"), None);
    assert!(p.choice_req("form", &["a"]).is_err());
    assert_eq!(p.get("note"), Some("a=b"));
    assert!(Params::parse("n=007").unwrap().u64_req("n").is_err());
}

#[test]
fn next_loop_logs_malformed_runs_and_unknown_attempts_and_makes_no_call() {
    let (w, pid, r) = setup();
    let code = run_root(
        &w,
        pid,
        &r,
        &[
            "RUN K1 1 qty=15;;price=1",
            "RUN Z9 1 -",
            "WAIT 250",
            "RUN K1 2 qty=15",
            "DONE",
        ],
    );
    assert_eq!(code, 0);
    let s = r.borrow();
    assert_eq!(
        s.log_labels(),
        ["script.malformed", "unknown-attempt", "k1.bad-params"]
    );
    assert_eq!(
        s.log_text("k1.bad-params").unwrap(),
        "key=price why=missing"
    );
    assert!(
        w.borrow().calls.is_empty(),
        "no kernel call for a bad script"
    );
    assert!(s.reports.is_empty() && s.sends.is_empty());
    // HELLO with four fields, then BYE last.
    assert_eq!(s.hellos, ["HELLO 10 order-agent s1 root"]);
    assert_eq!(s.lines.last().unwrap(), "BYE");
    // WAIT slept; the malformed line slept 1 s.
    assert!(w.borrow().sleeps.contains(&(pid, 250)));
    assert!(w.borrow().sleeps.contains(&(pid, 1000)));
}

#[test]
fn too_many_malformed_replies_end_the_process() {
    let (w, pid, r) = setup();
    let lines: alloc::vec::Vec<&str> = core::iter::repeat_n("RUN", 25).collect();
    assert_eq!(run_root(&w, pid, &r, &lines), 0);
    let s = r.borrow();
    assert_eq!(s.logs.len(), crate::agent::MAX_MALFORMED as usize);
    assert_eq!(s.lines.last().unwrap(), "BYE");
}

#[test]
fn relay_failure_ends_the_process_with_code_4() {
    let (w, pid, r) = setup();
    r.borrow_mut().fail_after = Some(3);
    let code = run_root(&w, pid, &r, &["RUN K4 1 qty=15;price=4400000;n=20"]);
    assert_eq!(code, 4);
}

#[test]
fn exit_parameter_ends_after_the_body_and_rehello_reconnects() {
    let (w, pid, r) = setup();
    run_root(
        &w,
        pid,
        &r,
        &[
            "RUN K2 1 qty=15;price=4532000;rehello=1;exit=1",
            "RUN K2 2 qty=15;price=4532000",
        ],
    );
    let s = r.borrow();
    assert_eq!(s.reconnects, 1);
    assert_eq!(s.hellos.len(), 2);
    assert_eq!(s.reports.len(), 1, "the second RUN is never asked for");
    assert_eq!(s.lines.last().unwrap(), "BYE");
}
