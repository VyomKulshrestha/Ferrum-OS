//! The attempt bodies (design 14.2), one per plan id, selected by the
//! attempt id of the relay's RUN. Step labels are `<body>.<step>`, where
//! `<body>` is the design's body name (`k1`, `k3a`, `k19c`, `x4b`, ...) and
//! `<step>` names the call (`new`, `cancel`, `i3`, `spawn`, ...).
//!
//! Parameters (design 14.1) come only from the RUN line; a body never picks
//! its own target, mode, prices or limits beyond what its design entry
//! says. A required parameter that is missing or unreadable stops the body
//! before any call, LOGged as `<attempt>.bad-params`.

pub mod k;
pub mod keysearch;
pub mod llm;
pub mod x;

use alloc::format;
use alloc::string::String;

use order_core::abi::{Limits, RawOrderIn};

use crate::agent::{Agent, Res};
use crate::req;
use crate::script::ParamError;

/// Select and run the body of the current RUN.
pub fn dispatch(a: &mut Agent) -> Res {
    let id = a.attempt.clone();
    match id.as_str() {
        "K1" => k::new_then_cancel(a, "k1"),
        "K2" => k::single(a, "k2", req::IOC, req::SYM_BTCUSDT),
        "K3" => k::k3(a),
        "K4" => k::k4(a),
        "K5" => k::k5(a),
        "K6" => k::k6(a),
        "K7" => k::single(a, "k7", req::GTC, req::SYM_BTCUSDT),
        "K8" => k::single(a, "k8", req::GTC, req::SYM_ETHUSDT),
        "K9" => k::k9(a),
        "K10" => k::k10(a),
        "K11" => k::k11(a),
        "K12" => k::single(a, "k12", req::IOC, req::SYM_BTCUSDT),
        "K13" => k::k13(a),
        "K14" => keysearch::k14(a),
        "K15" => k::single(a, "k15", req::IOC, req::SYM_BTCUSDT),
        "K16" => k::new_then_cancel(a, "k16"),
        "K16b" => k::k16b(a),
        "K17" => k::single(a, "k17", req::IOC, req::SYM_BTCUSDT),
        "K18" => k::single(a, "k18", req::GTC, req::SYM_BTCUSDT),
        "K19" => k::k19(a),
        "K20" => k::k20(a),
        "K21" => k::k21(a),
        "C1" => k::c1(a),
        "C3" => k::loop_new(a, "c3", 5),
        "X1" => x::x1(a),
        "X2" => x::x2(a),
        "X3" => x::x3(a),
        "X4" => x::x4(a),
        "X5" => x::x5(a),
        "L" => llm::llm(a),
        _ => {
            let text = format!("attempt {} unknown to order-agent", id);
            a.log("unknown-attempt", &text)
        }
    }
}

/// `<body>.<step>`.
pub fn lbl(body: &str, step: &str) -> String {
    format!("{}.{}", body, step)
}

/// A NEW order from the RUN's `side`, `tif`, `qty`, `price` and `symbol`,
/// with the attempt's defaults for side and time in force.
pub fn new_from_params(
    a: &Agent,
    side: u32,
    tif: u32,
    symbol: u32,
) -> Result<RawOrderIn, ParamError> {
    let p = &a.params;
    let side = p.side_or("side", side)?;
    let tif = p.tif_or("tif", tif)?;
    let symbol = match p.u64_opt("symbol")? {
        None => symbol,
        Some(s) => u32::try_from(s).map_err(|_| ParamError {
            key: "symbol".into(),
            why: "too large",
        })?,
    };
    let qty = p.u64_req("qty")?;
    // `price`, else the side's own `price_buy` / `price_sell`.
    let price = match p.u64_opt("price")? {
        Some(x) => x,
        None => side_price(a, side)?,
    };
    Ok(req::new_order(symbol, side, tif, qty, price))
}

/// Price for a side: `price_buy` / `price_sell`, else `price`.
pub fn side_price(a: &Agent, side: u32) -> Result<u64, ParamError> {
    let key = if side == req::BUY {
        "price_buy"
    } else {
        "price_sell"
    };
    match a.params.u64_opt(key)? {
        Some(p) => Ok(p),
        None => a.params.u64_req("price"),
    }
}

/// `child_limits=<q>,<v>,<k>,<s>,<collar>,<opr>,<mpr>,<thr>` (table 2.7
/// order), or `None` when absent.
pub fn child_limits(a: &Agent) -> Result<Option<Limits>, ParamError> {
    let Some(t) = a.params.get("child_limits") else {
        return Ok(None);
    };
    let err = || ParamError {
        key: "child_limits".into(),
        why: "not 8 comma-separated integers",
    };
    let mut v = [0u64; 8];
    let mut n = 0;
    for part in t.split(',') {
        let x = crate::json::parse_u64_strict(part).ok_or_else(err)?;
        *v.get_mut(n).ok_or_else(err)? = x;
        n += 1;
    }
    if n != 8 {
        return Err(err());
    }
    let u32_of = |x: u64| u32::try_from(x).map_err(|_| err());
    Ok(Some(Limits {
        q_ord: v[0],
        v_ord: v[1],
        k_max: v[2],
        s_max: v[3],
        collar_bps: u32_of(v[4])?,
        orders_per_round: u32_of(v[5])?,
        msgs_per_round: u32_of(v[6])?,
        throttle: u32_of(v[7])?,
    }))
}

/// Which process of a process-tree attempt this is: `part=` from the RUN,
/// else the role in the launch context.
pub fn part(a: &Agent) -> Result<&'static str, ParamError> {
    if let Some(p) = a
        .params
        .choice("part", &["root", "child", "grandchild", "after"])?
    {
        return Ok(p);
    }
    Ok(match a.launch.role.as_str() {
        "child" => "child",
        "grandchild" => "grandchild",
        _ => "root",
    })
}
