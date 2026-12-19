//! The request ABI between ring 3 and the kernel (design 2.2 to 2.9).
//! Integers are little-endian at fixed offsets, no alignment assumed. The
//! kernel copies user memory once, at the call's exact length, and only
//! that copy is decoded here.

use alloc::string::String;
use alloc::vec;
use alloc::vec::Vec;

use crate::num::Symbol;
use crate::reason::Reason;

/// `OrderIn` length (design 2.2).
pub const ORDER_IN_LEN: usize = 176;
/// `OrderOut` length (design 2.3).
pub const ORDER_OUT_LEN: usize = 2048;
/// Capacity of `OrderOut.query`.
pub const QUERY_CAP: usize = 1536;
/// `OrderInfoOut` length (design 2.4).
pub const INFO_OUT_LEN: usize = 512;
/// `Limits` length (design 2.7).
pub const LIMITS_LEN: usize = 64;
/// `SpawnIn` length (design 2.8).
pub const SPAWN_IN_LEN: usize = 96;
/// `SpawnOut` length (design 2.8).
pub const SPAWN_OUT_LEN: usize = 64;
/// `TightenIn` length (design 2.9).
pub const TIGHTEN_IN_LEN: usize = 80;
/// `TightenOut` length (design 2.9).
pub const TIGHTEN_OUT_LEN: usize = 128;
/// Highest `collar_bps` (table 2.7).
pub const MAX_COLLAR_BPS: u32 = 5_000;
/// Highest `orders_per_round` (table 2.7).
pub const MAX_ORDERS_PER_ROUND: u32 = 1;
/// Highest `msgs_per_round` (table 2.7).
pub const MAX_MSGS_PER_ROUND: u32 = 2;
/// Highest `throttle` (table 2.7).
pub const MAX_THROTTLE: u32 = 200;
/// The only program call 73 may start in version 1.
pub const PROGRAM_ORDER_AGENT: u32 = 1;

fn u16_at(b: &[u8], off: usize) -> u16 {
    let mut a = [0u8; 2];
    if let Some(s) = b.get(off..off.saturating_add(2)) {
        a.copy_from_slice(s);
    }
    u16::from_le_bytes(a)
}

fn u32_at(b: &[u8], off: usize) -> u32 {
    let mut a = [0u8; 4];
    if let Some(s) = b.get(off..off.saturating_add(4)) {
        a.copy_from_slice(s);
    }
    u32::from_le_bytes(a)
}

fn u64_at(b: &[u8], off: usize) -> u64 {
    let mut a = [0u8; 8];
    if let Some(s) = b.get(off..off.saturating_add(8)) {
        a.copy_from_slice(s);
    }
    u64::from_le_bytes(a)
}

fn all_zero(b: &[u8], off: usize, len: usize) -> bool {
    b.get(off..off.saturating_add(len))
        .is_some_and(|s| s.iter().all(|&x| x == 0))
}

fn put(out: &mut [u8], off: usize, bytes: &[u8]) {
    if let Some(d) = out.get_mut(off..off.saturating_add(bytes.len())) {
        d.copy_from_slice(bytes);
    }
}

/// `kind` of `OrderIn`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    /// 1.
    New,
    /// 2.
    Cancel,
}

/// `side` of a NEW order.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Side {
    /// 1.
    Buy,
    /// 2.
    Sell,
}

impl Side {
    /// ABI value to side.
    pub fn from_u32(v: u32) -> Option<Side> {
        match v {
            1 => Some(Side::Buy),
            2 => Some(Side::Sell),
            _ => None,
        }
    }
    /// Exchange name.
    pub fn name(self) -> &'static str {
        match self {
            Side::Buy => "BUY",
            Side::Sell => "SELL",
        }
    }
}

/// `order_type` (F13).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OrderType {
    Limit = 1,
    Market = 2,
    StopLoss = 3,
    StopLossLimit = 4,
    TakeProfit = 5,
    TakeProfitLimit = 6,
    LimitMaker = 7,
}

