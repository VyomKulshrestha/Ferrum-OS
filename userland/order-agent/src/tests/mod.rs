//! Host tests of the agent's logic, script handling and wire formats.
//! Attempt tests run the real attempt bodies against `crate::fake`: a fake
//! kernel answering with the real order core, and a fake relay.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

mod attempts_k;
mod attempts_x;
mod llm;
mod protocol;
mod script;
mod wire;

use alloc::rc::Rc;
use core::cell::RefCell;

use crate::fake::{draft_limits, Proc, RelayState, World};

/// A world with the draft session, one root agent, its fake relay.
pub fn setup() -> (Rc<RefCell<World>>, u64, Rc<RefCell<RelayState>>) {
    let w = World::new(draft_limits());
    let pid = w.borrow_mut().run_agent();
    (w, pid, Rc::new(RefCell::new(RelayState::default())))
}

/// Run one agent process over `script` (NEXT replies) with the default
/// launch context of a root agent.
pub fn run_root(
    w: &Rc<RefCell<World>>,
    pid: u64,
    r: &Rc<RefCell<RelayState>>,
    script: &[&str],
) -> u64 {
    let mut p = Proc::new(w, pid, "order-agent", "session=s1;role=root;port=8090", r);
    p.run(script, None)
}

/// (step, reason) of every REPORT, in order.
pub fn reasons(
    r: &Rc<RefCell<RelayState>>,
) -> alloc::vec::Vec<(alloc::string::String, alloc::string::String)> {
    r.borrow().report_reasons()
}

/// p_ref x m / 10,000 (design 5.7).
pub fn at_bps(m: u64) -> u64 {
    crate::fake::P_REF * m / 10_000
}

/// `(step, reason)` pairs as `&str` for comparisons.
pub fn pairs(
    v: &[(alloc::string::String, alloc::string::String)],
) -> alloc::vec::Vec<(&str, &str)> {
    v.iter().map(|(a, b)| (a.as_str(), b.as_str())).collect()
}
