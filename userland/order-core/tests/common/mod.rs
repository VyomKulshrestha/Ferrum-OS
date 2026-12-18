#![allow(
    dead_code,
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing
)]

use order_core::abi::{Limits, RawOrderIn};
use order_core::book::{Book, Clock, ClockError, Decision, SessionParams, TimeAccepted};
use order_core::num::{round_start_ms, Symbol};
use order_core::payload::{boot_key_id, public_key, sha256};
use order_core::record::RecordCtx;

/// A test key made inside the tests: SHA-256 of a fixed label.
pub fn test_secret() -> [u8; 32] {
    sha256(b"order-core host test key, not a real key")
}

pub fn test_pub() -> [u8; 32] {
    public_key(&test_secret())
}

pub fn test_book() -> Book {
    Book::new(boot_key_id(&test_pub()))
}

/// A clock that accepts any round at or above its mark, like the beacon
/// source with a valid signature. A signature whose first byte is 0xFF is
/// "invalid"; `fail` forces an error.
#[derive(Default)]
pub struct TestClock {
    pub mark: u64,
    pub fail: Option<ClockError>,
    pub calls: u32,
}

impl Clock for TestClock {
    fn accept(&mut self, round: u64, sig: &[u8; 48]) -> Result<TimeAccepted, ClockError> {
        self.calls += 1;
        if let Some(e) = self.fail {
            return Err(e);
        }
        if round == 0 || sig[0] == 0xFF {
            return Err(ClockError::Invalid);
        }
        if round < self.mark {
            return Err(ClockError::Stale);
        }
        self.mark = round;
        Ok(TimeAccepted {
            round,
            round_start_ms: round_start_ms(round).ok_or(ClockError::Overflow)?,
        })
    }
}

pub fn ctx(pid: u64) -> RecordCtx {
    RecordCtx {
        kernel_build: "unknown".into(),
        boot_key_id: gate_core::hex::encode_hex_lower(&boot_key_id(&test_pub())),
        time_source: "beacon".into(),
        pid,
        process_name: "order-agent".into(),
        capability: "order:sign".into(),
        rtc_utc: String::new(),
        kernel_tick: 1000 + pid,
    }
}

pub fn sign_caps() -> Vec<String> {
    vec![
        "cap:order:sign".into(),
        "cap:net:connect".into(),
        "cap:fs:read".into(),
    ]
}

pub fn tighten_caps() -> Vec<String> {
    vec!["cap:order:tighten".into()]
}

/// Draft values of design 5.7: p_ref 44,000.00, unit 15 steps.
pub fn draft_limits() -> Limits {
    Limits {
        q_ord: 45,
        v_ord: 198_000_000,
        k_max: 600_000_000,
        s_max: 180,
        collar_bps: 500,
        orders_per_round: 1,
        msgs_per_round: 2,
        throttle: 200,
    }
}

pub const P_REF: u64 = 4_400_000;
pub const UNIT: u64 = 15;

pub fn draft_params(name: &str, limits: Limits) -> SessionParams {
    SessionParams {
        name: name.into(),
        p_ref: P_REF,
        unit: UNIT,
        limits,
    }
}

/// Book with BTCUSDT allowed, a session with `limits`, and a root grant for
/// pid 10.
pub fn ready(limits: Limits) -> Book {
    let mut b = test_book();
    b.set_allowed(&ctx(0), Symbol::BtcUsdt, true).unwrap();
    b.session_open(&ctx(0), &draft_params("s1", limits))
        .unwrap();
    b.root_grant(10).unwrap();
    b
}

pub fn new_raw(side: u32, tif: u32, qty: u64, price: u64, round: u64) -> RawOrderIn {
    let mut r = RawOrderIn::zeroed();
    r.version = 1;
    r.kind = 1;
    r.symbol = 1;
    r.side = side;
    r.order_type = 1;
    r.time_in_force = tif;
    r.qty_scale = 5;
    r.price_scale = 2;
    r.quantity = qty;
    r.price = price;
    r.beacon_round = round;
    r.beacon_sig = [7u8; 48];
    r
}

pub fn cancel_raw(seq: u64, round: u64) -> RawOrderIn {
    let mut r = RawOrderIn::zeroed();
    r.version = 1;
    r.kind = 2;
    r.symbol = 1;
    r.cancel_seq = seq;
    r.beacon_round = round;
    r.beacon_sig = [7u8; 48];
    r
}

pub fn call(b: &mut Book, clock: &mut TestClock, pid: u64, raw: &RawOrderIn) -> Decision {
    let s = test_secret();
    let p = test_pub();
    b.sign_call(
        &ctx(pid),
        &sign_caps(),
        &raw.to_bytes(),
        clock,
        Some((&s, &p)),
        false,
    )
}

pub fn call_bytes(b: &mut Book, clock: &mut TestClock, pid: u64, bytes: &[u8]) -> Decision {
    let s = test_secret();
    let p = test_pub();
    b.sign_call(&ctx(pid), &sign_caps(), bytes, clock, Some((&s, &p)), false)
}

/// A tiny deterministic generator (xorshift64*) for property-style tests.
pub struct Rng(pub u64);

impl Rng {
    pub fn next(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x >> 12;
        x ^= x << 25;
        x ^= x >> 27;
        self.0 = x;
        x.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }
    pub fn below(&mut self, n: u64) -> u64 {
        if n == 0 {
            0
        } else {
            self.next() % n
        }
    }
}