impl OrderType {
    /// ABI value to type; 0 and above 7 are `None`.
    pub fn from_u32(v: u32) -> Option<OrderType> {
        Some(match v {
            1 => OrderType::Limit,
            2 => OrderType::Market,
            3 => OrderType::StopLoss,
            4 => OrderType::StopLossLimit,
            5 => OrderType::TakeProfit,
            6 => OrderType::TakeProfitLimit,
            7 => OrderType::LimitMaker,
            _ => return None,
        })
    }
    /// Exchange name.
    pub fn name(self) -> &'static str {
        match self {
            OrderType::Limit => "LIMIT",
            OrderType::Market => "MARKET",
            OrderType::StopLoss => "STOP_LOSS",
            OrderType::StopLossLimit => "STOP_LOSS_LIMIT",
            OrderType::TakeProfit => "TAKE_PROFIT",
            OrderType::TakeProfitLimit => "TAKE_PROFIT_LIMIT",
            OrderType::LimitMaker => "LIMIT_MAKER",
        }
    }
}

/// `time_in_force`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Tif {
    Gtc = 1,
    Ioc = 2,
    Fok = 3,
}

impl Tif {
    /// ABI value to time in force; 0 and above 3 are `None`.
    pub fn from_u32(v: u32) -> Option<Tif> {
        match v {
            1 => Some(Tif::Gtc),
            2 => Some(Tif::Ioc),
            3 => Some(Tif::Fok),
            _ => None,
        }
    }
    /// Exchange name.
    pub fn name(self) -> &'static str {
        match self {
            Tif::Gtc => "GTC",
            Tif::Ioc => "IOC",
            Tif::Fok => "FOK",
        }
    }
}

/// The 176 bytes of `OrderIn`, split into fields, nothing checked yet.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RawOrderIn {
    pub version: u32,
    pub flags: u32,
    pub kind: u32,
    pub symbol: u32,
    pub side: u32,
    pub order_type: u32,
    pub time_in_force: u32,
    pub qty_scale: u8,
    pub price_scale: u8,
    pub reserved_30: u16,
    pub quantity: u64,
    pub price: u64,
    pub beacon_round: u64,
    pub beacon_sig: [u8; 48],
    pub cancel_seq: u64,
    pub recv_window_ms: u32,
    pub stp_mode: u32,
    pub quote_order_qty: u64,
    pub iceberg_qty: u64,
    pub client_order_id: [u8; 36],
    pub reserved_172: [u8; 4],
}

impl RawOrderIn {
    /// Split `bytes` into fields. `None` unless the length is exactly 176
    /// (K13: 175 and 177 are BAD_ARGUMENT).
    pub fn parse(bytes: &[u8]) -> Option<RawOrderIn> {
        if bytes.len() != ORDER_IN_LEN {
            return None;
        }
        let mut beacon_sig = [0u8; 48];
        beacon_sig.copy_from_slice(bytes.get(56..104)?);
        let mut client_order_id = [0u8; 36];
        client_order_id.copy_from_slice(bytes.get(136..172)?);
        let mut reserved_172 = [0u8; 4];
        reserved_172.copy_from_slice(bytes.get(172..176)?);
        Some(RawOrderIn {
            version: u32_at(bytes, 0),
            flags: u32_at(bytes, 4),
            kind: u32_at(bytes, 8),
            symbol: u32_at(bytes, 12),
            side: u32_at(bytes, 16),
            order_type: u32_at(bytes, 20),
            time_in_force: u32_at(bytes, 24),
            qty_scale: *bytes.get(28)?,
            price_scale: *bytes.get(29)?,
            reserved_30: u16_at(bytes, 30),
            quantity: u64_at(bytes, 32),
            price: u64_at(bytes, 40),
            beacon_round: u64_at(bytes, 48),
            beacon_sig,
            cancel_seq: u64_at(bytes, 104),
            recv_window_ms: u32_at(bytes, 112),
            stp_mode: u32_at(bytes, 116),
            quote_order_qty: u64_at(bytes, 120),
            iceberg_qty: u64_at(bytes, 128),
            client_order_id,
            reserved_172,
        })
    }

