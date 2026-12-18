//! drand quicknet beacon verification in the kernel: the order gate's time
//! source (docs/research/order_gate_design.md section 7).
//!
//! A quicknet round's signature cannot exist before the round starts, so a
//! verified round gives a lower bound on real time that the host cannot push
//! forward (plan 6.4).
//!
//! Recipe (drand crypto/schemes.go, scheme `bls-unchained-g1-rfc9380`):
//! - group public key on G2 (96-byte compressed), signature on G1 (48 bytes);
//! - message for round N: SHA-256 of N as 8-byte big-endian (unchained);
//! - H(m) = hash_to_curve on G1, RFC 9380 suite BLS12381G1_XMD:SHA-256_SSWU_RO_
//!   with DST `BLS_SIG_BLS12381G1_XMD:SHA-256_SSWU_RO_NUL_`;
//! - accept iff e(sig, -g2) * e(H(m), pk) == 1 in GT.
//!
//! The order gate calls only [`verify_on_stack`] (or [`QuicknetBeacon`],
//! the `TimeSource` built on it). It runs the spike's [`verify`] on the
//! dedicated verification stack ([`stack`]) with interrupts off, after a
//! cache lookup ([`cache`]) and a heap check ([`heap_check`]).
//!
//! Shell: `beacon status | verify <round> <hex> | start <round> | fixture |
//! cache | heap | irqoff | accept | bench <n> | guard-test` (see
//! [`selftest`] and scripts/verify_beacon.mjs).

pub mod cache;
pub mod selftest;
pub mod stack;

use core::sync::atomic::{AtomicBool, AtomicU64, Ordering};

use alloc::vec::Vec;
use bls12_381::hash_to_curve::{ExpandMsgXmd, HashToCurve};
use bls12_381::{multi_miller_loop, G1Affine, G1Projective, G2Affine, G2Prepared};
use group::Group;
use sha2::{Digest, Sha256};
use spin::Mutex;
use time_source::{Accepted, BeaconSource, BeaconVerifier, KernelNow, TimeError, TimeInput, TimeSource};

use crate::println;

pub use time_source::{QUICKNET_GENESIS_S as GENESIS, QUICKNET_PERIOD_S as PERIOD};

/// quicknet chain hash (chain info `hash`).
pub const CHAIN_HASH: &str = time_source::QUICKNET_CHAIN_HASH;
/// quicknet group public key, compressed G2 (chain info of api.drand.sh and
/// drand.cloudflare.com, which agree; pinned, never taken at run time).
pub const PUBLIC_KEY_HEX: &str = "83cf0f2896adee7eb8b5f01fcad3912212c437e0073e911fb90022d3e760183c8c4b450b6a0a6c3ac6a5776a2d1064510d1fec758c921cc22b0e17e63aaf4bcb5ed66304de9cf809bd274ca73bab4af5a6e9c76a4bc09e76eae8991ef5ece45a";
/// RFC 9380 default DST for G1, as drand's scheme sets it.
const DST: &[u8] = b"BLS_SIG_BLS12381G1_XMD:SHA-256_SSWU_RO_NUL_";

/// Free kernel heap required before a verification (design 2.6, 7.3).
pub const HEAP_FREE_MIN: usize = 128 * 1024;
/// One contiguous block that must also be allocatable (and is freed at once)
/// before a verification. A check peaks at about 39 KB of heap, so with a
/// block this size free no allocation inside `bls12_381` can fail, however
/// fragmented the rest of the heap is (engineer C notes, Q3).
pub const HEAP_PROBE: usize = 96 * 1024;

/// Errors of the inner verification (decoding and pairing).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Error {
    BadHex,
    BadLength,
    NotOnCurve,
    BadKey,
    PairingFail,
}

/// Why `verify_on_stack` refused a beacon.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BeaconError {
    /// The signature does not verify for the round (or does not decode to a
    /// subgroup point, or has the wrong length). BEACON_INVALID (30).
    Invalid(Error),
    /// Less than [`HEAP_FREE_MIN`] free, or no [`HEAP_PROBE`] block. Nothing
    /// was verified. RESOURCE_LOW (72).
    ResourceLow,
    /// The verification stack is not set up, or is already in use.
    /// INTERNAL_ERROR (71).
    Internal,
}

impl BeaconError {
    pub fn time_error(self) -> TimeError {
        match self {
            BeaconError::Invalid(_) => TimeError::Invalid,
            BeaconError::ResourceLow => TimeError::ResourceLow,
            BeaconError::Internal => TimeError::Internal,
        }
    }

