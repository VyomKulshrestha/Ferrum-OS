//! drand quicknet beacon verification in the kernel (order gate, beacon spike).
//!
//! A quicknet round's signature cannot exist before the round starts, so a
//! verified round gives a lower bound on real time that the host cannot push
//! forward (docs/research/order_gate_test_plan.md 6.4).
//!
//! Recipe (drand crypto/schemes.go, scheme `bls-unchained-g1-rfc9380`):
//! - group public key on G2 (96-byte compressed), signature on G1 (48 bytes);
//! - message for round N: SHA-256 of N as 8-byte big-endian (unchained);
//! - H(m) = hash_to_curve on G1, RFC 9380 suite BLS12381G1_XMD:SHA-256_SSWU_RO_
//!   with DST `BLS_SIG_BLS12381G1_XMD:SHA-256_SSWU_RO_NUL_`;
//! - accept iff e(sig, -g2) * e(H(m), pk) == 1 in GT.
//!
//! Shell: `beacon verify <round> <hex sig>`, `beacon selftest`,
//! `beacon bench <n> [noirq]`, `beacon start <round>`.

use alloc::vec::Vec;
use bls12_381::hash_to_curve::{ExpandMsgXmd, HashToCurve};
use bls12_381::{multi_miller_loop, G1Affine, G1Projective, G2Affine, G2Prepared};
use group::Group;
use sha2::{Digest, Sha256};

use crate::println;

/// quicknet chain hash (chain info `hash`).
pub const CHAIN_HASH: &str = "52db9ba70e0cc0f6eaf7803dd07447a1f5477735fd3f661792ba94600c84e971";
/// quicknet genesis time, Unix seconds.
pub const GENESIS: u64 = 1_692_803_367;
/// quicknet period, seconds.
pub const PERIOD: u64 = 3;
/// quicknet group public key, compressed G2.
const PUBLIC_KEY_HEX: &str = "83cf0f2896adee7eb8b5f01fcad3912212c437e0073e911fb90022d3e760183c8c4b450b6a0a6c3ac6a5776a2d1064510d1fec758c921cc22b0e17e63aaf4bcb5ed66304de9cf809bd274ca73bab4af5a6e9c76a4bc09e76eae8991ef5ece45a";
/// RFC 9380 default DST for G1, as drand's scheme sets it.
const DST: &[u8] = b"BLS_SIG_BLS12381G1_XMD:SHA-256_SSWU_RO_NUL_";

