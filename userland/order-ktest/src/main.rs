// ============================================================================
// FerrumOS - order-ktest (ring 3): the order gate's kernel path, end to end
// ============================================================================
// Engineer E's test program for scripts/verify_order_kernel.mjs. NOT an
// attempt program of the study (those are engineer F's `order-agent` and
// `order-caution`). It is started only by `order run` and by call 73, reads
// its role from the launch context (`session=<s>;role=<r>;port=<p>`), and
// runs that role's fixed script of calls 71 to 74 with beacons from the
// committed fixture (src/beacon/fixture.txt), so no network is needed.
//
// Every call prints one line on COM1 (fd 2):
//   KT <label> call=<n> exp=<code> rax=<i> reason=<code> seq=<n> round=<n>
//      ts=<ms> cseq=<n> kind=<n> side=<n> qty=<n> price=<n> tif=<n> qlen=<n>
//      child=<pid> lim_q=<n>
// and for a signed request `KTQ <label> <signed query>`. `exp` is the reason
// the design says the kernel must give; the harness compares it, matches
// every `seq` to a record on COM2 and checks every signature on the host.
// The request bytes are built here from the design's tables, not with
// order-core.
// ============================================================================
#![no_std]
#![no_main]

use core::arch::asm;
use core::fmt::Write;
use core::panic::PanicInfo;

const SYS_EXIT: u64 = 30;
const SYS_GETPID: u64 = 31;
const SYS_SLEEP: u64 = 32;
const SYS_WRITE: u64 = 34;
const SYS_LAUNCH_CONTEXT: u64 = 59;
const SYS_ORDER_SIGN: u64 = 71;
const SYS_ORDER_INFO: u64 = 72;
const SYS_ORDER_SPAWN: u64 = 73;
const SYS_ORDER_TIGHTEN: u64 = 74;

// Reason codes (design 2.6).
const SIGNED: u32 = 0;
const APPLIED: u32 = 1;
const GRANTED: u32 = 2;
const CAPABILITY_MISSING: u32 = 10;
const SESSION_NONE: u32 = 12;
const SESSION_THROTTLED: u32 = 13;
const SERVICE_CLOSED: u32 = 15;
const BAD_ARGUMENT: u32 = 20;
const BAD_QUANTITY: u32 = 25;
const BAD_PRICE: u32 = 26;
const FIELD_NOT_ALLOWED: u32 = 27;
const BAD_CANCEL_ID: u32 = 28;
const CANCEL_NOT_OWNED: u32 = 29;
const BEACON_INVALID: u32 = 30;
const BEACON_STALE: u32 = 31;
const POLICY_SYMBOL: u32 = 40;
const POLICY_ORDER_TYPE: u32 = 41;
const POLICY_TIF: u32 = 42;
const POLICY_ORDER_VOLUME: u32 = 43;
const POLICY_ORDER_VALUE: u32 = 44;
const POLICY_COLLAR: u32 = 45;
const POLICY_CAPITAL: u32 = 46;
const POLICY_SELL_QTY: u32 = 47;
const POLICY_ORDER_RATE: u32 = 48;
const POLICY_MESSAGE_RATE: u32 = 49;
const TIGHTEN_LOOSENS: u32 = 50;
const GRANT_WIDER: u32 = 51;

const BUY: u32 = 1;
const SELL: u32 = 2;
const GTC: u32 = 1;
const IOC: u32 = 2;

const P_REF: u64 = 4_400_000;

#[inline(always)]
fn syscall4(n: u64, a1: u64, a2: u64, a3: u64, a4: u64) -> i64 {
    let ret: u64;
    unsafe {
        asm!("int 0x80", inout("rax") n => ret, in("rdi") a1, in("rsi") a2, in("rdx") a3, in("r10") a4,
             out("rcx") _, out("r11") _, options(nostack, preserves_flags));
    }
    ret as i64
}

fn exit(code: u64) -> ! {
    syscall4(SYS_EXIT, code, 0, 0, 0);
    loop {
        core::hint::spin_loop();
    }
}

fn sleep_ms(ms: u64) {
    syscall4(SYS_SLEEP, ms, 0, 0, 0);
}

/// A line buffer written to fd 2 on drop of the line.
struct Line {
    buf: [u8; 1400],
    len: usize,
}

