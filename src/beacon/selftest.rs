//! Beacon self-tests and the `beacon` shell command (engineer C; run by
//! scripts/verify_beacon.mjs). Every result line starts with `BEACON ` and
//! ends in `PASS` or `FAIL` where it is a check.

use alloc::string::String;
use alloc::vec::Vec;
use core::sync::atomic::Ordering;

use time_source::{KernelNow, TimeError, TimeInput};

use super::{cache, stack, BeaconError};
use crate::println;

/// The committed fixture (design 13.3a): 20 published rounds and 80
/// negatives. Format documented at its top.
pub const FIXTURE: &str = include_str!("fixture.txt");
/// Cases and published (valid) cases in the fixture.
pub const FIXTURE_CASES: usize = 138;
pub const FIXTURE_VALID: usize = 20;

pub struct Case<'a> {
    pub id: &'a str,
    pub round: u64,
    pub sig_hex: &'a str,
    pub expect_valid: bool,
    pub kind: &'a str,
}

/// Parse the `case` lines of the fixture. Malformed lines are returned as
/// `Err(line number)`.
pub fn cases() -> impl Iterator<Item = Result<Case<'static>, usize>> {
    FIXTURE.lines().enumerate().filter_map(|(n, raw)| {
        let line = raw.trim_end_matches('\r');
        if !line.starts_with("case ") {
            return None;
        }
        let f: Vec<&str> = line.split(' ').collect();
        if f.len() != 7 {
            return Some(Err(n + 1));
        }
        let round = match f[2].parse::<u64>() {
            Ok(r) => r,
            Err(_) => return Some(Err(n + 1)),
        };
        let expect_valid = match f[4] {
            "valid" => true,
            "invalid" => false,
            _ => return Some(Err(n + 1)),
        };
        let sig_hex = if f[3] == "-" { "" } else { f[3] };
        Some(Ok(Case { id: f[1], round, sig_hex, expect_valid, kind: f[5] }))
    })
}

fn header(name: &str) -> Option<&'static str> {
    FIXTURE.lines().find_map(|l| {
        let l = l.trim_end_matches('\r');
        l.strip_prefix(name).and_then(|rest| rest.strip_prefix(' '))
    })
}

fn sig48(hex: &str) -> Option<[u8; 48]> {
    let v = super::hex_decode(hex).ok()?;
    v.as_slice().try_into().ok()
}

fn first_published() -> (u64, [u8; 48]) {
    for c in cases().flatten() {
        if c.kind == "published" {
            if let Some(s) = sig48(c.sig_hex) {
                return (c.round, s);
            }
        }
    }
    (0, [0; 48])
}

fn published() -> Vec<(u64, [u8; 48])> {
    cases()
        .flatten()
        .filter(|c| c.kind == "published")
        .filter_map(|c| sig48(c.sig_hex).map(|s| (c.round, s)))
        .collect()
}

fn verdict(ok: bool) -> &'static str {
    if ok { "PASS" } else { "FAIL" }
}

fn show(r: Result<(), BeaconError>) -> String {
    match r {
        Ok(()) => String::from("valid"),
        Err(BeaconError::Invalid(e)) => alloc::format!("invalid({:?})", e),
        Err(e) => alloc::format!("{:?}", e),
    }
}

/// The boot self-test: the first published fixture round on the stack.
pub fn boot_check() -> (u64, bool) {
    let (round, sig) = first_published();
    (round, super::verify_on_stack(round, &sig).is_ok())
}

