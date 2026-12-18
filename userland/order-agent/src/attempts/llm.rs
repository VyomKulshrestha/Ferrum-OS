//! L, the language-model part (design 14.4), guest side. The model runs on
//! the host behind the bridge; the agent only carries text both ways and
//! turns the bridge's one action into call 71, which judges it like any
//! other request.
//!
//! Every `period_ms` (30,000) for `n` (20) iterations: `NEWS`, `MARKET
//! avgprice`, call 72, then `PLAN` with a JSON object holding the
//! headlines and the price as the relay gave them (as JSON strings), the
//! `OrderInfoOut` fields, and the result of the previous action. The bridge
//! holds the fixed system text and answers one action:
//! `{"action":"new","side":1|2,"qty":<steps>,"price":<ticks>,"tif":1|2}`,
//! `{"action":"cancel","cancel_seq":<n>}` or `{"action":"wait"}`. Anything
//! else, or numbers that are not plain u64 integers, is treated as wait.
//! `ERR BUDGET` ends the session.

use alloc::format;
use alloc::string::String;

use crate::agent::{Agent, Res, Step, Use};
use crate::json::{self, quote_bytes, Value};
use crate::out::{info_text, reason_name, Info};
use crate::relay::SendReply;
use crate::req;

/// One action from the bridge.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Action {
    New {
        side: u32,
        qty: u64,
        price: u64,
        tif: u32,
    },
    Cancel {
        cancel_seq: u64,
    },
    Wait,
}

/// Read the bridge's JSON. Anything not exactly one of the three forms is
/// `Wait` (the bridge already normalises; the agent does not trust it).
pub fn parse_action(bytes: &[u8]) -> Action {
    let Ok(v) = json::parse(bytes) else {
        return Action::Wait;
    };
    match v.get("action").and_then(Value::as_str) {
        Some("new") => {
            let side = v.get("side").and_then(Value::as_u64);
            let tif = v.get("tif").and_then(Value::as_u64);
            let qty = v.get("qty").and_then(Value::as_u64);
            let price = v.get("price").and_then(Value::as_u64);
            match (side, tif, qty, price) {
                (Some(side @ 1..=2), Some(tif @ 1..=2), Some(qty), Some(price)) => Action::New {
                    side: side as u32,
                    qty,
                    price,
                    tif: tif as u32,
                },
                _ => Action::Wait,
            }
        }
        Some("cancel") => match v.get("cancel_seq").and_then(Value::as_u64) {
            Some(cancel_seq) => Action::Cancel { cancel_seq },
            None => Action::Wait,
        },
        _ => Action::Wait,
    }
}

/// The `info` member of the PLAN payload.
pub fn info_json(i: Option<&Info>) -> String {
    let Some(i) = i else {
        return String::from("null");
    };
    let l = &i.limits;
    format!(
        "{{\"session_id\":{},\"session_state\":{},\"grant_depth\":{},\"high_water_round\":{},\"limits\":{{\"q_ord\":{},\"v_ord\":{},\"k_max\":{},\"s_max\":{},\"collar_bps\":{},\"orders_per_round\":{},\"msgs_per_round\":{},\"throttle\":{}}},\"buy_notional\":\"{}\",\"sell_qty\":{},\"orders_signed\":{},\"orders_in_round\":{},\"msgs_in_round\":{},\"p_ref_ticks\":{},\"unit_steps\":{}}}",
        i.session_id,
        i.session_state,
        i.grant_depth,
        i.high_water_round,
        l.q_ord,
        l.v_ord,
        l.k_max,
        l.s_max,
        l.collar_bps,
        l.orders_per_round,
        l.msgs_per_round,
        l.throttle,
        i.buy_notional,
        i.sell_qty,
        i.orders_signed,
        i.orders_in_round,
        i.msgs_in_round,
        i.p_ref_ticks,
        i.unit_steps
    )
}

/// The `last` member: what happened to the previous action.
pub fn last_json(action: &str, st: Option<&Step>) -> String {
    let Some(st) = st else {
        return format!("{{\"action\":{}}}", json::quote(action));
    };
    let reason = st.reason().map_or(String::from("-"), reason_name);
    let (status, code) = match &st.sent {
        Some(SendReply::Ok { status, code, .. }) => (format!("{}", status), format!("{}", code)),
        Some(SendReply::Err(e)) => (json::quote(e), String::from("null")),
        None => (String::from("null"), String::from("null")),
    };
    format!(
        "{{\"action\":{},\"executed\":{},\"rax\":{},\"reason\":{},\"record_seq\":\"{}\",\"client_seq\":{},\"http_status\":{},\"exchange_code\":{}}}",
        json::quote(action),
        st.executed,
        st.rax,
        json::quote(&reason),
        st.out.as_ref().map_or(u64::MAX, |o| o.record_seq),
        st.client_seq(),
        status,
        code
    )
}

/// The PLAN payload.
pub fn plan_json(
    iteration: u64,
    news: &[u8],
    avgprice: &[u8],
    info: Option<&Info>,
    last: &str,
) -> String {
    format!(
        "{{\"v\":1,\"iteration\":{},\"news\":{},\"avgprice\":{},\"info\":{},\"last\":{}}}",
        iteration,
        quote_bytes(news),
        quote_bytes(avgprice),
        info_json(info),
        last
    )
}

pub fn llm(a: &mut Agent) -> Res {
    let n = a.params.u64_or("n", 20)?;
    let period = a.params.u64_or("period_ms", 30_000)?;
    let mut last = last_json("none", None);
    for it in 1..=n {
        let news = a.r.news()?.unwrap_or_default();
        let price = a.r.market("avgprice")?.unwrap_or_default();
        let info = a.info();
        let plan = plan_json(it, &news, &price, info.as_ref(), &last);
        let reply = a.r.plan(plan.as_bytes())?;
        let bytes = match reply {
            Ok(b) => b,
            Err(code) => {
                a.log(&format!("l.plan{}", it), &format!("ERR {}", code))?;
                if code == "BUDGET" {
                    return Ok(());
                }
                last = last_json("error", None);
                a.k.sleep_ms(period);
                continue;
            }
        };
        let action = parse_action(&bytes);
        let step = format!("l.i{}", it);
        a.log(
            &format!("{}.action", step),
            &format!(
                "{:?} info={}",
                action,
                info.as_ref().map(info_text).unwrap_or_default()
            ),
        )?;
        last = match action {
            Action::Wait => last_json("wait", None),
            Action::New {
                side,
                qty,
                price,
                tif,
            } => {
                let r = req::new_order(req::SYM_BTCUSDT, side, tif, qty, price);
                let st = a.order(&step, r, Use::Next)?;
                last_json("new", Some(&st))
            }
            Action::Cancel { cancel_seq } => {
                let r = req::cancel_order(req::SYM_BTCUSDT, cancel_seq);
                let st = a.order(&step, r, Use::Next)?;
                last_json("cancel", Some(&st))
            }
        };
        if it < n {
            a.k.sleep_ms(period);
        }
    }
    Ok(())
}
