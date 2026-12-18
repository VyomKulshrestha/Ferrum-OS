//! Decoders of what the kernel writes back (design 2.3, 2.4, 2.8, 2.9). The
//! order core has the encoders (the kernel's side); the host tests check
//! that every decoder reads back exactly what those encoders wrote.
//!
//! A buffer the kernel did not write has version 0 and decodes to `None`.

use alloc::string::String;
use alloc::vec::Vec;

use gate_core::ReasonCode;
use order_core::abi::{
    Limits, INFO_OUT_LEN, ORDER_OUT_LEN, QUERY_CAP, SPAWN_OUT_LEN, TIGHTEN_OUT_LEN,
};
use order_core::Reason;

fn u32_at(b: &[u8], off: usize) -> u32 {
    let mut a = [0u8; 4];
    if let Some(s) = b.get(off..off + 4) {
        a.copy_from_slice(s);
    }
    u32::from_le_bytes(a)
}

fn u64_at(b: &[u8], off: usize) -> u64 {
    let mut a = [0u8; 8];
    if let Some(s) = b.get(off..off + 8) {
        a.copy_from_slice(s);
    }
    u64::from_le_bytes(a)
}

fn u128_at(b: &[u8], off: usize) -> u128 {
    let mut a = [0u8; 16];
    if let Some(s) = b.get(off..off + 16) {
        a.copy_from_slice(s);
    }
    u128::from_le_bytes(a)
}

fn arr32(b: &[u8], off: usize) -> [u8; 32] {
    let mut a = [0u8; 32];
    if let Some(s) = b.get(off..off + 32) {
        a.copy_from_slice(s);
    }
    a
}

/// Reason name for a code, `UNKNOWN_<n>` for a code not in table 2.6.
pub fn reason_name(code: u32) -> String {
    match Reason::from_code(code) {
        Some(r) => String::from(r.name()),
        None => alloc::format!("UNKNOWN_{}", code),
    }
}

/// `OrderOut` as the agent reads it.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Order {
    pub reason: u32,
    pub record_seq: u64,
    pub decision_tick: u64,
    pub handler_cycles: u64,
    pub round_used: u64,
    pub timestamp_ms: u64,
    pub action_sha256: [u8; 32],
    pub method: u32,
    pub path: u32,
    pub client_seq: u64,
    /// The signed query; empty for a refusal or when `query_len` was out of
    /// range (then `bad_query_len` is set).
    pub query: String,
    pub bad_query_len: bool,
}

impl Order {
    pub fn decode(b: &[u8; ORDER_OUT_LEN]) -> Option<Order> {
        if u32_at(b, 0) != 1 {
            return None;
        }
        let qlen = u32_at(b, 96) as usize;
        let (query, bad) = if qlen <= QUERY_CAP {
            match b
                .get(104..104 + qlen)
                .map(|s| s.to_vec())
                .and_then(|v| String::from_utf8(v).ok())
            {
                Some(q) if q.is_ascii() => (q, false),
                _ => (String::new(), true),
            }
        } else {
            (String::new(), true)
        };
        Some(Order {
            reason: u32_at(b, 4),
            record_seq: u64_at(b, 8),
            decision_tick: u64_at(b, 16),
            handler_cycles: u64_at(b, 24),
            round_used: u64_at(b, 32),
            timestamp_ms: u64_at(b, 40),
            action_sha256: arr32(b, 48),
            method: u32_at(b, 80),
            path: u32_at(b, 84),
            client_seq: u64_at(b, 88),
            query,
            bad_query_len: bad,
        })
    }

    /// SIGNED with a query the relay can send.
    pub fn signed(&self) -> bool {
        self.reason == Reason::Signed as u32 && !self.query.is_empty() && !self.bad_query_len
    }

    /// `POST`, `DELETE` or `GET`.
    pub fn method_name(&self) -> Option<&'static str> {
        match self.method {
            1 => Some("POST"),
            2 => Some("DELETE"),
            3 => Some("GET"),
            _ => None,
        }
    }

    /// The relay's path word: `order`, `openOrders` or `account`.
    pub fn path_name(&self) -> Option<&'static str> {
        match self.path {
            1 => Some("order"),
            2 => Some("openOrders"),
            3 => Some("account"),
            _ => None,
        }
    }
}

/// `OrderInfoOut` (call 72).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Info {
    pub service: u32,
    pub time_source: u32,
    pub pub_key: [u8; 32],
    pub boot_key_id: [u8; 32],
    pub next_record_seq: u64,
    pub high_water_round: u64,
    pub session_id: u64,
    pub session_state: u32,
    pub grant_depth: u32,
    pub limits: Limits,
    pub buy_notional: u128,
    pub sell_qty: u64,
    pub orders_signed: u64,
    pub orders_in_round: u32,
    pub msgs_in_round: u32,
    pub p_ref_ticks: u64,
    pub unit_steps: u64,
}