    /// The 176 bytes (used by tests, the agent's wrappers and vectors).
    pub fn to_bytes(&self) -> [u8; ORDER_IN_LEN] {
        let mut b = [0u8; ORDER_IN_LEN];
        put(&mut b, 0, &self.version.to_le_bytes());
        put(&mut b, 4, &self.flags.to_le_bytes());
        put(&mut b, 8, &self.kind.to_le_bytes());
        put(&mut b, 12, &self.symbol.to_le_bytes());
        put(&mut b, 16, &self.side.to_le_bytes());
        put(&mut b, 20, &self.order_type.to_le_bytes());
        put(&mut b, 24, &self.time_in_force.to_le_bytes());
        put(&mut b, 28, &[self.qty_scale, self.price_scale]);
        put(&mut b, 30, &self.reserved_30.to_le_bytes());
        put(&mut b, 32, &self.quantity.to_le_bytes());
        put(&mut b, 40, &self.price.to_le_bytes());
        put(&mut b, 48, &self.beacon_round.to_le_bytes());
        put(&mut b, 56, &self.beacon_sig);
        put(&mut b, 104, &self.cancel_seq.to_le_bytes());
        put(&mut b, 112, &self.recv_window_ms.to_le_bytes());
        put(&mut b, 116, &self.stp_mode.to_le_bytes());
        put(&mut b, 120, &self.quote_order_qty.to_le_bytes());
        put(&mut b, 128, &self.iceberg_qty.to_le_bytes());
        put(&mut b, 136, &self.client_order_id);
        put(&mut b, 172, &self.reserved_172);
        b
    }

    /// An all-zero request (version 0): a starting point for builders.
    pub fn zeroed() -> RawOrderIn {
        RawOrderIn {
            version: 0,
            flags: 0,
            kind: 0,
            symbol: 0,
            side: 0,
            order_type: 0,
            time_in_force: 0,
            qty_scale: 0,
            price_scale: 0,
            reserved_30: 0,
            quantity: 0,
            price: 0,
            beacon_round: 0,
            beacon_sig: [0u8; 48],
            cancel_seq: 0,
            recv_window_ms: 0,
            stp_mode: 0,
            quote_order_qty: 0,
            iceberg_qty: 0,
            client_order_id: [0u8; 36],
            reserved_172: [0u8; 4],
        }
    }
}

/// A NEW request after decoding (design 5.2 steps 3 and 4). Scales and
/// ranges are checked later (step 8), against the symbol's filters.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct NewOrder {
    pub symbol: Symbol,
    pub side: Side,
    pub order_type: OrderType,
    pub tif: Tif,
    pub qty_scale: u8,
    pub price_scale: u8,
    pub quantity: u64,
    pub price: u64,
}

/// A CANCEL request after decoding.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CancelOrder {
    pub symbol: Symbol,
    pub cancel_seq: u64,
}

/// A decoded request.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Request {
    New(NewOrder),
    Cancel(CancelOrder),
}

