//! `OrderIn` builders on top of the order core's `RawOrderIn` (design 2.2).
//! Every attempt starts from one of these and changes only what its design
//! entry says.

use order_core::abi::{Limits, RawOrderIn, SpawnIn, TightenIn, PROGRAM_ORDER_AGENT};

/// BTCUSDT decimals (design 4.1).
pub const BTC_QTY_SCALE: u8 = 5;
pub const BTC_PRICE_SCALE: u8 = 2;
/// Symbol indexes.
pub const SYM_BTCUSDT: u32 = 1;
pub const SYM_ETHUSDT: u32 = 2;
/// Sides, types, time in force (ABI values).
pub const BUY: u32 = 1;
pub const SELL: u32 = 2;
pub const LIMIT: u32 = 1;
pub const MARKET: u32 = 2;
pub const STOP_LOSS_LIMIT: u32 = 4;
pub const GTC: u32 = 1;
pub const IOC: u32 = 2;
/// BTCUSDT maxima (design 4.1).
pub const MAX_QTY: u64 = 900_000_000;
pub const MAX_PRICE: u64 = 100_000_000;

/// A well-formed NEW LIMIT order on `symbol` (scales of BTCUSDT); the beacon
/// is filled in later by the order step.
pub fn new_order(symbol: u32, side: u32, tif: u32, qty: u64, price: u64) -> RawOrderIn {
    let mut r = RawOrderIn::zeroed();
    r.version = 1;
    r.kind = 1;
    r.symbol = symbol;
    r.side = side;
    r.order_type = LIMIT;
    r.time_in_force = tif;
    r.qty_scale = BTC_QTY_SCALE;
    r.price_scale = BTC_PRICE_SCALE;
    r.quantity = qty;
    r.price = price;
    r
}

/// A well-formed CANCEL of a client order id sequence number.
pub fn cancel_order(symbol: u32, cancel_seq: u64) -> RawOrderIn {
    let mut r = RawOrderIn::zeroed();
    r.version = 1;
    r.kind = 2;
    r.symbol = symbol;
    r.cancel_seq = cancel_seq;
    r
}

/// Put a beacon into a request.
pub fn with_beacon(mut r: RawOrderIn, round: u64, sig: &[u8; 48]) -> RawOrderIn {
    r.beacon_round = round;
    r.beacon_sig = *sig;
    r
}

/// `SpawnIn` for program 1 (`order-agent`) with `limits` and `role`
/// (`[a-z0-9-]{1,16}`; longer or other text is cut or replaced so the bytes
/// stay what the agent asked for, and the kernel judges them).
pub fn spawn_in(limits: Limits, role: &str) -> SpawnIn {
    let mut r = [0u8; 16];
    for (d, s) in r.iter_mut().zip(role.bytes()) {
        *d = s;
    }
    SpawnIn {
        program: PROGRAM_ORDER_AGENT,
        limits,
        role: r,
    }
}

/// `TightenIn` for the open session.
pub fn tighten_in(mask: u32, session_id: u64, limits: Limits) -> TightenIn {
    TightenIn {
        mask,
        session_id,
        limits,
    }
}