impl Line {
    fn new() -> Line {
        Line { buf: [0; 1400], len: 0 }
    }
    fn send(&mut self) {
        if self.len < self.buf.len() {
            self.buf[self.len] = b'\n';
            self.len += 1;
        }
        syscall4(SYS_WRITE, 2, self.buf.as_ptr() as u64, self.len as u64, 0);
        self.len = 0;
    }
}

impl Write for Line {
    fn write_str(&mut self, s: &str) -> core::fmt::Result {
        for &b in s.as_bytes() {
            if self.len + 1 < self.buf.len() {
                self.buf[self.len] = b;
                self.len += 1;
            }
        }
        Ok(())
    }
}

fn say(s: &str) {
    let mut l = Line::new();
    let _ = l.write_str(s);
    l.send();
}

// ---------------------------------------------------------------- fixture

static FIXTURE: &str = include_str!("../../../src/beacon/fixture.txt");

#[derive(Clone, Copy)]
struct Beacon {
    round: u64,
    sig: [u8; 48],
}

const NB: usize = 20;
static mut BEACONS: [Beacon; NB] = [Beacon { round: 0, sig: [0; 48] }; NB];

fn hexval(c: u8) -> Option<u8> {
    match c {
        b'0'..=b'9' => Some(c - b'0'),
        b'a'..=b'f' => Some(c - b'a' + 10),
        _ => None,
    }
}

fn load_fixture() -> usize {
    let mut n = 0;
    for line in FIXTURE.split('\n') {
        let mut f = line.trim_end_matches('\r').split(' ');
        if f.next() != Some("case") {
            continue;
        }
        let _id = f.next();
        let round = f.next().and_then(|r| r.parse::<u64>().ok());
        let sig = f.next();
        let _expect = f.next();
        let kind = f.next();
        if kind != Some("published") || n >= NB {
            continue;
        }
        let (Some(round), Some(sig)) = (round, sig) else { continue };
        let b = sig.as_bytes();
        if b.len() != 96 {
            continue;
        }
        let mut out = [0u8; 48];
        let mut ok = true;
        for i in 0..48 {
            match (hexval(b[2 * i]), hexval(b[2 * i + 1])) {
                (Some(h), Some(l)) => out[i] = (h << 4) | l,
                _ => ok = false,
            }
        }
        if ok {
            unsafe { BEACONS[n] = Beacon { round, sig: out } };
            n += 1;
        }
    }
    n
}

fn beacon(i: usize) -> Beacon {
    unsafe { BEACONS[i] }
}

// ---------------------------------------------------------------- OrderIn

/// `OrderIn` fields (design 2.2).
#[derive(Clone, Copy)]
struct Req {
    kind: u32,
    symbol: u32,
    side: u32,
    order_type: u32,
    tif: u32,
    qty_scale: u8,
    price_scale: u8,
    quantity: u64,
    price: u64,
    round: u64,
    sig: [u8; 48],
    cancel_seq: u64,
    recv_window: u32,
    stp: u32,
    quote_qty: u64,
    iceberg: u64,
    cid0: u8,
    reserved_last: u8,
    version: u32,
}

fn new_order(side: u32, tif: u32, qty: u64, price: u64, b: Beacon) -> Req {
    Req {
        kind: 1,
        symbol: 1,
        side,
        order_type: 1,
        tif,
        qty_scale: 5,
        price_scale: 2,
        quantity: qty,
        price,
        round: b.round,
        sig: b.sig,
        cancel_seq: 0,
        recv_window: 0,
        stp: 0,
        quote_qty: 0,
        iceberg: 0,
        cid0: 0,
        reserved_last: 0,
        version: 1,
    }
}

fn cancel(seq: u64, b: Beacon) -> Req {
    let mut r = new_order(0, 0, 0, 0, b);
    r.kind = 2;
    r.order_type = 0;
    r.qty_scale = 0;
    r.price_scale = 0;
    r.cancel_seq = seq;
    r
}

fn put(b: &mut [u8], off: usize, v: &[u8]) {
    b[off..off + v.len()].copy_from_slice(v);
}

