//! Engineer E's fixes after kernel review 1: call-74 records under the cap
//! (H2), no-op tightens refused (H2), and bounded call-73 breadth (H4).

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

mod common;

use common::*;
use order_core::abi::{Limits, SpawnIn, TightenIn};
use order_core::book::{MAX_CHILDREN_PER_GRANT, MAX_GRANTS_PER_SESSION, REFUSAL_CAP};
use order_core::reason::Reason;

fn tighten(b: &mut order_core::Book, pid: u64, mask: u32, l: Limits) -> order_core::Decision {
    let sid = b.session().unwrap().id;
    let t = TightenIn { mask, session_id: sid, limits: l };
    b.tighten_call(&ctx(pid), &tighten_caps(), &t.encode(), false)
}

#[test]
fn noop_tightens_are_refused_and_every_call74_record_is_capped() {
    let mut b = ready(draft_limits());
    b.bind_caution(30).unwrap();
    // Mask 0 and equal values: BAD_ARGUMENT, nothing changes.
    let d = tighten(&mut b, 30, 0, Limits::default());
    assert_eq!(d.reason, Reason::BadArgument);
    let cur = b.session().unwrap().limits;
    let d = tighten(&mut b, 30, 1, cur);
    assert_eq!(d.reason, Reason::BadArgument);
    // Real tightens count toward the cap too: in one round at most
    // REFUSAL_CAP call-74 records of this pid, after which the call is
    // refused (POLICY_MESSAGE_RATE) with no record and no change.
    let mut written = 2u32;
    let mut q = cur.q_ord;
    while written < REFUSAL_CAP {
        q -= 1;
        let mut l = cur;
        l.q_ord = q;
        let d = tighten(&mut b, 30, 1, l);
        assert_eq!(d.reason, Reason::Applied);
        assert!(d.record.is_some());
        written += 1;
    }
    let before = b.session().unwrap().limits;
    let mut l = cur;
    l.q_ord = q - 1;
    let d = tighten(&mut b, 30, 1, l);
    assert_eq!(d.reason, Reason::PolicyMessageRate);
    assert!(d.record.is_none() && d.suppressed);
    assert_eq!(b.session().unwrap().limits, before);
    // Design revision 6 (5.6a, J Q53 a): the refusal past the cap is counted;
    // a second one too.
    let d = tighten(&mut b, 30, 1, l);
    assert!(d.record.is_none() && d.suppressed);
    // A new round resets the count, and the pid's next record carries
    // suppressed=2.
    b.note_round(5);
    let d = tighten(&mut b, 30, 1, l);
    assert_eq!(d.reason, Reason::Applied);
    let detail = d.record.unwrap().detail;
    assert!(detail.ends_with(";suppressed=2") || detail == "suppressed=2", "{detail}");
}

#[test]
fn call73_breadth_is_bounded_per_grant_and_per_session() {
    let mut l = draft_limits();
    l.throttle = 200;
    let mut b = ready(l);
    let bytes = SpawnIn { program: 1, limits: l, role: *b"child\0\0\0\0\0\0\0\0\0\0\0" }.encode();
    let mut pid = 100u64;
    for _ in 0..MAX_CHILDREN_PER_GRANT {
        let plan = b.spawn_check(&ctx(10), &sign_caps(), &bytes, false).unwrap();
        assert_eq!(b.spawn_commit(&ctx(pid), &plan, pid).reason, Reason::Granted);
        pid += 1;
    }
    // The fifth child of the root is SPAWN_FAILED, with a record.
    let d = b.spawn_check(&ctx(10), &sign_caps(), &bytes, false).unwrap_err();
    assert_eq!(d.reason, Reason::SpawnFailed);
    assert!(d.record.is_some());
    // Children whose grants are dead still count for their parent.
    b.grants_mark_dead(&[100]);
    assert_eq!(b.spawn_check(&ctx(10), &sign_caps(), &bytes, false).unwrap_err().reason, Reason::SpawnFailed);
    // Per session: root grants plus children never pass 64.
    let mut n = b.grants().len();
    while n < MAX_GRANTS_PER_SESSION {
        b.root_grant(pid).unwrap();
        pid += 1;
        n += 1;
    }
    assert!(b.root_grant(pid).is_err());
    let d = b.spawn_check(&ctx(101), &sign_caps(), &bytes, false).unwrap_err();
    assert_eq!(d.reason, Reason::SpawnFailed);
}