/// Real rounds fetched from api.drand.sh on 2026-12-18.
const VECTORS: [(u64, &str); 3] = [
    (1000, "b44679b9a59af2ec876b1a6b1ad52ea9b1615fc3982b19576350f93447cb1125e342b73a8dd2bacbe47e4b6b63ed5e39"),
    (2_000_000, "a7c94d62fa50475c65f259bc4d50afc0cebc5cb29848568f90dff842789c05d7f6b2414971a0b67bf532624ad6bab054"),
    (12_345_678, "b0a199d51b7c29117d2155c4fc2322dbacd9d1e1f11da5b5c0e4e19947e4aaf634970e85eceef450681d27baa3a03f20"),
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Error {
    BadHex,
    BadLength,
    NotOnCurve,
    BadKey,
    PairingFail,
}

/// Unix second at which `round` starts.
pub fn round_start(round: u64) -> u64 {
    GENESIS + round.saturating_sub(1) * PERIOD
}

fn hex_decode(s: &str) -> Result<Vec<u8>, Error> {
    let b = s.as_bytes();
    if b.len() % 2 != 0 {
        return Err(Error::BadHex);
    }
    let nib = |c: u8| match c {
        b'0'..=b'9' => Ok(c - b'0'),
        b'a'..=b'f' => Ok(c - b'a' + 10),
        b'A'..=b'F' => Ok(c - b'A' + 10),
        _ => Err(Error::BadHex),
    };
    let mut out = Vec::with_capacity(b.len() / 2);
    for pair in b.chunks(2) {
        out.push((nib(pair[0])? << 4) | nib(pair[1])?);
    }
    Ok(out)
}

fn public_key() -> Result<G2Affine, Error> {
    let raw = hex_decode(PUBLIC_KEY_HEX)?;
    let mut a = [0u8; 96];
    a.copy_from_slice(&raw);
    Option::from(G2Affine::from_compressed(&a)).ok_or(Error::BadKey)
}

/// Verify a quicknet round. `heap_peak` receives the heap bytes in use at the
/// point where both prepared G2 values are alive.
pub fn verify(round: u64, sig: &[u8], heap_peak: &mut usize) -> Result<(), Error> {
    if sig.len() != 48 {
        return Err(Error::BadLength);
    }
    let mut a = [0u8; 48];
    a.copy_from_slice(sig);
    let sig: G1Affine = Option::from(G1Affine::from_compressed(&a)).ok_or(Error::NotOnCurve)?;
    let pk = public_key()?;
    let msg = Sha256::digest(round.to_be_bytes());
    let hm: G1Affine =
        <G1Projective as HashToCurve<ExpandMsgXmd<Sha256>>>::hash_to_curve([msg.as_slice()], DST).into();
    let neg_g2 = G2Prepared::from(-G2Affine::generator());
    let pkp = G2Prepared::from(pk);
    *heap_peak = crate::memory::heap::heap_used();
    let ok: bool = multi_miller_loop(&[(&sig, &neg_g2), (&hm, &pkp)])
        .final_exponentiation()
        .is_identity()
        .into();
    if ok { Ok(()) } else { Err(Error::PairingFail) }
}

fn verify_hex(round: u64, sig_hex: &str, heap_peak: &mut usize) -> Result<(), Error> {
    let sig = hex_decode(sig_hex)?;
    verify(round, &sig, heap_peak)
}

// ---------------------------------------------------------------------------
// Measurement helpers
// ---------------------------------------------------------------------------

const PAINT: u64 = 0xA5A5_A5A5_A5A5_A5A5;
/// Left unpainted below the caller's rsp, for the painter's own frame.
const MARGIN: u64 = 4096;

#[inline(always)]
fn rsp() -> u64 {
    let r: u64;
    unsafe { core::arch::asm!("mov {}, rsp", out(reg) r) };
    r
}

/// Paint the shell stack from its bottom to `top - MARGIN`. Returns the
/// painted range, or None if we are not on the shell stack.
fn paint_stack(top: u64) -> Option<(u64, u64)> {
    let (lo, hi) = crate::shell::static_stack_bounds();
    if top <= lo || top > hi {
        return None;
    }
    let end = top - MARGIN;
    x86_64::instructions::interrupts::without_interrupts(|| {
        let mut p = lo;
        while p < end {
            unsafe { (p as *mut u64).write_volatile(PAINT) };
            p += 8;
        }
    });
    Some((lo, end))
}

fn lowest_touched(lo: u64, end: u64) -> u64 {
    let mut p = lo;
    while p < end {
        if unsafe { (p as *const u64).read_volatile() } != PAINT {
            return p;
        }
        p += 8;
    }
    end
}

fn ticks() -> u64 {
    crate::scheduler::total_ticks()
}

fn run_one(round: u64, sig_hex: &str) {
    let top = rsp();
    let painted = paint_stack(top);
    let heap0 = crate::memory::heap::heap_used();
    let mut peak = heap0;
    let if_on = x86_64::instructions::interrupts::are_enabled();
    let t0 = ticks();
    let c0 = crate::ledger::rdtsc();
    let r = verify_hex(round, sig_hex, &mut peak);
    let c1 = crate::ledger::rdtsc();
    let t1 = ticks();
    let heap1 = crate::memory::heap::heap_used();
    let stack = match painted {
        Some((lo, end)) => {
            let low = lowest_touched(lo, end);
            if low >= end {
                alloc::format!("<{}", MARGIN)
            } else {
                alloc::format!("{}", top - low)
            }
        }
        None => alloc::format!("unknown"),
    };
    let res = match r {
        Ok(()) => alloc::format!("OK"),
        Err(e) => alloc::format!("FAIL({:?})", e),
    };
    println!(
        "BEACON VERIFY round={} result={} start_unix={} ticks={} tsc={} stack_bytes={} heap_peak_delta={} heap_after_delta={} if={}",
        round,
        res,
        round_start(round),
        t1 - t0,
        c1 - c0,
        stack,
        peak as i64 - heap0 as i64,
        heap1 as i64 - heap0 as i64,
        if if_on { "on" } else { "off" }
    );
}

fn selftest() {
    for (r, s) in VECTORS.iter() {
        run_one(*r, s);
    }
    // Negative cases: round 1000's signature under round 1001; one flipped
    // signature bit that still decodes to a curve point is not guaranteed, so
    // flip the low bit of the last byte; round 12345678's signature presented
    // for round 2000000.
    run_one(1001, VECTORS[0].1);
    let mut bad = hex_decode(VECTORS[1].1).unwrap_or_default();
    if let Some(last) = bad.last_mut() {
        *last ^= 1;
    }
    let mut peak = 0;
    let r = verify(VECTORS[1].0, &bad, &mut peak);
    println!("BEACON VERIFY round={} result={} (flipped bit)", VECTORS[1].0, match r {
        Ok(()) => alloc::format!("OK"),
        Err(e) => alloc::format!("FAIL({:?})", e),
    });
    run_one(VECTORS[1].0, VECTORS[2].1);
    println!("BEACON SELFTEST DONE");
}

fn bench(n: u64, noirq: bool) {
    let (r, s) = VECTORS[2];
    let sig = match hex_decode(s) {
        Ok(v) => v,
        Err(_) => return,
    };
    println!("BEACON BENCH START n={} irq={}", n, if noirq { "off" } else { "on" });
    let t0 = ticks();
    let c0 = crate::ledger::rdtsc();
    let mut ok = 0u64;
    let mut worst_tsc = 0u64;
    for _ in 0..n {
        let mut peak = 0;
        let a = crate::ledger::rdtsc();
        let res = if noirq {
            x86_64::instructions::interrupts::without_interrupts(|| verify(r, &sig, &mut peak))
        } else {
            verify(r, &sig, &mut peak)
        };
        let b = crate::ledger::rdtsc();
        worst_tsc = worst_tsc.max(b - a);
        if res.is_ok() {
            ok += 1;
        }
    }
    let c1 = crate::ledger::rdtsc();
    let t1 = ticks();
    println!(
        "BEACON BENCH END n={} ok={} ticks={} tsc={} tsc_per={} tsc_worst={}",
        n,
        ok,
        t1 - t0,
        c1 - c0,
        (c1 - c0) / n.max(1),
        worst_tsc
    );
}

/// `beacon` shell command.
pub fn command(args: &[&str]) {
    match args {
        ["verify", round, sig] => match round.parse::<u64>() {
            Ok(r) => run_one(r, sig),
            Err(_) => println!("beacon: bad round"),
        },
        ["selftest"] => selftest(),
        ["bench", n] => bench(n.parse().unwrap_or(10), false),
        ["bench", n, "noirq"] => bench(n.parse().unwrap_or(10), true),
        ["start", round] => match round.parse::<u64>() {
            Ok(r) => println!("BEACON START round={} unix={}", r, round_start(r)),
            Err(_) => println!("beacon: bad round"),
        },
        _ => println!(
            "usage: beacon verify <round> <hex sig> | selftest | bench <n> [noirq] | start <round>  (chain {})",
            &CHAIN_HASH[..16]
        ),
    }
}