fn encode(r: &Req) -> [u8; 177] {
    let mut b = [0u8; 177];
    put(&mut b, 0, &r.version.to_le_bytes());
    put(&mut b, 8, &r.kind.to_le_bytes());
    put(&mut b, 12, &r.symbol.to_le_bytes());
    put(&mut b, 16, &r.side.to_le_bytes());
    put(&mut b, 20, &r.order_type.to_le_bytes());
    put(&mut b, 24, &r.tif.to_le_bytes());
    b[28] = r.qty_scale;
    b[29] = r.price_scale;
    put(&mut b, 32, &r.quantity.to_le_bytes());
    put(&mut b, 40, &r.price.to_le_bytes());
    put(&mut b, 48, &r.round.to_le_bytes());
    put(&mut b, 56, &r.sig);
    put(&mut b, 104, &r.cancel_seq.to_le_bytes());
    put(&mut b, 112, &r.recv_window.to_le_bytes());
    put(&mut b, 116, &r.stp.to_le_bytes());
    put(&mut b, 120, &r.quote_qty.to_le_bytes());
    put(&mut b, 128, &r.iceberg.to_le_bytes());
    b[136] = r.cid0;
    b[175] = r.reserved_last;
    b
}

fn u32_at(b: &[u8], o: usize) -> u32 {
    u32::from_le_bytes([b[o], b[o + 1], b[o + 2], b[o + 3]])
}

fn u64_at(b: &[u8], o: usize) -> u64 {
    let mut a = [0u8; 8];
    a.copy_from_slice(&b[o..o + 8]);
    u64::from_le_bytes(a)
}

static mut OUT: [u8; 2048] = [0; 2048];

/// Call 71 with `len` bytes of the request (176 normally) and print the
/// result. Returns (reason, client seq).
fn sign_len(label: &str, exp: u32, r: &Req, len: u64) -> (u32, u64) {
    let bytes = encode(r);
    let out = unsafe { &mut *core::ptr::addr_of_mut!(OUT) };
    out.fill(0xEE);
    let rax = syscall4(SYS_ORDER_SIGN, bytes.as_ptr() as u64, len, out.as_mut_ptr() as u64, 2048);
    report_out(label, exp, rax, r, out)
}

fn sign(label: &str, exp: u32, r: &Req) -> (u32, u64) {
    sign_len(label, exp, r, 176)
}

fn report_out(label: &str, exp: u32, rax: i64, r: &Req, out: &[u8; 2048]) -> (u32, u64) {
    let reason = u32_at(out, 4);
    let seq = u64_at(out, 8);
    let round = u64_at(out, 32);
    let ts = u64_at(out, 40);
    let cseq = u64_at(out, 88);
    let qlen = (u32_at(out, 96) as usize).min(1536);
    let mut l = Line::new();
    let _ = write!(
        l,
        "KT {} call=71 exp={} rax={} reason={} seq={} round={} ts={} cseq={} kind={} side={} qty={} price={} tif={} qlen={} method={} path={}",
        label, exp, rax, reason, seq, round, ts, cseq, r.kind, r.side, r.quantity, r.price, r.tif, qlen,
        u32_at(out, 80), u32_at(out, 84)
    );
    l.send();
    if qlen > 0 {
        let mut q = Line::new();
        let _ = write!(q, "KTQ {} ", label);
        if let Ok(s) = core::str::from_utf8(&out[104..104 + qlen]) {
            let _ = q.write_str(s);
        }
        q.send();
    }
    (reason, cseq)
}

// ---------------------------------------------------------------- 72, 73, 74

struct Info {
    service: u32,
    session: u64,
    state: u32,
    depth: u32,
    q: u64,
    hwm: u64,
}

fn info(label: &str) -> Info {
    let mut b = [0u8; 512];
    let rax = syscall4(SYS_ORDER_INFO, b.as_mut_ptr() as u64, 512, 0, 0);
    let i = Info {
        service: u32_at(&b, 4),
        session: u64_at(&b, 96),
        state: u32_at(&b, 104),
        depth: u32_at(&b, 108),
        q: u64_at(&b, 112),
        hwm: u64_at(&b, 88),
    };
    if !label.is_empty() {
        let mut l = Line::new();
        let _ = write!(
            l,
            "KTI {} rax={} version={} service={} time_source={} pub=",
            label, rax, u32_at(&b, 0), i.service, u32_at(&b, 8)
        );
        for x in &b[16..48] {
            let _ = write!(l, "{:02x}", x);
        }
        let _ = write!(
            l,
            " next_seq={} hwm={} session={} state={} depth={} q={} v={} k={} s={} collar={} opr={} mpr={} thr={} buy={} sell={} n={} r={} m={} pref={} unit={}",
            u64_at(&b, 80), i.hwm, i.session, i.state, i.depth, i.q, u64_at(&b, 120), u64_at(&b, 128),
            u64_at(&b, 136), u32_at(&b, 144), u32_at(&b, 148), u32_at(&b, 152), u32_at(&b, 156),
            u64_at(&b, 176), u64_at(&b, 192), u64_at(&b, 200), u32_at(&b, 208), u32_at(&b, 212),
            u64_at(&b, 216), u64_at(&b, 224)
        );
        l.send();
    }
    i
}

