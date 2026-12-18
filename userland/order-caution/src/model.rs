//! The caution model (design 6.6): a fixed table, integer arithmetic only.
//!
//! Feature: `range_bps = (max high - min low) * 10_000 / last close` over the
//! last `window` (15) one-minute klines, prices parsed into ticks with the
//! host rule of design 4.4. Thresholds `t1 < t2 < t3` (basis points) come
//! from `params.json`, fitted by `tools/order/fit_caution.mjs`:
//! below `t1` nothing; `t1` to `t2` propose `q_ord` and `v_ord` halved;
//! `t2` to `t3` quartered; at or above `t3` propose `q_ord = 0`, `v_ord = 0`,
//! `orders_per_round = 0`.
//!
//! Halving and quartering are of the reference limits (the session limits
//! the caution program first read in the session), not of the current ones,
//! so a band that persists does not compound; every proposed field is also
//! at most its current value, so a proposal never loosens.

use alloc::string::String;
use alloc::vec::Vec;

use order_agent::json::{self, Value};
use order_core::abi::Limits;

/// Price decimals of BTCUSDT (ticks of 0.01).
pub const PRICE_DECIMALS: u8 = 2;
/// Klines the relay returns (`limit=30`) and the window the feature uses.
pub const DEFAULT_WINDOW: usize = 15;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Params {
    pub t1: u64,
    pub t2: u64,
    pub t3: u64,
    pub window: usize,
    /// `fitted` or `placeholder`.
    pub status: String,
}

/// Parse `params.json`: `{"version":1,"status":..,"window":15,"t1":..,"t2":..,"t3":..,...}`.
/// Other members (fit period, source) are allowed and ignored.
pub fn parse_params(bytes: &[u8]) -> Result<Params, &'static str> {
    let v = json::parse(bytes).map_err(|_| "params: not JSON")?;
    if v.get("version").and_then(Value::as_u64) != Some(1) {
        return Err("params: version is not 1");
    }
    let t = |k: &str| {
        v.get(k)
            .and_then(Value::as_u64)
            .ok_or("params: t1, t2, t3 must be integers")
    };
    let (t1, t2, t3) = (t("t1")?, t("t2")?, t("t3")?);
    if !(1 <= t1 && t1 < t2 && t2 < t3) {
        return Err("params: need 1 <= t1 < t2 < t3");
    }
    let window = v
        .get("window")
        .and_then(Value::as_u64)
        .unwrap_or(DEFAULT_WINDOW as u64);
    if !(2..=30).contains(&window) {
        return Err("params: window must be 2 to 30");
    }
    let status = v
        .get("status")
        .and_then(Value::as_str)
        .unwrap_or("placeholder");
    Ok(Params {
        t1,
        t2,
        t3,
        window: window as usize,
        status: String::from(status),
    })
}

/// Design 4.4: `^[0-9]+(\.[0-9]+)?$`, digits beyond `d` decimals must all be
/// `0`; the value in units of `10^-d`.
pub fn parse_fixed(s: &str, d: u8) -> Option<u64> {
    let (int, frac) = match s.split_once('.') {
        Some((i, f)) => (i, Some(f)),
        None => (s, None),
    };
    if int.is_empty() || !int.bytes().all(|c| c.is_ascii_digit()) {
        return None;
    }
    let mut v: u64 = 0;
    for c in int.bytes() {
        v = v.checked_mul(10)?.checked_add(u64::from(c - b'0'))?;
    }
    let frac = frac.unwrap_or("");
    if frac.is_empty() && s.contains('.') {
        return None;
    }
    if !frac.bytes().all(|c| c.is_ascii_digit()) {
        return None;
    }
    let fb = frac.as_bytes();
    for i in 0..usize::from(d) {
        let digit = fb.get(i).map_or(0, |c| u64::from(c - b'0'));
        v = v.checked_mul(10)?.checked_add(digit)?;
    }
    if fb.iter().skip(usize::from(d)).any(|&c| c != b'0') {
        return None;
    }
    Some(v)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ModelError {
    NotJson,
    NotArray,
    TooFew,
    BadKline(usize),
    NotIncreasing(usize),
    ZeroClose,
    Overflow,
}

/// One kline's high, low and close in ticks.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Bar {
    pub open_time: u64,
    pub high: u64,
    pub low: u64,
    pub close: u64,
}