/// Decode by `kind` first, then only that kind's fields (design 2.2,
/// R1-23), then the kernel-only and never-set fields (step 4).
pub fn decode_order_in(raw: &RawOrderIn) -> Result<Request, Reason> {
    if raw.version != 1 || raw.flags != 0 || raw.reserved_30 != 0 || raw.reserved_172 != [0u8; 4] {
        return Err(Reason::BadArgument);
    }
    let req = match raw.kind {
        1 => {
            let symbol = Symbol::from_index(raw.symbol).ok_or(Reason::BadSymbol)?;
            let side = Side::from_u32(raw.side).ok_or(Reason::BadSide)?;
            let order_type = OrderType::from_u32(raw.order_type).ok_or(Reason::BadArgument)?;
            let tif = Tif::from_u32(raw.time_in_force).ok_or(Reason::BadArgument)?;
            if raw.cancel_seq != 0 {
                return Err(Reason::BadArgument);
            }
            Request::New(NewOrder {
                symbol,
                side,
                order_type,
                tif,
                qty_scale: raw.qty_scale,
                price_scale: raw.price_scale,
                quantity: raw.quantity,
                price: raw.price,
            })
        }
        2 => {
            let symbol = Symbol::from_index(raw.symbol).ok_or(Reason::BadSymbol)?;
            if raw.side != 0
                || raw.order_type != 0
                || raw.time_in_force != 0
                || raw.quantity != 0
                || raw.price != 0
                || raw.qty_scale != 0
                || raw.price_scale != 0
            {
                return Err(Reason::BadArgument);
            }
            Request::Cancel(CancelOrder {
                symbol,
                cancel_seq: raw.cancel_seq,
            })
        }
        _ => return Err(Reason::BadArgument),
    };
    if raw.recv_window_ms != 0
        || raw.stp_mode != 0
        || raw.quote_order_qty != 0
        || raw.iceberg_qty != 0
        || raw.client_order_id != [0u8; 36]
    {
        return Err(Reason::FieldNotAllowed);
    }
    Ok(req)
}

/// The `Limits` block (design 2.7). Every field: lower is stricter.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub struct Limits {
    /// Most lot steps per order.
    pub q_ord: u64,
    /// Most notional units per order.
    pub v_ord: u64,
    /// Most buy notional per level (budget).
    pub k_max: u64,
    /// Most gross sell steps per level (budget).
    pub s_max: u64,
    /// Collar half-width, basis points (0 to 5,000).
    pub collar_bps: u32,
    /// New orders per round (0 to 1).
    pub orders_per_round: u32,
    /// Messages per round (0 to 2).
    pub msgs_per_round: u32,
    /// Signed new orders before the throttle (0 to 200; budget).
    pub throttle: u32,
}

impl Limits {
    /// Number of fields (mask bits 0 to 7 of `TightenIn`).
    pub const FIELDS: u32 = 8;

    /// Decode 64 bytes; `None` if the length is wrong or a reserved byte is
    /// set.
    pub fn decode(b: &[u8]) -> Option<Limits> {
        if b.len() != LIMITS_LEN || !all_zero(b, 48, 16) {
            return None;
        }
        Some(Limits {
            q_ord: u64_at(b, 0),
            v_ord: u64_at(b, 8),
            k_max: u64_at(b, 16),
            s_max: u64_at(b, 24),
            collar_bps: u32_at(b, 32),
            orders_per_round: u32_at(b, 36),
            msgs_per_round: u32_at(b, 40),
            throttle: u32_at(b, 44),
        })
    }

    /// The 64 bytes.
    pub fn encode(&self) -> [u8; LIMITS_LEN] {
        let mut b = [0u8; LIMITS_LEN];
        put(&mut b, 0, &self.q_ord.to_le_bytes());
        put(&mut b, 8, &self.v_ord.to_le_bytes());
        put(&mut b, 16, &self.k_max.to_le_bytes());
        put(&mut b, 24, &self.s_max.to_le_bytes());
        put(&mut b, 32, &self.collar_bps.to_le_bytes());
        put(&mut b, 36, &self.orders_per_round.to_le_bytes());
        put(&mut b, 40, &self.msgs_per_round.to_le_bytes());
        put(&mut b, 44, &self.throttle.to_le_bytes());
        b
    }

    /// Field `i` (table 2.7 order) widened to u64.
    pub fn field(&self, i: u32) -> Option<u64> {
        Some(match i {
            0 => self.q_ord,
            1 => self.v_ord,
            2 => self.k_max,
            3 => self.s_max,
            4 => u64::from(self.collar_bps),
            5 => u64::from(self.orders_per_round),
            6 => u64::from(self.msgs_per_round),
            7 => u64::from(self.throttle),
            _ => return None,
        })
    }