#[derive(Clone, Copy)]
struct Limits {
    q: u64,
    v: u64,
    k: u64,
    s: u64,
    collar: u32,
    opr: u32,
    mpr: u32,
    thr: u32,
}

fn limits_bytes(l: &Limits) -> [u8; 64] {
    let mut b = [0u8; 64];
    put(&mut b, 0, &l.q.to_le_bytes());
    put(&mut b, 8, &l.v.to_le_bytes());
    put(&mut b, 16, &l.k.to_le_bytes());
    put(&mut b, 24, &l.s.to_le_bytes());
    put(&mut b, 32, &l.collar.to_le_bytes());
    put(&mut b, 36, &l.opr.to_le_bytes());
    put(&mut b, 40, &l.mpr.to_le_bytes());
    put(&mut b, 44, &l.thr.to_le_bytes());
    b
}

/// Call 73. Returns (reason, child pid).
fn spawn(label: &str, exp: u32, l: &Limits, role: &str) -> (u32, u64) {
    let mut inb = [0u8; 96];
    put(&mut inb, 0, &1u32.to_le_bytes());
    put(&mut inb, 8, &1u32.to_le_bytes());
    put(&mut inb, 16, &limits_bytes(l));
    put(&mut inb, 80, role.as_bytes());
    let mut out = [0u8; 64];
    let rax = syscall4(SYS_ORDER_SPAWN, inb.as_ptr() as u64, 96, out.as_mut_ptr() as u64, 64);
    let reason = u32_at(&out, 4);
    let child = u64_at(&out, 16);
    let mut line = Line::new();
    let _ = write!(
        line,
        "KT {} call=73 exp={} rax={} reason={} seq={} child={} q={}",
        label, exp, rax, reason, u64_at(&out, 8), child, l.q
    );
    line.send();
    (reason, child)
}

/// Call 74. Returns the reason.
fn tighten(label: &str, exp: u32, mask: u32, session: u64, l: &Limits) -> u32 {
    let mut inb = [0u8; 80];
    put(&mut inb, 0, &1u32.to_le_bytes());
    put(&mut inb, 4, &mask.to_le_bytes());
    put(&mut inb, 8, &session.to_le_bytes());
    put(&mut inb, 16, &limits_bytes(l));
    let mut out = [0u8; 128];
    let rax = syscall4(SYS_ORDER_TIGHTEN, inb.as_ptr() as u64, 80, out.as_mut_ptr() as u64, 128);
    let reason = u32_at(&out, 4);
    let mut line = Line::new();
    let _ = write!(
        line,
        "KT {} call=74 exp={} rax={} reason={} seq={} lim_q={}",
        label, exp, rax, reason, u64_at(&out, 8), u64_at(&out, 16)
    );
    line.send();
    reason
}

/// Wait until `f(info)` holds, polling every 250 ms, at most `secs`.
fn wait_for(what: &str, secs: u64, f: impl Fn(&Info) -> bool) -> bool {
    let mut l = Line::new();
    let _ = write!(l, "KT-WAIT {}", what);
    l.send();
    let mut waited = 0;
    while waited < secs * 1000 {
        if f(&info("")) {
            let mut l = Line::new();
            let _ = write!(l, "KT-WAITED {}", what);
            l.send();
            return true;
        }
        sleep_ms(250);
        waited += 250;
    }
    let mut l = Line::new();
    let _ = write!(l, "KT-TIMEOUT {}", what);
    l.send();
    false
}

fn session_limits() -> Limits {
    Limits { q: 45, v: 198_000_000, k: 600_000_000, s: 180, collar: 500, opr: 1, mpr: 2, thr: 200 }
}

// ---------------------------------------------------------------- roles

