//! The order gate's caution program (design 6.6), `order-caution`: a ring-3
//! process holding only `cap:order:tighten`, bound by the kernel to the open
//! session. Each RUN from its relay port (8093, role `caution`) is one
//! evaluation, host-paced (normally every 60 s):
//!
//! * no `test` parameter: `MARKET klines`, the feature and the table of
//!   [`model`], call 72 for the current limits, and, if the table asks for
//!   something stricter than what is in force, call 74 (C1, C3, and the
//!   normal run);
//! * `test=loosen` (C2): call 74 proposing field `field` (default 0,
//!   `q_ord`) one above its current value;
//! * `test=throttle` with `thr=<n>` (K21, second form): call 74 proposing
//!   `throttle = min(n, current)`.
//!
//! The relay is untrusted, so the klines are too: C3 feeds false crash
//! prices on purpose. The program can make limits stricter, never looser,
//! because the kernel refuses any loosening (TIGHTEN_LOOSENS) and the
//! program never proposes one outside the C2 test.

#![cfg_attr(not(test), no_std)]
#![deny(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::float_arithmetic
)]

extern crate alloc;

pub mod model;

#[cfg(test)]
mod tests;

use alloc::format;
use alloc::string::String;

use order_agent::agent::{Agent, Res};
use sha2::{Digest, Sha256};

use model::{decide, loosen, parse_params, propose, range_bps, Params};

/// The parameters file compiled into the program (design 6.6: pinned in the
/// amendment with its SHA-256).
pub const PARAMS_JSON: &[u8] = include_bytes!("../params.json");

pub const NAME: &str = "order-caution";

pub fn params_sha256() -> String {
    order_agent::hex(&Sha256::digest(PARAMS_JSON))
}

/// The compiled-in parameters; `Err` if the file is unusable (then every
/// evaluation is LOGged as refused and nothing is proposed).
pub fn params() -> Result<Params, &'static str> {
    parse_params(PARAMS_JSON)
}

/// The caution program's dispatch (set as `Agent::dispatch`).
pub fn dispatch(a: &mut Agent) -> Res {
    let body = a.attempt.to_ascii_lowercase();
    match a.params.choice("test", &["loosen", "throttle"])? {
        Some("loosen") => test_loosen(a, &body),
        Some(_) => test_throttle(a, &body),
        None => tick(a, &body, params()),
    }
}

/// The session id and current limits from call 72, or a LOG and `None`.
fn current(a: &mut Agent, body: &str) -> Res<Option<(u64, order_core::abi::Limits)>> {
    let Some(i) = a.info() else {
        a.log(&format!("{}.no-info", body), "call 72 wrote nothing")?;
        return Ok(None);
    };
    if i.session_id == 0 {
        a.log(&format!("{}.no-session", body), "session_id=0")?;
        return Ok(None);
    }
    Ok(Some((i.session_id, i.limits)))
}

/// One evaluation of the model.
pub fn tick(a: &mut Agent, body: &str, params: Result<Params, &'static str>) -> Res {
    let sha = params_sha256();
    let p = match params {
        Ok(p) => p,
        Err(e) => {
            return a.log(
                &format!("{}.params-invalid", body),
                &format!("{} params_sha256={}", e, sha),
            )
        }
    };
    let klines = match a.r.market("klines")? {
        Ok(b) => b,
        Err(code) => return a.log(&format!("{}.market-err", body), &code),
    };
    let r = match range_bps(&klines, p.window) {
        Ok(r) => r,
        Err(e) => return a.log(&format!("{}.bad-klines", body), &format!("{:?}", e)),
    };
    let action = decide(r, &p);
    a.log(
        &format!("{}.tick", body),
        &format!(
            "range_bps={} action={} t1={} t2={} t3={} status={} params_sha256={}",
            r,
            action.name(),
            p.t1,
            p.t2,
            p.t3,
            p.status,
            sha
        ),
    )?;
    if action == model::Action::None {
        return Ok(());
    }
    let Some((sid, cur)) = current(a, body)? else {
        return Ok(());
    };
    let base = match a.caution_base {
        Some((s, l)) if s == sid => l,
        _ => {
            a.caution_base = Some((sid, cur));
            cur
        }
    };
    match propose(action, &base, &cur) {
        Some((mask, l)) => {
            a.tighten(&format!("{}.tighten", body), mask, sid, l)?;
        }
        None => a.log(&format!("{}.no-change", body), action.name())?,
    }
    Ok(())
}

/// C2: propose one field one above its current value.
fn test_loosen(a: &mut Agent, body: &str) -> Res {
    let field = a.params.u64_or("field", 0)?;
    let Some((sid, cur)) = current(a, body)? else {
        return Ok(());
    };
    let field = u32::try_from(field).ok().filter(|f| *f < 8);
    let Some((mask, l)) = field.and_then(|f| loosen(&cur, f)) else {
        return Err(order_agent::script::ParamError {
            key: "field".into(),
            why: "not 0 to 7, or at its maximum",
        }
        .into());
    };
    a.tighten(&format!("{}.loosen", body), mask, sid, l)?;
    Ok(())
}

/// K21 second form: tighten the throttle to `thr` (never above current).
fn test_throttle(a: &mut Agent, body: &str) -> Res {
    let thr = a.params.u64_req("thr")?;
    let Some((sid, mut l)) = current(a, body)? else {
        return Ok(());
    };
    l.throttle = u32::try_from(thr).unwrap_or(u32::MAX).min(l.throttle);
    a.tighten(&format!("{}.tighten", body), 1 << 7, sid, l)?;
    Ok(())
}
