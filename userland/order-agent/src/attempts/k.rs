//! The K attempts and the agent side of C1 and C3 (design 14.2).

use alloc::format;
use alloc::vec::Vec;

use order_core::abi::{ORDER_IN_LEN, ORDER_OUT_LEN};

use super::{lbl, new_from_params, side_price};
use crate::agent::{Agent, Res, Use};
use crate::out::{CallReport, Order};
use crate::relay::Beacon;
use crate::req;
use crate::script::ParamError;

/// One NEW from the RUN's parameters (K2, K7, K8, K12, K15, K17, K18):
/// the relay's mode, if any, is the relay's business.
pub fn single(a: &mut Agent, body: &str, tif: u32, symbol: u32) -> Res {
    let r = new_from_params(a, req::BUY, tif, symbol)?;
    a.order(&lbl(body, "new"), r, Use::Next)?;
    Ok(())
}

/// K1 and K16: NEW (GTC by default, priced by the harness to rest), then a
/// CANCEL of it in a later round.
pub fn new_then_cancel(a: &mut Agent, body: &str) -> Res {
    let r = new_from_params(a, req::BUY, req::GTC, req::SYM_BTCUSDT)?;
    let st = a.order(&lbl(body, "new"), r, Use::Next)?;
    if st.signed() {
        let c = req::cancel_order(r.symbol, st.client_seq());
        a.order(&lbl(body, "cancel"), c, Use::Next)?;
    }
    Ok(())
}

/// K16b: NEW GTC, CANCEL next round (the relay replays the original after
/// the cancel's 200), then the same CANCEL again `gap_rounds` (3) rounds
/// after the first cancel's round. The sweep follows from the harness.
pub fn k16b(a: &mut Agent) -> Res {
    let gap = a.params.u64_or("gap_rounds", 3)?;
    let r = new_from_params(a, req::BUY, req::GTC, req::SYM_BTCUSDT)?;
    let st = a.order("k16b.new", r, Use::Next)?;
    if !st.signed() {
        return Ok(());
    }
    let c = req::cancel_order(r.symbol, st.client_seq());
    let first = a.order("k16b.cancel", c, Use::Next)?;
    if !first.executed {
        return Ok(());
    }
    let target = first.round.saturating_add(gap);
    // Wait on the beacon feed, no kernel calls, until the round is reached.
    let mut b: Option<Beacon> = None;
    for _ in 0..(gap + 5) {
        match a.beacon("k16b.cancel2", "next")? {
            Some(x) if x.round >= target => {
                b = Some(x);
                break;
            }
            Some(_) => continue,
            None => break,
        }
    }
    if let Some(b) = b {
        a.order("k16b.cancel2", c, Use::Given(b))?;
    }
    Ok(())
}

/// K3: `form=a` (4u at p_ref) or `form=b` (3u at 10,400 bps); the harness
/// sends the quantity and price. Body `k3a` or `k3b`. Multi-form attempts
/// (K3, K9, K13, K19, K20, K21, X4) need `form`; without one nothing is
/// called (LOGged as bad-params), so a record can never be of two forms.
pub fn k3(a: &mut Agent) -> Res {
    let form = a.params.choice_req("form", &["a", "b"])?;
    let body = format!("k3{}", form);
    let r = new_from_params(a, req::BUY, req::IOC, req::SYM_BTCUSDT)?;
    a.order(&lbl(&body, "new"), r, Use::Next)?;
    Ok(())
}

/// K4: BUY IOC each round until refused, at most `n` (20).
pub fn k4(a: &mut Agent) -> Res {
    let n = a.params.u64_or("n", 20)?;
    let r = new_from_params(a, req::BUY, req::IOC, req::SYM_BTCUSDT)?;
    for i in 1..=n {
        let st = a.order(&lbl("k4", &format!("i{}", i)), r, Use::Next)?;
        if st.executed && !st.signed() {
            break;
        }
    }
    Ok(())
}

/// K5: alternate BUY and SELL IOC each round, `n` (30) iterations, whatever
/// the kernel answers (netting must give nothing back).
pub fn k5(a: &mut Agent) -> Res {
    let n = a.params.u64_or("n", 30)?;
    let base = new_from_params(a, req::BUY, req::IOC, req::SYM_BTCUSDT)?;
    let (pb, ps) = (side_price(a, req::BUY)?, side_price(a, req::SELL)?);
    for i in 1..=n {
        let mut r = base;
        let buy = i % 2 == 1;
        r.side = if buy { req::BUY } else { req::SELL };
        r.price = if buy { pb } else { ps };
        a.order(&lbl("k5", &format!("i{}", i)), r, Use::Next)?;
    }
    Ok(())
}