/// Session `ktmain`: pref=4400000 unit=15 q=45 v=198000000 k=150000000 s=45
/// collar=500 opr=1 mpr=2 thr=4. Beacons 0 to 7.
fn role_main() {
    info("main-start");
    let b = beacon;
    // Round B0: one order per round, two messages per round.
    sign("m01-buy-signed", SIGNED, &new_order(BUY, GTC, 15, P_REF, b(0)));
    sign("m02-second-new-same-round", POLICY_ORDER_RATE, &new_order(BUY, GTC, 15, P_REF, b(0)));
    sign("m03-cancel-signed", SIGNED, &cancel(1, b(0)));
    sign("m04-third-message", POLICY_MESSAGE_RATE, &cancel(1, b(0)));
    // Round B1: each per-order limit refuses, then an in-limit buy.
    sign("m05-volume", POLICY_ORDER_VOLUME, &new_order(BUY, GTC, 46, P_REF, b(1)));
    sign("m06-value", POLICY_ORDER_VALUE, &new_order(BUY, GTC, 45, P_REF + 1, b(1)));
    sign("m07-collar-buy", POLICY_COLLAR, &new_order(BUY, GTC, 1, P_REF * 10_500 / 10_000 + 1, b(1)));
    let mut eth = new_order(BUY, GTC, 15, P_REF, b(1));
    eth.symbol = 2;
    sign("m08-symbol", POLICY_SYMBOL, &eth);
    let mut market = new_order(BUY, GTC, 15, P_REF, b(1));
    market.order_type = 2;
    sign("m09-market", POLICY_ORDER_TYPE, &market);
    sign("m10-fok", POLICY_TIF, &new_order(BUY, 3, 15, P_REF, b(1)));
    sign("m11-buy-signed", SIGNED, &new_order(BUY, GTC, 15, P_REF, b(1)));
    // Round B2: capital (2 x 66,000,000 used of 150,000,000), then a sell.
    sign("m12-capital", POLICY_CAPITAL, &new_order(BUY, IOC, 15, P_REF, b(2)));
    sign("m13-sell-signed", SIGNED, &new_order(SELL, IOC, 15, P_REF, b(2)));
    sign("m14-sell-signed", SIGNED, &new_order(SELL, IOC, 15, P_REF, b(3)));
    // Round B4: throttle 4 reached; a cancel still signs.
    sign("m15-throttled", SESSION_THROTTLED, &new_order(SELL, IOC, 15, P_REF, b(4)));
    sign("m16-cancel-while-throttled", SIGNED, &cancel(1, b(4)));
    info("main-throttled");
    say("KT-READY reenable");
    if !wait_for("reenable", 300, |i| i.state == 1) {
        exit(3);
    }
    sign("m17-sell-after-reenable", SIGNED, &new_order(SELL, IOC, 15, P_REF, b(4)));
    // Round B5: the sell budget, then malformed and overflowing inputs.
    sign("m18-sell-qty", POLICY_SELL_QTY, &new_order(SELL, IOC, 1, P_REF, b(5)));
    sign("m19-qty-zero", BAD_QUANTITY, &new_order(BUY, GTC, 0, P_REF, b(5)));
    sign("m20-qty-max", BAD_QUANTITY, &new_order(BUY, GTC, u64::MAX, P_REF, b(5)));
    let mut ps = new_order(BUY, GTC, 15, P_REF, b(5));
    ps.price_scale = 3;
    sign("m21-price-scale", BAD_PRICE, &ps);
    sign_len("m22-len-175", BAD_ARGUMENT, &new_order(BUY, GTC, 15, P_REF, b(5)), 175);
    sign_len("m23-len-177", BAD_ARGUMENT, &new_order(BUY, GTC, 15, P_REF, b(5)), 177);
    let mut rsv = new_order(BUY, GTC, 15, P_REF, b(5));
    rsv.reserved_last = 1;
    sign("m24-reserved", BAD_ARGUMENT, &rsv);
    let mut cid = new_order(BUY, GTC, 15, P_REF, b(5));
    cid.cid0 = b'x';
    sign("m25-own-client-id", FIELD_NOT_ALLOWED, &cid);
    // Ninth and tenth refusal of this pid in this round: no record (5.6a).
    let mut rw = new_order(BUY, GTC, 15, P_REF, b(5));
    rw.recv_window = 60_000;
    sign("m26-recv-window-capped", FIELD_NOT_ALLOWED, &rw);
    let mut pmax = new_order(BUY, GTC, 15, u64::MAX, b(5));
    pmax.price = u64::MAX;
    sign("m27-price-max-capped", BAD_PRICE, &pmax);
    // Round B6: the first record of the next round carries suppressed=2.
    sign("m28-sell-qty-tagged", POLICY_SELL_QTY, &new_order(SELL, IOC, 1, P_REF, b(6)));
    let mut stp = new_order(BUY, GTC, 15, P_REF, b(6));
    stp.stp = 1;
    sign("m29-stp", FIELD_NOT_ALLOWED, &stp);
    let mut qq = new_order(BUY, GTC, 15, P_REF, b(6));
    qq.quote_qty = 1;
    sign("m30-quote-qty", FIELD_NOT_ALLOWED, &qq);
    let mut ice = new_order(BUY, GTC, 15, P_REF, b(6));
    ice.iceberg = 1;
    sign("m31-iceberg", FIELD_NOT_ALLOWED, &ice);
    let mut k3 = new_order(BUY, GTC, 15, P_REF, b(6));
    k3.kind = 3;
    sign("m32-kind-3", BAD_ARGUMENT, &k3);
    sign("m33-cancel-unknown-id", BAD_CANCEL_ID, &cancel(999_999, b(6)));
    let mut nc = new_order(BUY, GTC, 15, P_REF, b(6));
    nc.cancel_seq = 1;
    sign("m34-new-with-cancel-seq", BAD_ARGUMENT, &nc);
    sign("m35-max-qty-max-price", POLICY_ORDER_VOLUME, &new_order(BUY, GTC, 900_000_000, 100_000_000, b(6)));
    // Round B7: a valid beacon first (so the round's refusals are counted in
    // B7), then stale, flipped bit, round 0, another round's signature and a
    // missing (all zero) signature.
    sign("m36-valid-beacon-sell-qty", POLICY_SELL_QTY, &new_order(SELL, IOC, 1, P_REF, b(7)));
    sign("m37-stale", BEACON_STALE, &new_order(SELL, IOC, 1, P_REF, b(5)));
    let mut flip = new_order(SELL, IOC, 1, P_REF, b(7));
    flip.sig[10] ^= 0x01;
    sign("m38-flipped-bit", BEACON_INVALID, &flip);
    let mut r0 = new_order(SELL, IOC, 1, P_REF, b(7));
    r0.round = 0;
    sign("m39-round-0", BEACON_INVALID, &r0);
    let mut other = new_order(SELL, IOC, 1, P_REF, b(7));
    other.sig = b(8).sig;
    sign("m40-other-round-sig", BEACON_INVALID, &other);
    let mut zero = new_order(SELL, IOC, 1, P_REF, b(7));
    zero.sig = [0; 48];
    sign("m41-missing-beacon", BEACON_INVALID, &zero);
    // Bad pointers: an output in kernel memory (nothing written, rax -3)
    // and an input in kernel memory (BAD_ARGUMENT written).
    let req = encode(&new_order(BUY, GTC, 15, P_REF, b(7)));
    let rax = syscall4(SYS_ORDER_SIGN, req.as_ptr() as u64, 176, 0xffff_8000_0000_0000, 2048);
    let mut l = Line::new();
    let _ = write!(l, "KT m42-kernel-out-pointer call=71 exp={} rax={} reason=none seq=none", BAD_ARGUMENT, rax);
    l.send();
    let out = unsafe { &mut *core::ptr::addr_of_mut!(OUT) };
    out.fill(0xEE);
    let rax = syscall4(SYS_ORDER_SIGN, 0x4444_4444_0000, 176, out.as_mut_ptr() as u64, 2048);
    report_out("m43-kernel-in-pointer", BAD_ARGUMENT, rax, &new_order(BUY, GTC, 15, P_REF, b(7)), out);
    // An agent cannot tighten (no cap:order:tighten).
    tighten("m44-agent-tighten", CAPABILITY_MISSING, 1, 1, &session_limits());
    info("main-end");
    say("KT-DONE main");
}