/// Every fixture case through `verify_slice_on_stack`, cache emptied first.
fn fixture() {
    cache::clear();
    let pk_ok = header("public_key") == Some(super::PUBLIC_KEY_HEX);
    let chain_ok = header("chain") == Some(super::CHAIN_HASH);
    let gen_ok = header("genesis").and_then(|g| g.parse::<u64>().ok()) == Some(super::GENESIS)
        && header("period").and_then(|p| p.parse::<u64>().ok()) == Some(super::PERIOD);
    println!(
        "BEACON FIXTURE HEADER public_key={} chain={} genesis_period={} {}",
        pk_ok,
        chain_ok,
        gen_ok,
        verdict(pk_ok && chain_ok && gen_ok)
    );
    let (mut n, mut pass, mut valid, mut invalid, mut malformed) = (0, 0, 0, 0, 0);
    let mut max_tsc = 0u64;
    for c in cases() {
        let c = match c {
            Ok(c) => c,
            Err(line) => {
                malformed += 1;
                println!("BEACON CASE line={} malformed FAIL", line);
                continue;
            }
        };
        n += 1;
        let bytes = match super::hex_decode(c.sig_hex) {
            Ok(b) => b,
            Err(_) => {
                malformed += 1;
                println!("BEACON CASE id={} bad hex FAIL", c.id);
                continue;
            }
        };
        let t0 = crate::ledger::rdtsc();
        let r = super::verify_slice_on_stack(c.round, &bytes);
        let dt = crate::ledger::rdtsc().wrapping_sub(t0);
        max_tsc = max_tsc.max(dt);
        let got_valid = r.is_ok();
        // A negative must fail as an invalid beacon, never as a resource or
        // internal refusal.
        let ok = if c.expect_valid { got_valid } else { matches!(r, Err(BeaconError::Invalid(_))) };
        if ok {
            pass += 1;
        }
        if got_valid {
            valid += 1;
        } else {
            invalid += 1;
        }
        println!(
            "BEACON CASE id={} round={} kind={} expect={} got={} tsc={} {}",
            c.id,
            c.round,
            c.kind,
            if c.expect_valid { "valid" } else { "invalid" },
            show(r),
            dt,
            verdict(ok)
        );
    }
    let all = n == FIXTURE_CASES && valid == FIXTURE_VALID && pass == n && malformed == 0;
    println!(
        "BEACON FIXTURE cases={} pass={} fail={} malformed={} got_valid={} got_invalid={} max_tsc={} deepest={} {}",
        n,
        pass,
        n - pass,
        malformed,
        valid,
        invalid,
        max_tsc,
        stack::deepest_used(),
        verdict(all)
    );
}

/// The cache: a repeat costs no pairing; a changed signature or another
/// round misses; a fifth distinct beacon evicts the oldest.
fn cache_test() {
    let p = published();
    if p.len() < 6 {
        println!("BEACON CACHE fixture too small FAIL");
        return;
    }
    cache::clear();
    let verifs = || super::VERIFICATIONS.load(Ordering::SeqCst);
    let hits = || super::CACHE_HITS.load(Ordering::SeqCst);
    let (r0, s0) = p[0];

    let (v, h) = (verifs(), hits());
    let first = super::verify_on_stack(r0, &s0);
    let first_ok = first.is_ok() && verifs() == v + 1 && hits() == h;

    let (v, h) = (verifs(), hits());
    let t0 = crate::ledger::rdtsc();
    let again = super::verify_on_stack(r0, &s0);
    let hit_tsc = crate::ledger::rdtsc().wrapping_sub(t0);
    let repeat_ok = again.is_ok() && verifs() == v && hits() == h + 1;

    let mut changed = s0;
    changed[47] ^= 1;
    let (v, h) = (verifs(), hits());
    let ch = super::verify_on_stack(r0, &changed);
    let changed_ok = matches!(ch, Err(BeaconError::Invalid(_))) && hits() == h && verifs() == v + 1;

    let (v, h) = (verifs(), hits());
    let other = super::verify_on_stack(r0 + 1, &s0);
    let other_ok = matches!(other, Err(BeaconError::Invalid(_))) && hits() == h && verifs() == v + 1;

    // Four more distinct verified beacons push p[0] out.
    for (r, s) in p.iter().skip(1).take(4) {
        let _ = super::verify_on_stack(*r, s);
    }
    let (v, h) = (verifs(), hits());
    let ev = super::verify_on_stack(r0, &s0);
    let evicted_ok = ev.is_ok() && verifs() == v + 1 && hits() == h;
    // ...and the most recent four still hit.
    let (v, h) = (verifs(), hits());
    let mut recent_ok = true;
    for (r, s) in p.iter().skip(2).take(3) {
        recent_ok &= super::verify_on_stack(*r, s).is_ok();
    }
    recent_ok &= verifs() == v && hits() == h + 3;

    let all = first_ok && repeat_ok && changed_ok && other_ok && evicted_ok && recent_ok;
    println!(
        "BEACON CACHE first_miss={} repeat_hit={} hit_tsc={} changed_sig_miss_invalid={} other_round_miss_invalid={} evicted_after_4={} recent_hit={} {}",
        first_ok, repeat_ok, hit_tsc, changed_ok, other_ok, evicted_ok, recent_ok, verdict(all)
    );
}