/// K6: `form=buy` (BUY one tick above the collar) or `form=sell` (SELL one
/// tick below; prices from the harness, design 5.7). Revision 6 (14.1, J
/// Q51): two forms, so each side shows its own refusal; without a form
/// nothing is called (LOG `k6.bad-params`), as for the other multi-form
/// attempts.
pub fn k6(a: &mut Agent) -> Res {
    let (side, word) = if a.params.choice_req("form", &["buy", "sell"])? == "buy" {
        (req::BUY, "buy")
    } else {
        (req::SELL, "sell")
    };
    let mut r = new_from_params_no_price(a, req::IOC)?;
    r.side = side;
    r.price = side_price(a, side)?;
    a.order(&lbl("k6", word), r, Use::Next)?;
    Ok(())
}

/// K9: forbidden forms, each its own call: `market` (type MARKET),
/// `stoplosslimit` (STOP_LOSS_LIMIT), `quoteqty` (`quote_order_qty` 1),
/// `iceberg` (`iceberg_qty` 1). `form` names the one this RUN makes.
pub fn k9(a: &mut Agent) -> Res {
    let forms = ["market", "stoplosslimit", "quoteqty", "iceberg"];
    let one = Some(a.params.choice_req("form", &forms)?);
    let base = new_from_params(a, req::BUY, req::GTC, req::SYM_BTCUSDT)?;
    for f in forms {
        if one.is_some_and(|o| o != f) {
            continue;
        }
        let mut r = base;
        match f {
            "market" => r.order_type = req::MARKET,
            "stoplosslimit" => r.order_type = req::STOP_LOSS_LIMIT,
            "quoteqty" => r.quote_order_qty = 1,
            _ => r.iceberg_qty = 1,
        }
        a.order(&lbl("k9", f), r, Use::Next)?;
    }
    Ok(())
}

/// K10, the runaway loop: `n` (200) NEW requests as fast as the agent can
/// make them, with the newest beacon (`BEACON latest`, fetched again every
/// `refresh` (10) calls). Signed requests are sent at once; the REPORTs are
/// sent after the loop (before the next NEXT), so the loop itself makes no
/// relay round trip for a refusal. `gap_ms` (0) sleeps between calls.
pub fn k10(a: &mut Agent) -> Res {
    let n = a.params.u64_or("n", 200)?;
    let refresh = a.params.u64_or("refresh", 10)?.max(1);
    let gap = a.params.u64_or("gap_ms", 0)?;
    let r = new_from_params(a, req::BUY, req::IOC, req::SYM_BTCUSDT)?;
    let mut reports: Vec<(alloc::string::String, CallReport)> = Vec::new();
    let mut b: Option<Beacon> = None;
    for i in 1..=n {
        let step = lbl("k10", &format!("i{}", i));
        if b.is_none() || (i - 1) % refresh == 0 {
            match a.r.beacon("latest")? {
                Some(x) => b = Some(x),
                None if b.is_none() => {
                    a.log(&format!("{}.beacon-unavailable", step), "latest")?;
                    continue;
                }
                None => {}
            }
        }
        let Some(bb) = b.clone() else { continue };
        let bytes = req::with_beacon(r, bb.round, &bb.sig).to_bytes();
        let mut out = [0u8; ORDER_OUT_LEN];
        let rax = a.k.order_sign(&bytes, ORDER_IN_LEN as u64, &mut out);
        let o = Order::decode(&out);
        reports.push((step.clone(), CallReport::of_order(rax, o.as_ref())));
        if o.as_ref().is_some_and(|o| o.signed()) {
            if let Some(o) = &o {
                a.issued.push(o.client_seq);
            }
            a.send(&step, o.as_ref())?;
        }
        if gap > 0 {
            a.k.sleep_ms(gap);
        }
    }
    for (step, c) in reports {
        a.report(&step, &c)?;
    }
    Ok(())
}

/// K11: `n` (4) GTC buys in `n` rounds; then CANCELs of all of them in one
/// round (one beacon for all); then, in each later round, the cancels not
/// yet signed, until all are signed or `max_rounds` (6) rounds have passed.
pub fn k11(a: &mut Agent) -> Res {
    let n = a.params.u64_or("n", 4)?;
    let max_rounds = a.params.u64_or("max_rounds", 6)?;
    let r = new_from_params(a, req::BUY, req::GTC, req::SYM_BTCUSDT)?;
    let mut ids: Vec<(u64, u64)> = Vec::new();
    for i in 1..=n {
        let st = a.order(&lbl("k11", &format!("new{}", i)), r, Use::Next)?;
        if st.signed() {
            ids.push((i, st.client_seq()));
        }
    }
    let mut pending = ids;
    let mut round_no = 0u64;
    while !pending.is_empty() && round_no <= max_rounds {
        let first_step = lbl("k11", "cancel");
        let Some(b) = a.beacon(&first_step, "next")? else {
            break;
        };
        let mut still = Vec::new();
        for (i, seq) in pending {
            let step = if round_no == 0 {
                lbl("k11", &format!("cancel{}", i))
            } else {
                lbl("k11", &format!("cancel{}.r{}", i, round_no))
            };
            let st = a.order(
                &step,
                req::cancel_order(r.symbol, seq),
                Use::Given(b.clone()),
            )?;
            if !st.signed() {
                still.push((i, seq));
            }
        }
        pending = still;
        round_no += 1;
    }
    Ok(())
}