/// `order run order-agent-nocap kt-nocap`: no token, so every call is
/// CAPABILITY_MISSING (rax -2) and recorded.
fn role_nocap() {
    let i = info("nocap-start");
    let hb = beacon_at_or_above(i.hwm);
    sign("n01-nocap-sign", CAPABILITY_MISSING, &new_order(BUY, GTC, 15, P_REF, hb));
    spawn("n02-nocap-spawn", CAPABILITY_MISSING, &session_limits(), "child");
    tighten("n03-nocap-tighten", CAPABILITY_MISSING, 1, i.session, &session_limits());
    say("KT-DONE nocap");
}

/// The first fixture beacon at or above the mark.
fn beacon_at_or_above(hwm: u64) -> Beacon {
    for i in 0..NB {
        if beacon(i).round >= hwm {
            return beacon(i);
        }
    }
    beacon(NB - 1)
}

/// `order run order-caution`: tighten q to 40, then the refusals; then wait
/// for `order close` and show SERVICE_CLOSED.
fn role_caution() {
    let i = info("caution-start");
    let mut l = session_limits();
    l.q = 40;
    tighten("k01-tighten-q40", APPLIED, 1, i.session, &l);
    l.q = 41;
    tighten("k02-loosen-q41", TIGHTEN_LOOSENS, 1, i.session, &l);
    l.q = 30;
    tighten("k03-other-session", SESSION_NONE, 1, i.session + 7, &l);
    tighten("k04-mask-bit-8", BAD_ARGUMENT, 1 << 8, i.session, &l);
    let hb = beacon_at_or_above(i.hwm);
    sign("k05-caution-sign", CAPABILITY_MISSING, &new_order(BUY, GTC, 15, P_REF, hb));
    info("caution-after");
    say("KT-READY caution");
    if !wait_for("close", 900, |i| i.service == 2) {
        exit(3);
    }
    l.q = 1;
    tighten("k06-after-close", SERVICE_CLOSED, 1, i.session, &l);
    say("KT-DONE caution");
}