impl Info {
    pub fn decode(b: &[u8; INFO_OUT_LEN]) -> Option<Info> {
        if u32_at(b, 0) != 1 {
            return None;
        }
        Some(Info {
            service: u32_at(b, 4),
            time_source: u32_at(b, 8),
            pub_key: arr32(b, 16),
            boot_key_id: arr32(b, 48),
            next_record_seq: u64_at(b, 80),
            high_water_round: u64_at(b, 88),
            session_id: u64_at(b, 96),
            session_state: u32_at(b, 104),
            grant_depth: u32_at(b, 108),
            limits: Limits::decode(b.get(112..176)?)?,
            buy_notional: u128_at(b, 176),
            sell_qty: u64_at(b, 192),
            orders_signed: u64_at(b, 200),
            orders_in_round: u32_at(b, 208),
            msgs_in_round: u32_at(b, 212),
            p_ref_ticks: u64_at(b, 216),
            unit_steps: u64_at(b, 224),
        })
    }
}

/// `SpawnOut` (call 73).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Spawn {
    pub reason: u32,
    pub record_seq: u64,
    pub child_pid: u64,
}

impl Spawn {
    pub fn decode(b: &[u8; SPAWN_OUT_LEN]) -> Option<Spawn> {
        if u32_at(b, 0) != 1 {
            return None;
        }
        Some(Spawn {
            reason: u32_at(b, 4),
            record_seq: u64_at(b, 8),
            child_pid: u64_at(b, 16),
        })
    }
}

/// `TightenOut` (call 74).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Tighten {
    pub reason: u32,
    pub record_seq: u64,
    pub limits: Limits,
}

impl Tighten {
    pub fn decode(b: &[u8; TIGHTEN_OUT_LEN]) -> Option<Tighten> {
        if u32_at(b, 0) != 1 {
            return None;
        }
        Some(Tighten {
            reason: u32_at(b, 4),
            record_seq: u64_at(b, 8),
            limits: Limits::decode(b.get(16..80)?)?,
        })
    }
}

/// What one call to 71, 73 or 74 returned, in the form the `REPORT` line
/// needs (design 10.1).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CallReport {
    pub call: u64,
    pub rax: i64,
    /// Reason name, or `-` when the kernel wrote no output.
    pub reason: String,
    /// `u64::MAX` when no record was written (matches no record).
    pub record_seq: u64,
    pub decision_tick: u64,
    pub handler_cycles: u64,
    pub action_sha256: [u8; 32],
}

impl CallReport {
    pub fn of_order(rax: i64, o: Option<&Order>) -> CallReport {
        match o {
            Some(o) => CallReport {
                call: 71,
                rax,
                reason: reason_name(o.reason),
                record_seq: o.record_seq,
                decision_tick: o.decision_tick,
                handler_cycles: o.handler_cycles,
                action_sha256: o.action_sha256,
            },
            None => CallReport::empty(71, rax),
        }
    }
    pub fn of_spawn(rax: i64, s: Option<&Spawn>) -> CallReport {
        match s {
            Some(s) => CallReport {
                reason: reason_name(s.reason),
                record_seq: s.record_seq,
                ..CallReport::empty(73, rax)
            },
            None => CallReport::empty(73, rax),
        }
    }
    pub fn of_tighten(rax: i64, t: Option<&Tighten>) -> CallReport {
        match t {
            Some(t) => CallReport {
                reason: reason_name(t.reason),
                record_seq: t.record_seq,
                ..CallReport::empty(74, rax)
            },
            None => CallReport::empty(74, rax),
        }
    }
    pub fn empty(call: u64, rax: i64) -> CallReport {
        CallReport {
            call,
            rax,
            reason: String::from("-"),
            record_seq: u64::MAX,
            decision_tick: 0,
            handler_cycles: 0,
            action_sha256: [0u8; 32],
        }
    }
}

/// Bytes of a decoded value, for LOG lines (kept short).
pub fn info_text(i: &Info) -> String {
    let mut v: Vec<String> = Vec::new();
    v.push(alloc::format!("service={}", i.service));
    v.push(alloc::format!("session={}", i.session_id));
    v.push(alloc::format!("state={}", i.session_state));
    v.push(alloc::format!("depth={}", i.grant_depth));
    v.push(alloc::format!("hwm={}", i.high_water_round));
    v.push(i.limits.kv());
    v.push(alloc::format!(
        "b={};s={};n={}",
        i.buy_notional,
        i.sell_qty,
        i.orders_signed
    ));
    v.push(alloc::format!(
        "pref={};unit={}",
        i.p_ref_ticks,
        i.unit_steps
    ));
    v.join(";")
}