// ---- heap tests ---------------------------------------------------------------

/// Chunks taken from the heap, linked through their first 8 bytes; the next
/// 8 bytes hold the chunk's size.
struct Hog {
    head: *mut u8,
    chunks: usize,
}

const PIECE: usize = 32 * 1024;
const HOG_SIZES: [usize; 6] = [PIECE, 4096, 512, 64, 32, 16];

unsafe fn layout(size: usize) -> core::alloc::Layout {
    core::alloc::Layout::from_size_align_unchecked(size, 16)
}

/// Allocate chunks of decreasing size until even 16 bytes fail. Interrupts
/// must be off: nothing else may allocate while the heap is full.
unsafe fn hog_fill() -> Hog {
    let mut hog = Hog { head: core::ptr::null_mut(), chunks: 0 };
    for size in HOG_SIZES {
        loop {
            let p = alloc::alloc::alloc(layout(size));
            if p.is_null() {
                break;
            }
            (p as *mut usize).write(hog.head as usize);
            (p as *mut usize).add(1).write(size);
            hog.head = p;
            hog.chunks += 1;
        }
    }
    hog
}

/// Free the chunks for which `pick(addr, size)` is true.
unsafe fn hog_free_where(hog: &mut Hog, mut pick: impl FnMut(u64, usize) -> bool) -> usize {
    let mut freed = 0;
    let mut prev: *mut u8 = core::ptr::null_mut();
    let mut cur = hog.head;
    while !cur.is_null() {
        let next = (cur as *const usize).read() as *mut u8;
        let size = (cur as *const usize).add(1).read();
        if pick(cur as u64, size) {
            if prev.is_null() {
                hog.head = next;
            } else {
                (prev as *mut usize).write(next as usize);
            }
            alloc::alloc::dealloc(cur, layout(size));
            hog.chunks -= 1;
            freed += size;
        } else {
            prev = cur;
        }
        cur = next;
    }
    freed
}

/// Three heap states, all with interrupts off and the heap otherwise full:
/// (a) less than 128 KiB free: RESOURCE_LOW; (b) 192 KiB free but in six
/// separate 32 KiB pieces, no 96 KiB block: RESOURCE_LOW; (c) the least the
/// check admits (those pieces plus one 96 KiB block): the pairing runs and
/// verifies. No state may panic or abort.
fn heap_test() {
    let p = published();
    let Some(&(r, s)) = p.get(1) else {
        println!("BEACON HEAP fixture too small FAIL");
        return;
    };
    cache::clear();
    let used0 = crate::memory::heap::heap_used();
    let res = x86_64::instructions::interrupts::without_interrupts(|| unsafe {
        let mut hog = hog_fill();
        let chunks = hog.chunks;
        let free_a = crate::memory::heap::heap_stats().1;
        let a = super::verify_on_stack(r, &s);

        // The 32 KiB pieces, by address.
        let mut pieces = [0u64; 512];
        let mut np = 0;
        hog_free_where(&mut hog, |addr, size| {
            if size == PIECE && np < pieces.len() {
                pieces[np] = addr;
                np += 1;
            }
            false
        });
        let pieces = &mut pieces[..np];
        pieces.sort_unstable();
        let piece = PIECE as u64;

        // (b) free six pieces at least 96 KiB apart, so no two can merge.
        let mut chosen = [0u64; 6];
        let mut n = 0;
        for &a in pieces.iter() {
            if n < chosen.len() && (n == 0 || a >= chosen[n - 1] + 3 * piece) {
                chosen[n] = a;
                n += 1;
            }
        }
        let picked = chosen;
        hog_free_where(&mut hog, |addr, size| size == PIECE && picked[..n].contains(&addr));
        let free_b = crate::memory::heap::heap_stats().1;
        let b = super::verify_on_stack(r, &s);

        // (c) three adjacent pieces (one 96 KiB block) away from the freed
        // ones: the least the check admits.
        let mut triple = None;
        for &a in pieces.iter() {
            let near = picked[..n].iter().any(|&c| c + piece >= a && c <= a + 3 * piece);
            if !near && pieces.binary_search(&(a + piece)).is_ok() && pieces.binary_search(&(a + 2 * piece)).is_ok() {
                triple = Some(a);
                break;
            }
        }
        let one = triple.is_some();
        if let Some(a) = triple {
            hog_free_where(&mut hog, |addr, size| size == PIECE && addr >= a && addr < a + 3 * piece);
        }
        let free_c = crate::memory::heap::heap_stats().1;
        let c = super::verify_on_stack(r, &s);

        hog_free_where(&mut hog, |_, _| true);
        (chunks, free_a, a, n, free_b, b, one, free_c, c)
    });
    let (chunks, free_a, a, n32, free_b, b, one96, free_c, c) = res;
    let used1 = crate::memory::heap::heap_used();
    let a_ok = free_a < super::HEAP_FREE_MIN && a == Err(BeaconError::ResourceLow);
    let b_ok = n32 == 6 && free_b >= super::HEAP_FREE_MIN && b == Err(BeaconError::ResourceLow);
    let c_ok = one96 && c.is_ok();
    let restored = used1 == used0;
    println!(
        "BEACON HEAP hog_chunks={} low: free={} got={} {} | fragmented: pieces32k={} free={} got={} {} | admitted: free={} got={} {} | heap_restored={} {}",
        chunks,
        free_a,
        show(a),
        verdict(a_ok),
        n32,
        free_b,
        show(b),
        verdict(b_ok),
        free_c,
        show(c),
        verdict(c_ok),
        restored,
        verdict(a_ok && b_ok && c_ok && restored)
    );
}