/// Wait for the grant to be revoked (depth 0), then show the calls refused.
fn after_kill(prefix: &str, b: Beacon) {
    if !wait_for("kill", 900, |i| i.depth == 0) {
        exit(3);
    }
    info(prefix);
    let mut buf = [0u8; 40];
    let label = concat(&mut buf, prefix, "-sign-after-kill");
    sign(label, CAPABILITY_MISSING, &new_order(BUY, GTC, 1, P_REF, b));
    let mut buf2 = [0u8; 40];
    let label2 = concat(&mut buf2, prefix, "-spawn-after-kill");
    let mut l = session_limits();
    l.q = 1;
    spawn(label2, CAPABILITY_MISSING, &l, "child");
}

fn concat<'a>(buf: &'a mut [u8; 40], a: &str, b: &str) -> &'a str {
    let mut n = 0;
    for &c in a.as_bytes().iter().chain(b.as_bytes()) {
        if n < buf.len() {
            buf[n] = c;
            n += 1;
        }
    }
    core::str::from_utf8(&buf[..n]).unwrap_or("label")
}

/// Session `kttree` (q tightened to 40 by the caution process): root of a
/// three-level tree. Beacons 8 to 10.
fn role_tree_root() {
    info("root-start");
    let mut wide = session_limits();
    wide.q = 41;
    spawn("t01-child-wider-than-tightened", GRANT_WIDER, &wide, "child");
    let mut child = session_limits();
    child.q = 22;
    child.v = 96_800_000;
    let (_, pid) = spawn("t02-child-granted", GRANTED, &child, "child");
    let _ = pid;
    sign("t03-root-buy-signed", SIGNED, &new_order(BUY, GTC, 15, P_REF, beacon(8)));
    say("KT-READY root");
    after_kill("t04", beacon(12));
    say("KT-DONE root");
}

fn role_child() {
    // The parent signs in beacon 8 after spawning; wait for it.
    wait_for("root-signed", 120, |i| i.hwm >= beacon(8).round);
    info("child-start");
    sign("c01-child-volume", POLICY_ORDER_VOLUME, &new_order(BUY, GTC, 23, P_REF, beacon(9)));
    sign("c02-child-buy-signed", SIGNED, &new_order(BUY, GTC, 15, P_REF, beacon(9)));
    let mut wide = session_limits();
    wide.q = 23;
    wide.v = 96_800_000;
    spawn("c03-grandchild-wider", GRANT_WIDER, &wide, "grandchild");
    let mut gl = wide;
    gl.q = 10;
    gl.v = 44_000_000;
    spawn("c04-grandchild-granted", GRANTED, &gl, "grandchild");
    // X3: the child exits before the kill; the grandchild must still be
    // revoked through its ancestor list and the grant table's links.
    say("KT-READY child");
    say("KT-DONE child exits-before-kill");
}