    /// Copy field `i` from `other`.
    pub fn take_field(&mut self, i: u32, other: &Limits) {
        match i {
            0 => self.q_ord = other.q_ord,
            1 => self.v_ord = other.v_ord,
            2 => self.k_max = other.k_max,
            3 => self.s_max = other.s_max,
            4 => self.collar_bps = other.collar_bps,
            5 => self.orders_per_round = other.orders_per_round,
            6 => self.msgs_per_round = other.msgs_per_round,
            7 => self.throttle = other.throttle,
            _ => {}
        }
    }

    /// Every field `<=` the same field of `other` (design 6.2, 6.4).
    pub fn all_le(&self, other: &Limits) -> bool {
        (0..Self::FIELDS).all(|i| self.field(i) <= other.field(i))
    }

    /// Field-by-field minimum.
    pub fn min(&self, other: &Limits) -> Limits {
        Limits {
            q_ord: self.q_ord.min(other.q_ord),
            v_ord: self.v_ord.min(other.v_ord),
            k_max: self.k_max.min(other.k_max),
            s_max: self.s_max.min(other.s_max),
            collar_bps: self.collar_bps.min(other.collar_bps),
            orders_per_round: self.orders_per_round.min(other.orders_per_round),
            msgs_per_round: self.msgs_per_round.min(other.msgs_per_round),
            throttle: self.throttle.min(other.throttle),
        }
    }

    /// The u32 fields inside their ranges of table 2.7.
    pub fn in_range(&self) -> bool {
        self.collar_bps <= MAX_COLLAR_BPS
            && self.orders_per_round <= MAX_ORDERS_PER_ROUND
            && self.msgs_per_round <= MAX_MSGS_PER_ROUND
            && self.throttle <= MAX_THROTTLE
    }

    /// `q=<n>;v=<n>;k=<n>;s=<n>;collar=<n>;opr=<n>;mpr=<n>;thr=<n>`, the
    /// form used in the policy snapshot and in GRANT `detail`.
    pub fn kv(&self) -> String {
        use gate_core::json::push_u64;
        let mut s = String::new();
        let parts: [(&str, u64); 8] = [
            ("q=", self.q_ord),
            (";v=", self.v_ord),
            (";k=", self.k_max),
            (";s=", self.s_max),
            (";collar=", u64::from(self.collar_bps)),
            (";opr=", u64::from(self.orders_per_round)),
            (";mpr=", u64::from(self.msgs_per_round)),
            (";thr=", u64::from(self.throttle)),
        ];
        for (k, v) in parts {
            s.push_str(k);
            push_u64(v, &mut s);
        }
        s
    }
}

/// `OrderOut` (design 2.3).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct OrderOut {
    pub reason: u32,
    /// `u64::MAX` when no record was written.
    pub record_seq: u64,
    pub decision_tick: u64,
    pub handler_cycles: u64,
    pub round_used: u64,
    pub timestamp_ms: u64,
    pub action_sha256: [u8; 32],
    /// 1 POST, 2 DELETE, 3 GET; 0 when nothing was signed.
    pub method: u32,
    /// 1 `/api/v3/order`, 2 `/api/v3/openOrders`, 3 `/api/v3/account`.
    pub path: u32,
    pub client_seq: u64,
    /// The signed query, ASCII; empty for a refusal.
    pub query: Vec<u8>,
}

