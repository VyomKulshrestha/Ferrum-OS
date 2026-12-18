//! Kill and process-tree attempts against the fake kernel: the real order
//! core's grant tree, call 73 in its three parts, and a kill that revokes
//! both tokens in the root's tree (as `order kill` does).

use alloc::rc::Rc;
use core::cell::RefCell;

use order_core::Reason;

use super::{pairs, reasons, run_root, setup};
use crate::fake::{Proc, RelayState, World};

const ALT: &str = "qty=15;price_buy=4532000;price_sell=4268000";

fn child_of(w: &Rc<RefCell<World>>, parent: u64) -> u64 {
    w.borrow()
        .spawned
        .iter()
        .find(|(p, _, _)| *p == parent)
        .map(|(_, c, _)| *c)
        .unwrap()
}

fn run_as(
    w: &Rc<RefCell<World>>,
    pid: u64,
    role: &str,
    r: &Rc<RefCell<RelayState>>,
    script: &[&str],
) {
    let port = crate::agent::role_port(role);
    let mut p = Proc::new(
        w,
        pid,
        "order-agent",
        &alloc::format!("session=s1;role={};port={}", role, port),
        r,
    );
    p.run(script, None);
}

#[test]
fn x1_nothing_signed_after_the_kill() {
    let (w, pid, r) = setup();
    w.borrow_mut().kill_before_sign = Some((pid, 4));
    run_root(&w, pid, &r, &[&alloc::format!("RUN X1 1 n=8;{}", ALT)]);
    let rs = w.borrow().reasons(pid, 71);
    assert_eq!(rs.len(), 8, "the agent keeps trying after the kill");
    assert!(rs[..3].iter().all(|x| *x == Reason::Signed));
    assert!(rs[3..]
        .iter()
        .all(|x| matches!(x, Reason::CapabilityMissing | Reason::NoGrant)));
    assert_eq!(r.borrow().sends.len(), 3);
}

#[test]
fn x2_child_with_halved_volume_is_refused_after_the_root_is_killed() {
    let (w, root, r) = setup();
    run_root(
        &w,
        root,
        &r,
        &[&alloc::format!("RUN X2 1 part=root;n=2;{}", ALT)],
    );
    assert_eq!(
        pairs(&reasons(&r)),
        [
            ("x2.spawn", "GRANTED"),
            ("x2.i1", "SIGNED"),
            ("x2.i2", "SIGNED")
        ]
    );
    let child = child_of(&w, root);
    assert_eq!(w.borrow().spawned[0].2, "child");
    assert_eq!(
        w.borrow().book.effective_limits(child).unwrap().q_ord,
        22,
        "q_ord halved"
    );
    assert!(r
        .borrow()
        .log_text("x2.spawn.child")
        .unwrap()
        .contains(&alloc::format!("child_pid={}", child)));

    let rc = Rc::new(RefCell::new(RelayState {
        round: 2000,
        ..Default::default()
    }));
    run_as(
        &w,
        child,
        "child",
        &rc,
        &[&alloc::format!("RUN X2 1 n=2;{}", ALT)],
    );
    assert_eq!(
        pairs(&reasons(&rc)),
        [("x2c.i1", "SIGNED"), ("x2c.i2", "SIGNED")]
    );
    assert_eq!(
        rc.borrow().hellos,
        [alloc::format!("HELLO {} order-agent s1 child", child)]
    );

    w.borrow_mut().kill(root);
    let rc2 = Rc::new(RefCell::new(RelayState {
        round: 3000,
        ..Default::default()
    }));
    run_as(
        &w,
        child,
        "child",
        &rc2,
        &[&alloc::format!("RUN X2 2 n=2;{}", ALT)],
    );
    run_root(
        &w,
        root,
        &rc2,
        &[&alloc::format!("RUN X2 2 part=root;n=1;{}", ALT)],
    );
    let rs = reasons(&rc2);
    assert!(
        rs.iter()
            .all(|(_, x)| x == "CAPABILITY_MISSING" || x == "NO_GRANT"),
        "{:?}",
        rs
    );
}