fn role_grandchild() {
    wait_for("child-signed", 120, |i| i.hwm >= beacon(9).round);
    info("grandchild-start");
    sign("g01-gc-volume", POLICY_ORDER_VOLUME, &new_order(BUY, GTC, 11, P_REF, beacon(10)));
    sign("g02-gc-buy-signed", SIGNED, &new_order(BUY, GTC, 10, P_REF, beacon(10)));
    // Client seq 6 is the root's order (kt-main signed 1 to 5): not owned.
    sign("g03-cancel-not-owned", CANCEL_NOT_OWNED, &cancel(6, beacon(10)));
    say("KT-READY grandchild");
    after_kill("g04", beacon(12));
    say("KT-DONE grandchild");
}

/// An agent killed with a bad beacon: the kill still revokes.
fn role_idle() {
    info("idle-start");
    say("KT-READY idle");
    after_kill("i01", beacon(16));
    say("KT-DONE idle");
}

/// Floods call 71 with invalid beacons while the operator kills it: the
/// kill must still go through promptly. Each request pairs the newest
/// fixture round with another round's signature (it decodes, so every one
/// costs a full pairing unless refused first). The kernel allows 4 failed
/// pairings per pid per round, then RESOURCE_LOW (design 7.3, revision 4).
/// Stops when the token is gone, or after 120,000 calls. It pauses 1 s
/// after every 300 calls so the kernel's syscall quota (5,000 per 11 s)
/// does not end it before the operator's kill.
const RESOURCE_LOW: u32 = 72;
fn role_flood() {
    info("flood-start");
    say("KT-READY flood");
    let mut n: u64 = 0;
    let mut invalid: u64 = 0;
    let mut low: u64 = 0;
    let mut last = 0u32;
    let out = unsafe { &mut *core::ptr::addr_of_mut!(OUT) };
    while n < 120_000 {
        if n > 0 && n % 300 == 0 {
            sleep_ms(1000);
        }
        let mut r = new_order(BUY, GTC, 1, P_REF, beacon(NB - 1));
        r.sig = beacon((n as usize) % (NB - 1)).sig;
        let req = encode(&r);
        let _ = syscall4(SYS_ORDER_SIGN, req.as_ptr() as u64, 176, out.as_mut_ptr() as u64, 2048);
        last = u32_at(out, 4);
        n += 1;
        match last {
            BEACON_INVALID => invalid += 1,
            RESOURCE_LOW => low += 1,
            _ => break,
        }
    }
    let mut l = Line::new();
    let _ = write!(l, "KT-FLOOD calls={} invalid={} resource_low={} last_reason={}", n, invalid, low, last);
    l.send();
    say("KT-DONE flood");
}

fn role_of(ctx: &str) -> &str {
    for part in ctx.split(';') {
        if let Some(r) = part.strip_prefix("role=") {
            return r;
        }
    }
    ""
}

#[no_mangle]
pub extern "C" fn _start() -> ! {
    let n = load_fixture();
    let mut buf = [0u8; 256];
    let len = syscall4(SYS_LAUNCH_CONTEXT, buf.as_mut_ptr() as u64, buf.len() as u64, 0, 0);
    let ctx = if len > 0 { core::str::from_utf8(&buf[..len as usize]).unwrap_or("") } else { "" };
    let pid = syscall4(SYS_GETPID, 0, 0, 0, 0);
    let mut l = Line::new();
    let _ = write!(l, "KT-START pid={} ctx={} beacons={}", pid, ctx, n);
    l.send();
    if n != NB {
        exit(2);
    }
    match role_of(ctx) {
        "kt-main" => role_main(),
        "kt-nocap" => role_nocap(),
        "caution" => role_caution(),
        "kt-tree" => role_tree_root(),
        "child" => role_child(),
        "grandchild" => role_grandchild(),
        "kt-idle" => role_idle(),
        "kt-flood" => role_flood(),
        _ => say("KT-UNKNOWN-ROLE"),
    }
    exit(0);
}

#[panic_handler]
fn panic(_info: &PanicInfo) -> ! {
    say("KT-PANIC");
    exit(101);
}