    /// Order gate reason code (design 2.6).
    pub fn reason_code(self) -> u16 {
        self.time_error().reason_code()
    }
}

/// Unix second at which `round` starts; `None` for round 0 or on overflow.
pub fn round_start(round: u64) -> Option<u64> {
    time_source::round_start_ms(round).map(|ms| ms / 1000)
}

pub(crate) fn hex_decode(s: &str) -> Result<Vec<u8>, Error> {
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
    let mut out = Vec::new();
    if out.try_reserve_exact(b.len() / 2).is_err() {
        return Err(Error::BadLength);
    }
    for pair in b.chunks(2) {
        out.push((nib(pair[0])? << 4) | nib(pair[1])?);
    }
    Ok(out)
}

fn public_key() -> Result<G2Affine, Error> {
    let raw = hex_decode(PUBLIC_KEY_HEX)?;
    let mut a = [0u8; 96];
    if raw.len() != 96 {
        return Err(Error::BadKey);
    }
    a.copy_from_slice(&raw);
    Option::from(G2Affine::from_compressed(&a)).ok_or(Error::BadKey)
}

/// Verify a quicknet round (the spike's function, unchanged in substance).
/// Runs on whatever stack the caller is on: the order gate reaches it only
/// through [`verify_on_stack`]. `heap_peak` receives the heap bytes in use at
/// the point where both prepared G2 values are alive.
pub fn verify(round: u64, sig: &[u8], heap_peak: &mut usize) -> Result<(), Error> {
    if sig.len() != 48 {
        return Err(Error::BadLength);
    }
    let mut a = [0u8; 48];
    a.copy_from_slice(sig);
    // Subgroup-checking decompression.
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

// ---------------------------------------------------------------------------
// Counters (reported by `beacon status`; E's `order status` reads `status()`)
// ---------------------------------------------------------------------------

static IN_USE: AtomicBool = AtomicBool::new(false);
static VERIFICATIONS: AtomicU64 = AtomicU64::new(0);
static CACHE_HITS: AtomicU64 = AtomicU64::new(0);
static REFUSED_RESOURCE_LOW: AtomicU64 = AtomicU64::new(0);
static NEG_HITS: AtomicU64 = AtomicU64::new(0);

static LAST_TSC: AtomicU64 = AtomicU64::new(0);
static MAX_TSC: AtomicU64 = AtomicU64::new(0);
static HEAP_PEAK_DELTA: AtomicU64 = AtomicU64::new(0);

/// A snapshot of the verifier's state.
#[derive(Debug, Clone, Copy)]
pub struct Status {
    pub ready: bool,
    pub guard_unmapped: bool,
    pub stack_bytes: u64,
    /// Deepest byte of the verification stack written since boot, measured
    /// from its top.
    pub deepest: u64,
    pub verifications: u64,
    pub cache_hits: u64,
    pub refused_resource_low: u64,
    /// Repeated invalid beacons answered from the negative cache.
    pub negative_hits: u64,
    /// The boot's high-water mark.
    pub high_water: u64,
    pub last_tsc: u64,
    pub max_tsc: u64,
    /// Largest heap growth seen inside one verification (bytes).
    pub heap_peak_delta: u64,
    pub heap_free: usize,
}

pub fn status() -> Status {
    Status {
        ready: stack::ready(),
        guard_unmapped: stack::guard_unmapped(),
        stack_bytes: stack::STACK_SIZE,
        deepest: stack::deepest_used(),
        verifications: VERIFICATIONS.load(Ordering::SeqCst),
        cache_hits: CACHE_HITS.load(Ordering::SeqCst),
        refused_resource_low: REFUSED_RESOURCE_LOW.load(Ordering::SeqCst),
        negative_hits: NEG_HITS.load(Ordering::SeqCst),
        high_water: high_water(),
        last_tsc: LAST_TSC.load(Ordering::SeqCst),
        max_tsc: MAX_TSC.load(Ordering::SeqCst),
        heap_peak_delta: HEAP_PEAK_DELTA.load(Ordering::SeqCst),
        heap_free: crate::memory::heap::heap_stats().1,
    }
}

/// The status line (`beacon status`; the same members E's `order status`
/// should print).
pub fn print_status() {
    let s = status();
    println!(
        "BEACON STATUS ready={} guard={} stack_bytes={} deepest={} margin={} verifications={} cache_hits={} resource_low={} last_tsc={} max_tsc={} heap_peak_delta={} heap_free={} negative_hits={} mark={}",
        s.ready,
        if s.guard_unmapped { "unmapped" } else { "MAPPED" },
        s.stack_bytes,
        s.deepest,
        s.stack_bytes.saturating_sub(s.deepest),
        s.verifications,
        s.cache_hits,
        s.refused_resource_low,
        s.last_tsc,
        s.max_tsc,
        s.heap_peak_delta,
        s.heap_free,
        s.negative_hits,
        s.high_water
    );
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

/// Map and paint the verification stack, then verify one fixture round on it
/// (the boot self-test), so every boot reports a measured stack depth.
/// Call once after the heap and the frame allocator exist.
pub fn init() {
    match stack::init() {
        Ok(()) => {
            let (round, ok) = selftest::boot_check();
            println!(
                "[BEACON] verification stack {} KiB at {:#x}, guard {}; boot check round={} {} deepest={} heap_free={}",
                stack::STACK_SIZE / 1024,
                stack::BOTTOM,
                if stack::guard_unmapped() { "unmapped" } else { "MAPPED" },
                round,
                if ok { "ok" } else { "FAILED" },
                stack::deepest_used(),
                crate::memory::heap::heap_stats().1
            );
        }
        Err(e) => println!("[BEACON] verification stack NOT set up: {}", e),
    }
}

// ---------------------------------------------------------------------------
// Heap check
// ---------------------------------------------------------------------------

/// Refuse (ResourceLow) unless the heap has [`HEAP_FREE_MIN`] free and one
/// [`HEAP_PROBE`] block can be allocated. The probe is freed at once; with
/// interrupts off nothing else allocates before the verification starts.
pub fn heap_check() -> Result<(), BeaconError> {
    if crate::memory::heap::heap_stats().1 < HEAP_FREE_MIN {
        return Err(BeaconError::ResourceLow);
    }
    let layout = match core::alloc::Layout::from_size_align(HEAP_PROBE, 16) {
        Ok(l) => l,
        Err(_) => return Err(BeaconError::Internal),
    };
    // The global allocator returns null on failure; this never reaches
    // `handle_alloc_error`.
    let p = unsafe { alloc::alloc::alloc(layout) };
    if p.is_null() {
        return Err(BeaconError::ResourceLow);
    }
    unsafe { alloc::alloc::dealloc(p, layout) };
    Ok(())
}

// ---------------------------------------------------------------------------
// Verification on the dedicated stack
// ---------------------------------------------------------------------------

#[repr(C)]
struct Job {
    round: u64,
    sig: [u8; 48],
    result: Result<(), Error>,
    heap_peak: usize,
}

extern "C" fn job_entry(arg: u64) -> u64 {
    // SAFETY: `arg` is the address of the `Job` on the caller's stack, which
    // outlives this call (`run_on_stack` waits for it).
    let job = unsafe { &mut *(arg as *mut Job) };
    let mut peak = 0;
    job.result = verify(job.round, &job.sig, &mut peak);
    job.heap_peak = peak;
    0
}

/// Run one uncached verification on the verification stack. Interrupts must
/// already be off.
fn run_on_stack(round: u64, sig: &[u8; 48]) -> Result<(), BeaconError> {
    if !stack::ready() {
        return Err(BeaconError::Internal);
    }
    heap_check().inspect_err(|_| {
        REFUSED_RESOURCE_LOW.fetch_add(1, Ordering::SeqCst);
    })?;
    if IN_USE.swap(true, Ordering::SeqCst) {
        debug_assert!(false, "beacon verification stack re-entered");
        return Err(BeaconError::Internal);
    }
    let heap0 = crate::memory::heap::heap_used();
    let mut job = Job { round, sig: *sig, result: Err(Error::PairingFail), heap_peak: heap0 };
    let t0 = crate::ledger::rdtsc();
    // SAFETY: the stack is mapped (ready), not in use (IN_USE), and
    // interrupts are off, so nothing else can run on it until we return.
    unsafe { stack::call_on_stack(stack::TOP, job_entry, &mut job as *mut Job as u64) };
    let dt = crate::ledger::rdtsc().wrapping_sub(t0);
    IN_USE.store(false, Ordering::SeqCst);
    VERIFICATIONS.fetch_add(1, Ordering::SeqCst);
    LAST_TSC.store(dt, Ordering::SeqCst);
    MAX_TSC.fetch_max(dt, Ordering::SeqCst);
    HEAP_PEAK_DELTA.fetch_max(job.heap_peak.saturating_sub(heap0) as u64, Ordering::SeqCst);
    job.result.map_err(BeaconError::Invalid)
}

/// The order gate's verification (design 7.3): verify `sig` for `round` on
/// the verification stack. A pair in the cache of the last 4 verified
/// beacons returns Ok at once; a pair in the negative cache of the last 16
/// failed ones returns its Invalid at once (review 1 T1); otherwise the heap
/// is checked and the pairing runs. Safe to call with interrupts on or off,
/// from the shell task or a system call; interrupts are off for the whole
/// check and restored to the caller's state afterwards.
pub fn verify_on_stack(round: u64, sig: &[u8; 48]) -> Result<(), BeaconError> {
    x86_64::instructions::interrupts::without_interrupts(|| {
        let key = cache::key(round, sig);
        if cache::contains(&key) {
            CACHE_HITS.fetch_add(1, Ordering::SeqCst);
            return Ok(());
        }
        if let Some(e) = cache::failed(&key) {
            NEG_HITS.fetch_add(1, Ordering::SeqCst);
            return Err(BeaconError::Invalid(e));
        }
        match run_on_stack(round, sig) {
            Ok(()) => {
                cache::insert(key);
                Ok(())
            }
            Err(BeaconError::Invalid(e)) => {
                cache::insert_failed(key, e);
                Err(BeaconError::Invalid(e))
            }
            Err(other) => Err(other),
        }
    })
}

/// What the two caches know about a beacon, without verifying it. E's
/// allowance of failed pairings per pid per round (design 7.3 (b)) refuses an
/// `Unknown` beacon from a pid that has used its allowance; `Verified` and
/// `Failed` cost no pairing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Cached {
    Verified,
    Failed,
    Unknown,
}

pub fn lookup(round: u64, sig: &[u8; 48]) -> Cached {
    x86_64::instructions::interrupts::without_interrupts(|| {
        let key = cache::key(round, sig);
        if cache::contains(&key) {
            Cached::Verified
        } else if cache::failed(&key).is_some() {
            Cached::Failed
        } else {
            Cached::Unknown
        }
    })
}

/// Pairings run since boot (each uncached verification that reached the
/// pairing stage). E can compare it before and after `accept` to count a
/// failed pairing against a pid.
pub fn pairings() -> u64 {
    VERIFICATIONS.load(Ordering::SeqCst)
}

/// [`verify_on_stack`] for input of any length (operator text, fixture
/// cases): anything but 48 bytes is Invalid(BadLength).
pub fn verify_slice_on_stack(round: u64, sig: &[u8]) -> Result<(), BeaconError> {
    let arr: &[u8; 48] = sig.try_into().map_err(|_| BeaconError::Invalid(Error::BadLength))?;
    verify_on_stack(round, arr)
}

/// Uncached verification on the stack (`beacon bench` only).
pub(crate) fn verify_uncached(round: u64, sig: &[u8; 48]) -> Result<(), BeaconError> {
    x86_64::instructions::interrupts::without_interrupts(|| run_on_stack(round, sig))
}

// ---------------------------------------------------------------------------
// The TimeSource
// ---------------------------------------------------------------------------

/// The BLS verifier on the verification stack, for `time_source`. Its field
/// is private, so no code outside this module can build one, and so no
/// second `QuicknetBeacon` with its own mark can exist (design 7.2, review 1
/// T2).
pub struct KernelVerifier {
    _private: (),
}

impl BeaconVerifier for KernelVerifier {
    fn verify(&mut self, round: u64, sig: &[u8; 48]) -> Result<(), TimeError> {
        verify_on_stack(round, sig).map_err(BeaconError::time_error)
    }
}

/// The beacon time source (design 7.1 to 7.3): the high-water mark from the
/// `time-source` crate over the kernel's BLS check.
pub type QuicknetBeacon = BeaconSource<KernelVerifier>;

/// The boot's only time source, so its only high-water mark (7.2): created
/// once, never reset, never copied.
static TIME: Mutex<QuicknetBeacon> = Mutex::new(BeaconSource::new(KernelVerifier { _private: () }));

/// Offer a beacon to the boot's one time source (call 71, `order beacon`,
/// `order kill`, `order cancel-all`, `order account-check`).
pub fn accept(input: &TimeInput, now: &KernelNow) -> Result<Accepted, TimeError> {
    x86_64::instructions::interrupts::without_interrupts(|| TIME.lock().accept(input, now))
}

/// The boot's high-water mark (0 before the first accepted round).
pub fn high_water() -> u64 {
    x86_64::instructions::interrupts::without_interrupts(|| TIME.lock().high_water())
}

/// `beacon` shell command.
pub fn command(args: &[&str]) {
    selftest::command(args)
}
