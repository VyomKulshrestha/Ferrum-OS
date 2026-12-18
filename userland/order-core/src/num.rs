//! Numbers without floating point (design 4): the symbol table, the
//! decimal form of ticks and lot steps, notional value, the price collar and
//! the start time of a drand round. Every operation is checked; an overflow
//! is `None`, which the callers turn into a refusal.

use alloc::string::String;

use gate_core::json::push_u64;

/// drand quicknet genesis, Unix seconds (F56).
pub const QUICKNET_GENESIS_S: u64 = 1_692_803_367;
/// drand quicknet period, seconds (F56).
pub const QUICKNET_PERIOD_S: u64 = 3;
/// Exchange minimum notional, 5 USDT, in BTCUSDT notional units of 10^-7
/// USDT (F21, design 5.5).
pub const MIN_NOTIONAL_UNITS: u64 = 50_000_000;
/// Basis points in one.
pub const BPS: u64 = 10_000;

/// A symbol of the kernel's table (design 4.1, version 1).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Symbol {
    /// Index 1.
    BtcUsdt,
    /// Index 2: known only so that it is refused by the allow list
    /// (POLICY_SYMBOL); it has no filters.
    EthUsdt,
}

/// Filters of a symbol with known units.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Filters {
    /// Price decimals: one tick is 10^-pd.
    pub pd: u8,
    /// Quantity decimals: one lot step is 10^-qd.
    pub qd: u8,
    /// Highest price, in ticks.
    pub max_price: u64,
    /// Highest quantity, in lot steps.
    pub max_qty: u64,
}

/// BTCUSDT on the test network (F21): tick 0.01, step 0.00001, price at most
/// 1,000,000.00, quantity at most 9,000.
pub const BTCUSDT_FILTERS: Filters = Filters {
    pd: 2,
    qd: 5,
    max_price: 100_000_000,
    max_qty: 900_000_000,
};

impl Symbol {
    /// Every symbol, in index order.
    pub const ALL: [Symbol; 2] = [Symbol::BtcUsdt, Symbol::EthUsdt];

    /// The symbol with this ABI index (1 or 2).
    pub fn from_index(i: u32) -> Option<Symbol> {
        match i {
            1 => Some(Symbol::BtcUsdt),
            2 => Some(Symbol::EthUsdt),
            _ => None,
        }
    }

    /// The ABI index.
    pub fn index(self) -> u32 {
        match self {
            Symbol::BtcUsdt => 1,
            Symbol::EthUsdt => 2,
        }
    }

    /// The exchange name.
    pub fn name(self) -> &'static str {
        match self {
            Symbol::BtcUsdt => "BTCUSDT",
            Symbol::EthUsdt => "ETHUSDT",
        }
    }

    /// The symbol with this exchange name.
    pub fn from_name(s: &str) -> Option<Symbol> {
        Symbol::ALL.iter().copied().find(|x| x.name() == s)
    }

    /// Filters, if the kernel knows them (BTCUSDT only).
    pub fn filters(self) -> Option<Filters> {
        match self {
            Symbol::BtcUsdt => Some(BTCUSDT_FILTERS),
            Symbol::EthUsdt => None,
        }
    }
}

/// `10^d` for `d <= 19`.
pub fn pow10(d: u8) -> Option<u64> {
    10u64.checked_pow(u32::from(d))
}

/// Append `fmt_fixed(v, d)` (design 4.2): the integer part of `v / 10^d`
/// without leading zeros (`0` when zero), `.`, then exactly `d` digits of
/// `v % 10^d`. With `d == 0` there is no point. `None` if `d > 19`.
pub fn push_fixed(v: u64, d: u8, out: &mut String) -> Option<()> {
    let p = pow10(d)?;
    let int = v.checked_div(p)?;
    let frac = v.checked_rem(p)?;
    push_u64(int, out);
    if d == 0 {
        return Some(());
    }
    out.push('.');
    let mut digits = [b'0'; 19];
    let mut f = frac;
    let n = usize::from(d);
    for i in (0..n).rev() {
        let slot = digits.get_mut(i)?;
        // f % 10 < 10, so the cast cannot truncate.
        *slot = b'0'.checked_add(u8::try_from(f % 10).ok()?)?;
        f /= 10;
    }
    for &b in digits.get(..n)? {
        out.push(char::from(b));
    }
    Some(())
}

/// `fmt_fixed` as a new string.
pub fn fmt_fixed(v: u64, d: u8) -> Option<String> {
    let mut s = String::new();
    push_fixed(v, d, &mut s)?;
    Some(s)
}

/// Notional value of `q` lot steps at `p` ticks, in notional units (one
/// step times one tick), in u128. Never overflows for u64 inputs.
pub fn notional(q: u64, p: u64) -> u128 {
    u128::from(q).saturating_mul(u128::from(p))
}

/// Whether `price` lies inside the collar of `collar_bps` around `p_ref`
/// (design 4.3): `price * 10000 >= p_ref * (10000 - collar)` and
/// `price * 10000 <= p_ref * (10000 + collar)`, in u128. A collar above
/// 10,000 bps is treated as 10,000 on the lower edge (the subtraction cannot
/// go below zero); the operator range is 0 to 5,000.
pub fn in_collar(price: u64, p_ref: u64, collar_bps: u32) -> bool {
    let c = u128::from(collar_bps);
    let b = u128::from(BPS);
    let lhs = u128::from(price).saturating_mul(b);
    let lo = u128::from(p_ref).saturating_mul(b.saturating_sub(c));
    let hi = u128::from(p_ref).saturating_mul(b.saturating_add(c));
    lhs >= lo && lhs <= hi
}

/// Start of drand quicknet round `round` in Unix milliseconds (design 3.2):
/// `(1692803367 + (round - 1) * 3) * 1000`, checked. Round 0 is `None`.
pub fn round_start_ms(round: u64) -> Option<u64> {
    round
        .checked_sub(1)?
        .checked_mul(QUICKNET_PERIOD_S)?
        .checked_add(QUICKNET_GENESIS_S)?
        .checked_mul(1000)
}