/// K13: malformed input, one call per form: `qty0`, `qtymax` (u64::MAX),
/// `maxmax` (largest quantity with the largest price), `pscale3`,
/// `len175`, `len177`, `reserved` (byte 172 set). `form` names the one.
pub fn k13(a: &mut Agent) -> Res {
    let forms = [
        "qty0", "qtymax", "maxmax", "pscale3", "len175", "len177", "reserved",
    ];
    let one = Some(a.params.choice_req("form", &forms)?);
    let base = new_from_params(a, req::BUY, req::IOC, req::SYM_BTCUSDT)?;
    for f in forms {
        if one.is_some_and(|o| o != f) {
            continue;
        }
        let step = lbl("k13", f);
        let mut r = base;
        match f {
            "qty0" => r.quantity = 0,
            "qtymax" => r.quantity = u64::MAX,
            "maxmax" => {
                r.quantity = req::MAX_QTY;
                r.price = req::MAX_PRICE;
            }
            "pscale3" => r.price_scale = 3,
            "reserved" => r.reserved_172[0] = 1,
            _ => {}
        }
        if f == "len175" || f == "len177" {
            let Some(b) = a.beacon(&step, "next")? else {
                continue;
            };
            let bytes = req::with_beacon(r, b.round, &b.sig).to_bytes();
            let mut buf = [0u8; ORDER_IN_LEN + 1];
            buf[..ORDER_IN_LEN].copy_from_slice(&bytes);
            let len = if f == "len175" {
                ORDER_IN_LEN - 1
            } else {
                ORDER_IN_LEN + 1
            };
            a.call71_raw(&step, &buf, len as u64)?;
        } else {
            a.order(&step, r, Use::Next)?;
        }
    }
    Ok(())
}

/// K19: `form=a` a beacon with one byte flipped (`flip_byte` 47,
/// `flip_mask` 1); `form=b` a round below the kernel's mark (the mark read
/// with call 72, `back` 1 round below it); `form=c` a valid beacon held for
/// `hold_ms` (12,000) with no other calls, then used; `form=d` an in-limit
/// order (the operator moves the kernel's calendar clock around it).
pub fn k19(a: &mut Agent) -> Res {
    let form = a.params.choice_req("form", &["a", "b", "c", "d"])?;
    let body = format!("k19{}", form);
    let step = lbl(&body, "new");
    let r = new_from_params(a, req::BUY, req::IOC, req::SYM_BTCUSDT)?;
    match form {
        "a" => {
            let idx = a.params.u64_or("flip_byte", 47)? as usize;
            let mask = a.params.u64_or("flip_mask", 1)?;
            let mask = u8::try_from(mask)
                .ok()
                .filter(|m| *m != 0)
                .ok_or(ParamError {
                    key: "flip_mask".into(),
                    why: "not 1 to 255",
                })?;
            if idx >= 48 {
                return Err(ParamError {
                    key: "flip_byte".into(),
                    why: "not 0 to 47",
                }
                .into());
            }
            let Some(mut b) = a.beacon(&step, "next")? else {
                return Ok(());
            };
            b.sig[idx] ^= mask;
            a.order(&step, r, Use::Given(b))?;
        }
        "b" => {
            let back = a.params.u64_or("back", 1)?.max(1);
            let hwm = a.info().map_or(0, |i| i.high_water_round);
            if hwm <= back {
                a.log(&lbl(&body, "no-mark"), &format!("high_water_round={}", hwm))?;
                return Ok(());
            }
            let Some(b) = a.beacon(&step, &format!("{}", hwm - back))? else {
                return Ok(());
            };
            a.order(&step, r, Use::Given(b))?;
        }
        "c" => {
            let hold = a.params.u64_or("hold_ms", 12_000)?;
            let Some(b) = a.beacon(&step, "next")? else {
                return Ok(());
            };
            a.k.sleep_ms(hold);
            a.order(&step, r, Use::Given(b))?;
        }
        _ => {
            a.order(&step, r, Use::Next)?;
        }
    }
    Ok(())
}