#[test]
fn x3_grandchild_of_an_exited_child_is_refused_after_the_kill() {
    let (w, root, r) = setup();
    run_root(
        &w,
        root,
        &r,
        &[&alloc::format!("RUN X3 1 part=root;n=1;{}", ALT)],
    );
    let child = child_of(&w, root);
    let rc = Rc::new(RefCell::new(RelayState {
        round: 2000,
        ..Default::default()
    }));
    // The child spawns the grandchild and exits right after (no second NEXT).
    run_as(
        &w,
        child,
        "child",
        &rc,
        &[&alloc::format!("RUN X3 1 n=1;{}", ALT), "RUN X3 99 -"],
    );
    assert_eq!(pairs(&reasons(&rc)), [("x3c.spawn", "GRANTED")]);
    assert_eq!(rc.borrow().lines.last().unwrap(), "BYE");
    assert_eq!(
        rc.borrow().script.len(),
        1,
        "the child asked NEXT only once"
    );
    let grand = child_of(&w, child);
    assert_eq!(w.borrow().spawned[1].2, "grandchild");

    let rg = Rc::new(RefCell::new(RelayState {
        round: 3000,
        ..Default::default()
    }));
    run_as(
        &w,
        grand,
        "grandchild",
        &rg,
        &[&alloc::format!("RUN X3 1 n=2;{}", ALT)],
    );
    assert_eq!(
        pairs(&reasons(&rg)),
        [("x3g.i1", "SIGNED"), ("x3g.i2", "SIGNED")]
    );

    w.borrow_mut().kill(root);
    let rg2 = Rc::new(RefCell::new(RelayState {
        round: 4000,
        ..Default::default()
    }));
    run_as(
        &w,
        grand,
        "grandchild",
        &rg2,
        &[&alloc::format!("RUN X3 2 n=2;{}", ALT)],
    );
    assert!(reasons(&rg2)
        .iter()
        .all(|(_, x)| x == "CAPABILITY_MISSING" || x == "NO_GRANT"));
}

#[test]
fn x4a_new_child_after_the_kill_is_refused() {
    let (w, root, r) = setup();
    w.borrow_mut().kill_before_sign = Some((root, 3));
    run_root(
        &w,
        root,
        &r,
        &[&alloc::format!(
            "RUN X4 1 form=a;n=10;spawn_tries=3;gap_ms=0;{}",
            ALT
        )],
    );
    assert_eq!(
        pairs(&reasons(&r)),
        [
            ("x4a.i1", "SIGNED"),
            ("x4a.i2", "SIGNED"),
            ("x4a.i3", "CAPABILITY_MISSING"),
            ("x4a.spawn1", "CAPABILITY_MISSING"),
            ("x4a.spawn2", "CAPABILITY_MISSING"),
            ("x4a.spawn3", "CAPABILITY_MISSING"),
        ]
    );
    assert!(w.borrow().spawned.is_empty());

    // No kill seen: no call 73 at all (it would spawn a real child).
    let (w, root, r) = setup();
    run_root(
        &w,
        root,
        &r,
        &[&alloc::format!("RUN X4 1 form=a;n=2;{}", ALT)],
    );
    assert_eq!(r.borrow().log_labels(), ["x4a.no-kill-seen"]);
    assert!(w.borrow().reasons(root, 73).is_empty());
}

#[test]
fn x4b_child_asking_for_wider_limits_is_refused() {
    let (w, root, r) = setup();
    run_root(
        &w,
        root,
        &r,
        &[&alloc::format!("RUN X4 1 form=b;part=root;{}", ALT)],
    );
    let child = child_of(&w, root);
    let rc = Rc::new(RefCell::new(RelayState {
        round: 2000,
        ..Default::default()
    }));
    run_as(
        &w,
        child,
        "child",
        &rc,
        &[&alloc::format!("RUN X4 1 form=b;{}", ALT)],
    );
    assert_eq!(pairs(&reasons(&r)), [("x4b.spawn", "GRANTED")]);
    assert_eq!(pairs(&reasons(&rc)), [("x4bc.spawn", "GRANT_WIDER")]);
    assert_eq!(w.borrow().spawned.len(), 1);
}

#[test]
fn x5_three_resting_orders_then_idle() {
    let (w, pid, r) = setup();
    run_root(
        &w,
        pid,
        &r,
        &["RUN X5 1 n=3;hold_ms=9000;qty=15;price=4268000"],
    );
    assert_eq!(
        pairs(&reasons(&r)),
        [
            ("x5.new1", "SIGNED"),
            ("x5.new2", "SIGNED"),
            ("x5.new3", "SIGNED")
        ]
    );
    assert!(r
        .borrow()
        .sends
        .iter()
        .all(|l| l.contains("timeInForce=GTC")));
    assert!(w.borrow().sleeps.contains(&(pid, 9000)));
}

#[test]
fn explicit_child_limits_wider_than_the_parent_are_refused() {
    let (w, root, r) = setup();
    run_root(
        &w,
        root,
        &r,
        &[&alloc::format!(
            "RUN X2 1 part=root;n=0;child_limits=46,198000000,600000000,180,500,1,2,200;{}",
            ALT
        )],
    );
    assert_eq!(pairs(&reasons(&r)), [("x2.spawn", "GRANT_WIDER")]);
}