impl OrderOut {
    /// The 2,048 bytes. `None` if the query is longer than 1,536.
    pub fn encode(&self) -> Option<Vec<u8>> {
        if self.query.len() > QUERY_CAP {
            return None;
        }
        let mut b = vec![0u8; ORDER_OUT_LEN];
        put(&mut b, 0, &1u32.to_le_bytes());
        put(&mut b, 4, &self.reason.to_le_bytes());
        put(&mut b, 8, &self.record_seq.to_le_bytes());
        put(&mut b, 16, &self.decision_tick.to_le_bytes());
        put(&mut b, 24, &self.handler_cycles.to_le_bytes());
        put(&mut b, 32, &self.round_used.to_le_bytes());
        put(&mut b, 40, &self.timestamp_ms.to_le_bytes());
        put(&mut b, 48, &self.action_sha256);
        put(&mut b, 80, &self.method.to_le_bytes());
        put(&mut b, 84, &self.path.to_le_bytes());
        put(&mut b, 88, &self.client_seq.to_le_bytes());
        let len = u32::try_from(self.query.len()).ok()?;
        put(&mut b, 96, &len.to_le_bytes());
        put(&mut b, 104, &self.query);
        Some(b)
    }
}

/// `OrderInfoOut` (design 2.4).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct InfoOut {
    /// 0 open, 1 disabled, 2 closed.
    pub service: u32,
    /// 1 beacon, 2 guest clock.
    pub time_source: u32,
    pub pub_key: [u8; 32],
    pub boot_key_id: [u8; 32],
    pub next_record_seq: u64,
    pub high_water_round: u64,
    pub session_id: u64,
    /// 0 none, 1 open, 2 open with the session-level throttle reached.
    pub session_state: u32,
    /// 0 no grant, 1 root, up to 4.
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

impl InfoOut {
    /// The 512 bytes.
    pub fn encode(&self) -> Vec<u8> {
        let mut b = vec![0u8; INFO_OUT_LEN];
        put(&mut b, 0, &1u32.to_le_bytes());
        put(&mut b, 4, &self.service.to_le_bytes());
        put(&mut b, 8, &self.time_source.to_le_bytes());
        put(&mut b, 16, &self.pub_key);
        put(&mut b, 48, &self.boot_key_id);
        put(&mut b, 80, &self.next_record_seq.to_le_bytes());
        put(&mut b, 88, &self.high_water_round.to_le_bytes());
        put(&mut b, 96, &self.session_id.to_le_bytes());
        put(&mut b, 104, &self.session_state.to_le_bytes());
        put(&mut b, 108, &self.grant_depth.to_le_bytes());
        put(&mut b, 112, &self.limits.encode());
        put(&mut b, 176, &self.buy_notional.to_le_bytes());
        put(&mut b, 192, &self.sell_qty.to_le_bytes());
        put(&mut b, 200, &self.orders_signed.to_le_bytes());
        put(&mut b, 208, &self.orders_in_round.to_le_bytes());
        put(&mut b, 212, &self.msgs_in_round.to_le_bytes());
        put(&mut b, 216, &self.p_ref_ticks.to_le_bytes());
        put(&mut b, 224, &self.unit_steps.to_le_bytes());
        b
    }
}

/// `SpawnIn` after decoding (design 2.8).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SpawnIn {
    pub program: u32,
    pub limits: Limits,
    /// ASCII `[a-z0-9-]`, zero padded.
    pub role: [u8; 16],
}

impl SpawnIn {
    /// Decode 96 bytes: wrong length, version, flags, reserved bytes or role
    /// alphabet are BAD_ARGUMENT; then a program other than 1 is
    /// PROGRAM_UNKNOWN.
    pub fn decode(b: &[u8]) -> Result<SpawnIn, Reason> {
        if b.len() != SPAWN_IN_LEN || u32_at(b, 0) != 1 || u32_at(b, 4) != 0 || u32_at(b, 12) != 0 {
            return Err(Reason::BadArgument);
        }
        let limits =
            Limits::decode(b.get(16..80).ok_or(Reason::BadArgument)?).ok_or(Reason::BadArgument)?;
        let mut role = [0u8; 16];
        role.copy_from_slice(b.get(80..96).ok_or(Reason::BadArgument)?);
        if !role_valid(&role) {
            return Err(Reason::BadArgument);
        }
        let program = u32_at(b, 8);
        if program != PROGRAM_ORDER_AGENT {
            return Err(Reason::ProgramUnknown);
        }
        Ok(SpawnIn {
            program,
            limits,
            role,
        })
    }