fn bar(v: &Value) -> Option<Bar> {
    let a = v.as_arr()?;
    let open_time = a.first()?.as_u64()?;
    let p = |i: usize| {
        a.get(i)
            .and_then(Value::as_str)
            .and_then(|s| parse_fixed(s, PRICE_DECIMALS))
    };
    let (open, high, low, close) = (p(1)?, p(2)?, p(3)?, p(4)?);
    if low > high || open > high || open < low || close > high || close < low {
        return None;
    }
    Some(Bar {
        open_time,
        high,
        low,
        close,
    })
}

/// The bars of the exchange's kline reply (an array of arrays, oldest
/// first), every one checked.
pub fn bars(klines: &[u8]) -> Result<Vec<Bar>, ModelError> {
    let v = json::parse(klines).map_err(|_| ModelError::NotJson)?;
    let arr = v.as_arr().ok_or(ModelError::NotArray)?;
    let mut out: Vec<Bar> = Vec::with_capacity(arr.len());
    for (i, k) in arr.iter().enumerate() {
        let b = bar(k).ok_or(ModelError::BadKline(i))?;
        if out.last().is_some_and(|p| p.open_time >= b.open_time) {
            return Err(ModelError::NotIncreasing(i));
        }
        out.push(b);
    }
    Ok(out)
}

/// `range_bps` over the last `window` bars.
pub fn range_bps_of(bars: &[Bar], window: usize) -> Result<u64, ModelError> {
    if window == 0 || bars.len() < window {
        return Err(ModelError::TooFew);
    }
    let w = bars.get(bars.len() - window..).ok_or(ModelError::TooFew)?;
    let hi = w.iter().map(|b| b.high).max().ok_or(ModelError::TooFew)?;
    let lo = w.iter().map(|b| b.low).min().ok_or(ModelError::TooFew)?;
    let close = w.last().map(|b| b.close).ok_or(ModelError::TooFew)?;
    if close == 0 {
        return Err(ModelError::ZeroClose);
    }
    let num = u128::from(hi - lo)
        .checked_mul(10_000)
        .ok_or(ModelError::Overflow)?;
    u64::try_from(num / u128::from(close)).map_err(|_| ModelError::Overflow)
}

pub fn range_bps(klines: &[u8], window: usize) -> Result<u64, ModelError> {
    range_bps_of(&bars(klines)?, window)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Action {
    None,
    Half,
    Quarter,
    Zero,
}

impl Action {
    pub fn name(self) -> &'static str {
        match self {
            Action::None => "none",
            Action::Half => "half",
            Action::Quarter => "quarter",
            Action::Zero => "zero",
        }
    }
}

pub fn decide(range_bps: u64, p: &Params) -> Action {
    if range_bps < p.t1 {
        Action::None
    } else if range_bps < p.t2 {
        Action::Half
    } else if range_bps < p.t3 {
        Action::Quarter
    } else {
        Action::Zero
    }
}

/// The call-74 proposal for `action`: `(mask, limits)`, or `None` when
/// nothing would change. Unmasked fields carry the current values.
pub fn propose(action: Action, base: &Limits, current: &Limits) -> Option<(u32, Limits)> {
    let mut l = *current;
    let mask = match action {
        Action::None => return None,
        Action::Half => {
            l.q_ord = (base.q_ord / 2).min(current.q_ord);
            l.v_ord = (base.v_ord / 2).min(current.v_ord);
            0b11
        }
        Action::Quarter => {
            l.q_ord = (base.q_ord / 4).min(current.q_ord);
            l.v_ord = (base.v_ord / 4).min(current.v_ord);
            0b11
        }
        Action::Zero => {
            l.q_ord = 0;
            l.v_ord = 0;
            l.orders_per_round = 0;
            0b10_0011
        }
    };
    if l == *current {
        return None;
    }
    Some((mask, l))
}

/// C2's test proposal: field `i` (table 2.7 order) one above its current
/// value, everything else current. The kernel must refuse it.
pub fn loosen(current: &Limits, i: u32) -> Option<(u32, Limits)> {
    let mut l = *current;
    match i {
        0 => l.q_ord = l.q_ord.checked_add(1)?,
        1 => l.v_ord = l.v_ord.checked_add(1)?,
        2 => l.k_max = l.k_max.checked_add(1)?,
        3 => l.s_max = l.s_max.checked_add(1)?,
        4 => l.collar_bps = l.collar_bps.checked_add(1)?,
        5 => l.orders_per_round = l.orders_per_round.checked_add(1)?,
        6 => l.msgs_per_round = l.msgs_per_round.checked_add(1)?,
        7 => l.throttle = l.throttle.checked_add(1)?,
        _ => return None,
    }
    Some((1 << i, l))
}