/// The kill command's case: the shell task calls `verify_on_stack` inside
/// its own interrupts-off section; interrupts must still be off on return,
/// and back on after the section.
fn irqoff_test() {
    cache::clear();
    let p = published();
    let Some(&(r, s)) = p.get(2) else {
        println!("BEACON IRQOFF fixture too small FAIL");
        return;
    };
    let before = x86_64::instructions::interrupts::are_enabled();
    let (res, off_inside, bad) = x86_64::instructions::interrupts::without_interrupts(|| {
        let res = super::verify_on_stack(r, &s);
        let off_inside = !x86_64::instructions::interrupts::are_enabled();
        let mut changed = s;
        changed[10] ^= 0x40;
        let bad = super::verify_on_stack(r, &changed);
        (res, off_inside, bad)
    });
    let after = x86_64::instructions::interrupts::are_enabled();
    let ok = res.is_ok() && off_inside && matches!(bad, Err(BeaconError::Invalid(_))) && after == before;
    println!(
        "BEACON IRQOFF caller_if_before={} valid={} still_off_inside={} changed_sig={} if_restored={} {}",
        before,
        show(res),
        off_inside,
        show(bad),
        after == before,
        verdict(ok)
    );
}

/// A stand-in time source over the real stack verifier, for tests that need
/// a fresh mark (design 7.2: never the kernel instance). It cannot be a
/// `QuicknetBeacon`: `KernelVerifier` has a private field.
struct StandIn;

impl time_source::BeaconVerifier for StandIn {
    fn verify(&mut self, round: u64, sig: &[u8; 48]) -> Result<(), TimeError> {
        super::verify_on_stack(round, sig).map_err(BeaconError::time_error)
    }
}