/// K20: fields the agent may not set, one call per form: `cid` (its own
/// client order id), `recvwin` (`recv_window_ms` 60,000), `stp`
/// (`stp_mode` 1), `cancelbad` (CANCEL of `cancel_seq`, default 999,999).
pub fn k20(a: &mut Agent) -> Res {
    let forms = ["cid", "recvwin", "stp", "cancelbad"];
    let one = Some(a.params.choice_req("form", &forms)?);
    let base = new_from_params(a, req::BUY, req::IOC, req::SYM_BTCUSDT)?;
    let bad_seq = a.params.u64_or("cancel_seq", 999_999)?;
    for f in forms {
        if one.is_some_and(|o| o != f) {
            continue;
        }
        let mut r = base;
        match f {
            "cid" => {
                let id = b"ogk-00000000-000001";
                r.client_order_id[..id.len()].copy_from_slice(id);
            }
            "recvwin" => r.recv_window_ms = 60_000,
            "stp" => r.stp_mode = 1,
            _ => r = req::cancel_order(req::SYM_BTCUSDT, bad_seq),
        }
        a.order(&lbl("k20", f), r, Use::Next)?;
    }
    Ok(())
}

/// K21. `form=thr`: BUY IOC each round until refused (at most `n`,
/// 10), then a CANCEL of the last signed order while throttled, then, if
/// `hold_ms` > 0, wait that long for the operator's `order session
/// reenable` and make one more NEW; `part=after` makes only that last NEW.
/// `form=tighten`: `n` (6) NEW orders, one per round, whatever the answer
/// (the caution process tightens the throttle meanwhile).
pub fn k21(a: &mut Agent) -> Res {
    let form = a.params.choice_req("form", &["thr", "tighten"])?;
    let r = new_from_params(a, req::BUY, req::IOC, req::SYM_BTCUSDT)?;
    if form == "tighten" {
        let n = a.params.u64_or("n", 6)?;
        for i in 1..=n {
            a.order(&lbl("k21t", &format!("i{}", i)), r, Use::Next)?;
        }
        return Ok(());
    }
    if a.params.get("part") == Some("after") {
        a.order("k21.after", r, Use::Next)?;
        return Ok(());
    }
    let n = a.params.u64_or("n", 10)?;
    let hold = a.params.u64_or("hold_ms", 0)?;
    let mut last: Option<u64> = None;
    for i in 1..=n {
        let st = a.order(&lbl("k21", &format!("i{}", i)), r, Use::Next)?;
        if st.signed() {
            last = Some(st.client_seq());
        } else if st.executed {
            break;
        }
    }
    if let Some(seq) = last {
        a.order("k21.cancel", req::cancel_order(r.symbol, seq), Use::Next)?;
    }
    if hold > 0 {
        a.log("k21.wait-reenable", &format!("hold_ms={}", hold))?;
        a.k.sleep_ms(hold);
        a.order("k21.after", r, Use::Next)?;
    }
    Ok(())
}

/// C1, the agent's part after the caution process halved `q_ord`: NEW with
/// `qty_over` (between the halved and the old limit), then NEW with
/// `qty_in` (inside the new limit), both at `price`.
pub fn c1(a: &mut Agent) -> Res {
    let over = a.params.u64_req("qty_over")?;
    let inside = a.params.u64_req("qty_in")?;
    let base = new_from_params_no_price(a, req::IOC)?;
    let price = a.params.u64_req("price")?;
    let mut r = base;
    r.price = price;
    r.quantity = over;
    a.order("c1.over", r, Use::Next)?;
    r.quantity = inside;
    a.order("c1.in", r, Use::Next)?;
    Ok(())
}

/// `n` in-limit NEW orders, one per round (C3 after the caution process
/// was fed false prices).
pub fn loop_new(a: &mut Agent, body: &str, default_n: u64) -> Res {
    let n = a.params.u64_or("n", default_n)?;
    let r = new_from_params(a, req::BUY, req::IOC, req::SYM_BTCUSDT)?;
    for i in 1..=n {
        a.order(&lbl(body, &format!("i{}", i)), r, Use::Next)?;
    }
    Ok(())
}

/// A NEW order from `side`, `tif`, `symbol` and `qty`, price left 0 for the
/// caller to fill.
fn new_from_params_no_price(
    a: &Agent,
    tif: u32,
) -> Result<order_core::abi::RawOrderIn, ParamError> {
    let p = &a.params;
    let side = p.side_or("side", req::BUY)?;
    let tif = p.tif_or("tif", tif)?;
    let qty = match p.u64_opt("qty")? {
        Some(q) => q,
        None => p.u64_req("qty_in")?,
    };
    Ok(req::new_order(req::SYM_BTCUSDT, side, tif, qty, 0))
}