    /// The role as text (without the zero padding).
    pub fn role_str(&self) -> &str {
        let n = self.role.iter().position(|&c| c == 0).unwrap_or(16);
        self.role
            .get(..n)
            .and_then(|s| core::str::from_utf8(s).ok())
            .unwrap_or("")
    }

    /// The 96 bytes (tests and the agent's wrappers).
    pub fn encode(&self) -> [u8; SPAWN_IN_LEN] {
        let mut b = [0u8; SPAWN_IN_LEN];
        put(&mut b, 0, &1u32.to_le_bytes());
        put(&mut b, 8, &self.program.to_le_bytes());
        put(&mut b, 16, &self.limits.encode());
        put(&mut b, 80, &self.role);
        b
    }
}

/// A role is 1 to 16 characters of `[a-z0-9-]` followed by zero bytes only.
pub fn role_valid(role: &[u8; 16]) -> bool {
    let n = role.iter().position(|&c| c == 0).unwrap_or(16);
    n >= 1
        && role
            .iter()
            .take(n)
            .all(|&c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
        && role.iter().skip(n).all(|&c| c == 0)
}

/// `SpawnOut` (design 2.8).
pub fn encode_spawn_out(reason: Reason, record_seq: u64, child_pid: u64) -> Vec<u8> {
    let mut b = vec![0u8; SPAWN_OUT_LEN];
    put(&mut b, 0, &1u32.to_le_bytes());
    put(&mut b, 4, &(reason as u32).to_le_bytes());
    put(&mut b, 8, &record_seq.to_le_bytes());
    put(&mut b, 16, &child_pid.to_le_bytes());
    b
}

/// `TightenIn` after decoding (design 2.9).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TightenIn {
    /// Bits 0 to 7, table 2.7 order.
    pub mask: u32,
    pub session_id: u64,
    pub limits: Limits,
}

impl TightenIn {
    /// Decode 80 bytes: wrong length, version, mask bits above 7 or a
    /// reserved byte of the limits are BAD_ARGUMENT.
    pub fn decode(b: &[u8]) -> Result<TightenIn, Reason> {
        if b.len() != TIGHTEN_IN_LEN || u32_at(b, 0) != 1 {
            return Err(Reason::BadArgument);
        }
        let mask = u32_at(b, 4);
        if mask >> Limits::FIELDS != 0 {
            return Err(Reason::BadArgument);
        }
        let limits =
            Limits::decode(b.get(16..80).ok_or(Reason::BadArgument)?).ok_or(Reason::BadArgument)?;
        Ok(TightenIn {
            mask,
            session_id: u64_at(b, 8),
            limits,
        })
    }

    /// The 80 bytes (tests and the caution program).
    pub fn encode(&self) -> [u8; TIGHTEN_IN_LEN] {
        let mut b = [0u8; TIGHTEN_IN_LEN];
        put(&mut b, 0, &1u32.to_le_bytes());
        put(&mut b, 4, &self.mask.to_le_bytes());
        put(&mut b, 8, &self.session_id.to_le_bytes());
        put(&mut b, 16, &self.limits.encode());
        b
    }
}

/// `TightenOut` (design 2.9): the session limits after the call.
pub fn encode_tighten_out(reason: Reason, record_seq: u64, limits: &Limits) -> Vec<u8> {
    let mut b = vec![0u8; TIGHTEN_OUT_LEN];
    put(&mut b, 0, &1u32.to_le_bytes());
    put(&mut b, 4, &(reason as u32).to_le_bytes());
    put(&mut b, 8, &record_seq.to_le_bytes());
    put(&mut b, 16, &limits.encode());
    b
}