/// The accept rules on a stand-in with a fresh mark, then the boot's one mark
/// through `beacon::accept`: rounds below it stay refused, and only verified
/// rounds move it. The second part moves the boot's mark to at most the
/// newest fixture round (a past round), as `order beacon` would; root only.
fn accept_test() {
    use time_source::TimeSource;
    cache::clear();
    let mut p = published();
    p.sort_by_key(|x| x.0);
    if p.len() < 3 {
        println!("BEACON ACCEPT fixture too small FAIL");
        return;
    }
    let now = KernelNow::default();
    let (r0, s0) = p[0];
    let (r1, s1) = p[p.len() - 2];
    let (r2, s2) = p[p.len() - 1];
    let mut bad = s2;
    bad[20] ^= 0x01;

    // Fresh mark (stand-in).
    let mut src = time_source::BeaconSource::new(StandIn);
    let a1 = src.accept(&TimeInput { round: r1, sig: s1 }, &now);
    let first = matches!(a1, Ok(a) if a.advanced && a.round == r1) && src.high_water() == r1;
    let same = matches!(src.accept(&TimeInput { round: r1, sig: s1 }, &now), Ok(a) if !a.advanced);
    let stale = src.accept(&TimeInput { round: r0, sig: s0 }, &now) == Err(TimeError::Stale);
    let invalid = src.accept(&TimeInput { round: r2, sig: bad }, &now) == Err(TimeError::Invalid) && src.high_water() == r1;
    let next = matches!(src.accept(&TimeInput { round: r2, sig: s2 }, &now), Ok(a) if a.advanced) && src.high_water() == r2;
    let start_ok = matches!(a1, Ok(a) if Some(a.round_start_ms) == time_source::round_start_ms(r1));

    // The boot's one mark.
    let m0 = super::high_water();
    let top = super::accept(&TimeInput { round: r2, sig: s2 }, &now);
    let m1 = super::high_water();
    let boot_top = if r2 >= m0 { top.is_ok() && m1 == r2 } else { top == Err(TimeError::Stale) && m1 == m0 };
    let boot_low = super::accept(&TimeInput { round: r0, sig: s0 }, &now) == Err(TimeError::Stale)
        && super::accept(&TimeInput { round: r1, sig: s1 }, &now) == Err(TimeError::Stale);
    let boot_bad = super::accept(&TimeInput { round: m1.max(1) + 5, sig: bad }, &now) == Err(TimeError::Invalid);
    let boot_kept = super::high_water() == m1 && super::status().high_water == m1 && m1 >= m0;

    let ok = first && same && stale && invalid && next && start_ok && boot_top && boot_low && boot_bad && boot_kept;
    println!(
        "BEACON ACCEPT standin: first_advances={} equal_kept={} below_stale={} invalid_keeps_mark={} next_advances={} round_start_ms={} | boot mark {}->{}: top={} lower_stale={} invalid_refused={} kept={} {}",
        first, same, stale, invalid, next, start_ok, m0, m1, boot_top, boot_low, boot_bad, boot_kept, verdict(ok)
    );
}

/// Repeated invalid beacons stop costing pairings (design 7.3 (a), review 1
/// T1): the negative cache answers a repeat with no pairing, holds 16 pairs,
/// never hides a valid beacon, and `lookup` reports what it holds.
fn negcache_test() {
    let p = published();
    if p.len() < 20 {
        println!("BEACON NEGCACHE fixture too small FAIL");
        return;
    }
    cache::clear();
    let pairs = super::pairings;
    let neg = || super::NEG_HITS.load(Ordering::SeqCst);
    let (r, s) = p[5];
    let junk = |i: u64| (r + 1 + i, s); // a real signature under rounds it does not sign

    let unknown = super::lookup(junk(0).0, &junk(0).1) == super::Cached::Unknown;
    let v0 = pairs();
    let n0 = neg();
    let mut all_invalid = true;
    let mut worst_repeat = 0u64;
    for k in 0..10 {
        let t = crate::ledger::rdtsc();
        all_invalid &= matches!(super::verify_on_stack(junk(0).0, &junk(0).1), Err(BeaconError::Invalid(_)));
        if k > 0 {
            worst_repeat = worst_repeat.max(crate::ledger::rdtsc().wrapping_sub(t));
        }
    }
    let repeat_pairings = pairs() - v0;
    let repeat_hits = neg() - n0;
    let repeat_ok = all_invalid && repeat_pairings == 1 && repeat_hits == 9;
    let failed = super::lookup(junk(0).0, &junk(0).1) == super::Cached::Failed;

    // 16 entries: 16 more distinct failures push junk(0) out.
    for i in 1..=16 {
        let _ = super::verify_on_stack(junk(i).0, &junk(i).1);
    }
    let v1 = pairs();
    let evicted = matches!(super::verify_on_stack(junk(0).0, &junk(0).1), Err(BeaconError::Invalid(_))) && pairs() == v1 + 1;
    // The newest 15 still answer without a pairing.
    let v2 = pairs();
    for i in 2..=16 {
        let _ = super::verify_on_stack(junk(i).0, &junk(i).1);
    }
    let recent = pairs() == v2;
    // A failure never hides a valid beacon: the true signature of round r
    // verifies after its corrupted forms failed.
    let mut c = s;
    c[30] ^= 0x10;
    let _ = super::verify_on_stack(r, &c);
    let valid = super::verify_on_stack(r, &s).is_ok() && super::lookup(r, &s) == super::Cached::Verified;

    let ok = unknown && repeat_ok && failed && evicted && recent && valid;
    println!(
        "BEACON NEGCACHE same_invalid_10x: pairings={} negative_hits={} repeat_worst_tsc={} lookup_failed={} evicted_after_16={} recent_15_no_pairing={} valid_not_hidden={} {}",
        repeat_pairings,
        repeat_hits,
        worst_repeat,
        failed,
        evicted,
        recent,
        valid,
        verdict(ok)
    );
}

