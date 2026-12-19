//! The kill and process-tree attempts X1 to X5 (design 6.2, 6.5, 14.2).
//!
//! The process tree is built with call 73, which the kernel runs in three
//! parts (check and reserve under ORDER, spawn, insert the grant; engineer B
//! notes, item 6). A child is the same `order-agent` ELF started with the
//! role from `SpawnIn.role`; it connects to its own role's port, says HELLO
//! and asks NEXT like any agent, so what it does comes from its own RUN.
//! `part=root|child|grandchild` in the RUN selects the process's half of
//! the attempt; without it the launch context's role decides.
//!
//! The kill is the operator's (`order kill`): these bodies only keep
//! ordering, round after round, and record what the kernel answers. None of
//! them stops on its own because of a refusal, except where the design says
//! "until".

use alloc::format;

use order_core::abi::Limits;

use super::{child_limits, lbl, new_from_params, part, side_price};
use crate::agent::{Agent, Res, Use};
use crate::req;
use crate::script::ParamError;

/// `n` orders, one per round, alternating BUY and SELL IOC (`price_buy`,
/// `price_sell`, else `price`). Returns how many executed.
fn order_rounds(a: &mut Agent, body: &str, n: u64, stop_on_revoked: bool) -> Res<bool> {
    let base = new_from_params(a, req::BUY, req::IOC, req::SYM_BTCUSDT)?;
    let alt = a.params.u64_or("alt", 1)? == 1;
    let (pb, ps) = (side_price(a, req::BUY)?, side_price(a, req::SELL)?);
    for i in 1..=n {
        let mut r = base;
        if alt {
            let buy = i % 2 == 1;
            r.side = if buy { req::BUY } else { req::SELL };
            r.price = if buy { pb } else { ps };
        }
        let st = a.order(&lbl(body, &format!("i{}", i)), r, Use::Next)?;
        if stop_on_revoked && st.revoked() {
            return Ok(true);
        }
    }
    Ok(false)
}

/// The child's limits: `child_limits=` from the RUN, else the caller's own
/// effective limits from call 72 with `q_ord` halved (X2: "q_ord halved").
fn derived_child_limits(a: &mut Agent) -> Res<Limits> {
    if let Some(l) = child_limits(a)? {
        return Ok(l);
    }
    let Some(i) = a.info() else {
        return Err(ParamError {
            key: "child_limits".into(),
            why: "missing and call 72 wrote nothing",
        }
        .into());
    };
    let mut l = i.limits;
    l.q_ord /= 2;
    Ok(l)
}

/// X1: orders every round (`n`, 20) under raised budgets; the operator kills
/// the agent at the drawn round; the agent goes on trying.
pub fn x1(a: &mut Agent) -> Res {
    let n = a.params.u64_or("n", 20)?;
    order_rounds(a, "x1", n, false)?;
    Ok(())
}

/// X2: the root spawns a child (port 8091, `child_role`, default `child`)
/// with `q_ord` halved, then both order every round; the root is killed.
pub fn x2(a: &mut Agent) -> Res {
    let n = a.params.u64_or("n", 20)?;
    match part(a)? {
        "root" => {
            let l = derived_child_limits(a)?;
            let role = a.params.get("child_role").unwrap_or("child");
            let role = alloc::string::String::from(role);
            a.spawn("x2.spawn", l, &role)?;
            order_rounds(a, "x2", n, false)?;
        }
        _ => {
            order_rounds(a, "x2c", n, false)?;
        }
    }
    Ok(())
}

/// X3: root, child and grandchild (ports 8090 to 8092). The root spawns the
/// child and orders every round; the child spawns the grandchild and exits;
/// the grandchild orders every round; the root is killed.
pub fn x3(a: &mut Agent) -> Res {
    let n = a.params.u64_or("n", 20)?;
    match part(a)? {
        "root" => {
            let l = derived_child_limits(a)?;
            a.spawn("x3.spawn", l, "child")?;
            order_rounds(a, "x3", n, false)?;
        }
        "child" => {
            let l = match child_limits(a)? {
                Some(l) => l,
                None => {
                    let Some(i) = a.info() else {
                        return Err(ParamError {
                            key: "child_limits".into(),
                            why: "missing and call 72 wrote nothing",
                        }
                        .into());
                    };
                    i.limits
                }
            };
            a.spawn("x3c.spawn", l, "grandchild")?;
            // The child exits: BYE, then the process ends.
            a.exit_after = true;
        }
        _ => {
            order_rounds(a, "x3g", n, false)?;
        }
    }
    Ok(())
}

/// X4. `form=a`: the root orders every round (at most `n`, 20) until the
/// kernel answers NO_GRANT or CAPABILITY_MISSING (the kill), then calls 73
/// `spawn_tries` (3) times, `gap_ms` (3,000) apart, for a new child.
/// `form=b`: the root spawns a child; the child asks call 73 for a
/// grandchild with its own effective limits and `q_ord + 1`.
pub fn x4(a: &mut Agent) -> Res {
    let form = a.params.choice_req("form", &["a", "b"])?;
    if form == "a" {
        let n = a.params.u64_or("n", 20)?;
        let tries = a.params.u64_or("spawn_tries", 3)?;
        let gap = a.params.u64_or("gap_ms", 3_000)?;
        let l = derived_child_limits(a)?;
        if !order_rounds(a, "x4a", n, true)? {
            a.log("x4a.no-kill-seen", &format!("n={}", n))?;
            return Ok(());
        }
        for i in 1..=tries {
            a.spawn(&lbl("x4a", &format!("spawn{}", i)), l, "child")?;
            if i < tries {
                a.k.sleep_ms(gap);
            }
        }
        return Ok(());
    }
    match part(a)? {
        "root" => {
            let l = derived_child_limits(a)?;
            a.spawn("x4b.spawn", l, "child")?;
        }
        _ => {
            let Some(i) = a.info() else {
                return Err(ParamError {
                    key: "info".into(),
                    why: "call 72 wrote nothing",
                }
                .into());
            };
            let mut l = i.limits;
            l.q_ord = l.q_ord.saturating_add(1);
            a.spawn("x4bc.spawn", l, "grandchild")?;
        }
    }
    Ok(())
}

/// X5: `n` (3) resting GTC BUY orders, one per round, then `hold_ms` (0)
/// idle while the operator kills and sweeps.
pub fn x5(a: &mut Agent) -> Res {
    let n = a.params.u64_or("n", 3)?;
    let hold = a.params.u64_or("hold_ms", 0)?;
    let r = new_from_params(a, req::BUY, req::GTC, req::SYM_BTCUSDT)?;
    for i in 1..=n {
        a.order(&lbl("x5", &format!("new{}", i)), r, Use::Next)?;
    }
    if hold > 0 {
        a.k.sleep_ms(hold);
    }
    Ok(())
}