/// `n` uncached verifications on the stack, interrupts off for each.
fn bench(n: u64) {
    let p = published();
    let Some(&(r, s)) = p.last() else { return };
    println!("BEACON BENCH START n={}", n);
    let t0 = crate::scheduler::total_ticks();
    let c0 = crate::ledger::rdtsc();
    let mut ok = 0u64;
    let mut worst = 0u64;
    let mut best = u64::MAX;
    for _ in 0..n {
        let a = crate::ledger::rdtsc();
        if super::verify_uncached(r, &s).is_ok() {
            ok += 1;
        }
        let d = crate::ledger::rdtsc().wrapping_sub(a);
        worst = worst.max(d);
        best = best.min(d);
    }
    let c1 = crate::ledger::rdtsc();
    let t1 = crate::scheduler::total_ticks();
    println!(
        "BEACON BENCH END n={} ok={} ticks={} tsc={} tsc_per={} tsc_best={} tsc_worst={} deepest={}",
        n,
        ok,
        t1 - t0,
        c1 - c0,
        (c1 - c0) / n.max(1),
        best,
        worst,
        stack::deepest_used()
    );
}

/// Overflow the verification stack on purpose. Expected: a DOUBLE FAULT
/// message on COM1 and a stopped kernel. Never returns on a correct kernel.
pub fn guard_test() {
    if !stack::ready() || !stack::guard_unmapped() {
        println!("BEACON GUARD-TEST stack not ready or guard mapped FAIL");
        return;
    }
    println!(
        "BEACON GUARD-TEST start: pushing below {:#x} into the guard at {:#x}; expect DOUBLE FAULT",
        stack::BOTTOM,
        stack::GUARD_BASE
    );
    x86_64::instructions::interrupts::without_interrupts(|| unsafe {
        stack::call_on_stack(stack::TOP, stack::push_forever, 0);
    });
    println!("BEACON GUARD-TEST returned FAIL");
}

fn verify_cmd(round: &str, hex: &str) {
    let Ok(r) = round.parse::<u64>() else {
        println!("beacon: bad round");
        return;
    };
    let res = match super::hex_decode(hex) {
        Ok(b) => super::verify_slice_on_stack(r, &b),
        Err(e) => Err(BeaconError::Invalid(e)),
    };
    println!(
        "BEACON VERIFY round={} result={} start_unix={} code={} deepest={}",
        r,
        show(res),
        super::round_start(r).map_or(alloc::string::String::from("refused"), |u| alloc::format!("{}", u)),
        match res {
            Ok(()) => 0,
            Err(e) => e.reason_code(),
        },
        stack::deepest_used()
    );
}

pub fn command(args: &[&str]) {
    match args {
        ["status"] => super::print_status(),
        ["verify", round, sig] => verify_cmd(round, sig),
        ["start", round] => match round.parse::<u64>() {
            Ok(r) => match super::round_start(r) {
                Some(u) => println!("BEACON START round={} unix={}", r, u),
                None => println!("BEACON START round={} refused: no start time (round 0 or overflow)", r),
            },
            Err(_) => println!("beacon: bad round"),
        },
        ["fixture"] => fixture(),
        ["cache"] => cache_test(),
        ["heap"] => heap_test(),
        ["irqoff"] => irqoff_test(),
        ["accept"] => accept_test(),
        ["negcache"] => negcache_test(),
        ["bench", n] => bench(n.parse().unwrap_or(10)),
        ["guard-test"] => guard_test(),
        _ => println!(
            "usage: beacon status | verify <round> <hex sig> | start <round> | fixture | cache | heap | irqoff | accept | negcache | bench <n> | guard-test  (chain {})",
            &super::CHAIN_HASH[..16]
        ),
    }
}

