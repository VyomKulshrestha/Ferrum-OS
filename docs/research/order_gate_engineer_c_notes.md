# Order gate, engineer C: time source notes

Branch `og/time-source` (from the beacon spike `3ff91dd`), 18 December 2026. Design revision 2 sections 0, 2.6,
7 and 15. This file lists what was built, what was measured, and every place where the design was unclear or did not
fit the code, with the choice made. Choices marked **for the design author** change an interface in 15.2.

## What was built

| Part | Files |
|---|---|
| Time-source crate (no_std, no `unsafe`, no allocation, checked arithmetic, clippy deny list of `ledger-core` plus `arithmetic_side_effects`) | `userland/time-source/{Cargo.toml, Cargo.lock, src/lib.rs, src/tests.rs}` |
| Verification, `verify_on_stack`, heap check, counters, `QuicknetBeacon` | `src/beacon/mod.rs` |
| Stack (frame allocator, guard page, paint, depth) and the trampoline `call_on_stack` | `src/beacon/stack.rs` |
| Cache of the last 4 verified `(round, SHA-256(signature))` and negative cache of the last 16 failed ones | `src/beacon/cache.rs` |
| Self-tests and the `beacon` shell command | `src/beacon/selftest.rs` |
| Fixture (20 published rounds, 80 negatives) and its builder | `src/beacon/fixture.txt`, `scripts/beacon_fixture_build.mjs` |
| QEMU check (two boots) | `scripts/verify_beacon.mjs` |
| Build entries | `Cargo.toml` (`ferrum-time-source` path dependency; `group` at opt-level 3), `.gitattributes` (fixture LF), CI step for the crate's host tests and clippy |

The spike's `scripts/beacon_spike.mjs` is removed: its shell subcommands (`selftest`, `bench <n> noirq`) no longer
exist and `scripts/verify_beacon.mjs` covers what it did.

## Interface for engineer E

- `beacon::init()`: maps the stack, checks the guard, paints, runs one boot verification (fixture round 1) and prints
  `[BEACON] verification stack 64 KiB at 0x4444c0001000, guard unmapped; boot check round=1 ok deepest=<n> heap_free=<n>`.
- `beacon::verify_on_stack(round: u64, sig: &[u8; 48]) -> Result<(), BeaconError>`; `BeaconError::{Invalid(Error),
  ResourceLow, Internal}` with `reason_code()` 30, 72, 71 and `time_error()`.
- `beacon::verify_slice_on_stack(round, &[u8])` for operator text (any length other than 48 is `Invalid(BadLength)`).
- `beacon::heap_check()` if E wants the 5.2 step 9 check as a separate step.
- The boot's one time source is a static `Mutex<QuicknetBeacon>` inside `src/beacon/`; E reaches it only through
  `beacon::accept(&TimeInput, &KernelNow) -> Result<Accepted, TimeError>` and `beacon::high_water() -> u64`.
  `KernelVerifier` has a private field, so no other module can build a second `QuicknetBeacon` with its own mark.
- For E's allowance of failed pairings per pid per round (design 7.3 (b)): `beacon::lookup(round, &sig) ->
  Cached::{Verified, Failed, Unknown}` says, without verifying, whether a beacon would be answered from a cache (an
  `Unknown` one would cost a pairing), and `beacon::pairings()` counts pairings run since boot, so E can tell whether an
  `accept` that returned Invalid ran a pairing.
- `beacon::status() -> Status` and `beacon::print_status()` (line `BEACON STATUS ready=... guard=... stack_bytes=65536
  deepest=<n> margin=<n> verifications=<n> cache_hits=<n> resource_low=<n> last_tsc=<n> max_tsc=<n>
  heap_peak_delta=<n> heap_free=<n>`), for `order status`.
- `beacon::selftest::guard_test()` for `order-selftest stack-guard` (E sets the protections latch first).

## Interface changes in the review-1 fixes (after 32b09cc)

- Removed: `beacon::quicknet()` (a public constructor of a second mark). Replaced by `beacon::accept` and
  `beacon::high_water` over the one static instance.
- Changed: `beacon::round_start(round)` returns `Option<u64>` (None for round 0 and on overflow), not 0.
- Added: `beacon::lookup`, `beacon::Cached`, `beacon::pairings`, the negative cache, `Status::{negative_hits,
  high_water}` and two more members on the `BEACON STATUS` line (`negative_hits=<n> mark=<n>`, at the end).
- Unchanged: `verify_on_stack`, `verify_slice_on_stack`, `BeaconError` (Invalid, ResourceLow, Internal), `heap_check`,
  `init`, `status`, `print_status`, `selftest::guard_test`, the time-source crate.
- Shell: `beacon` needs a root session (`cap:system:all`) for every subcommand except `status`; the check is a
  `cmd_beacon` wrapper in `src/shell/commands.rs`, the same pattern as `cmd_ledger`.

## Measured (QEMU/WHPX, debug image built as CI builds it: `cargo build`, `cargo bootimage`, dev profile)

- Verification time, uncached, on the verification stack, interrupts off for each call: 1,000 runs in 2,065 ms of
  host time, **2.07 ms each**; TSC 4.60 M cycles each on average (best 3.51 M, worst 9.73 M); 917 guest ticks for
  1,000 runs (0.92 ticks each). First run of the same check: 2.18 ms each. Spike: 2.0 ms.
- A cache hit: 5,940 to 15,354 TSC cycles (a few microseconds; SHA-256 of 48 bytes and a 4-entry compare).
- Stack: **deepest byte 24,424 bytes below the top** of 65,536 (margin 41,112), the same in every boot so far and
  after all 100 fixture cases and 1,000 bench runs. Design 16.6 says reduce the stack only if the depth is far below
  32 KiB; 24 KB is not, so 64 KiB stays.
- Heap: growth inside one verification 39,168 bytes, all freed (the heap test checks `heap_used` before and after).

## Questions and the choices made

**Q1. Who calls `beacon::init()`?** 15.1 gives the `init` calls in `src/main.rs` to E. The stack has to be allocated
at boot and every boot should report a depth, so this branch adds one call after `ferrumos::ledger::init()`. E may
move it; nothing else in `src/main.rs` is touched. The spike's `"beacon"` line in `src/shell/commands.rs` is kept
as it was; nothing else in shell files is touched.

**Q2 (taken into design revision 4). `TimeError` had no RESOURCE_LOW.** 7.1 lists five variants and 2.6 has RESOURCE_LOW
(72). `verify_on_stack` refuses with ResourceLow inside `accept` too (E's separate step-9 check can pass and the heap
can still be short if anything allocates in between), and that refusal must not be reported as BEACON_INVALID.
Chosen: `TimeError` gains `ResourceLow` (72) and `Internal` (71, stack not set up or re-entered). `TimeError::
reason_code()` and `name()` give the 2.6 code and name. Section 7.1 should list the two variants.

**Q3 (taken into design revision 4, 7.3). "128 KiB free" does not guarantee that no allocation fails.** `linked_list_allocator` reports a free count,
but free bytes can be split into pieces smaller than one `G2Prepared` (about 19.6 KB). Chosen: the check also
allocates one 96 KiB block and frees it at once (interrupts are off, so nothing else allocates before the pairing).
A check's total heap traffic is about 39 KB, so with one 96 KiB hole every allocation inside `bls12_381` finds room
whatever the rest of the heap looks like. The heap self-test shows the difference: with 192 KiB free in six separate
32 KiB pieces the check refuses (RESOURCE_LOW) where the free count alone would have let the pairing start and abort.
Assumption stated: the bytes allocated during one verification stay below 96 KiB (measured 39,168 at the peak).

**Q4. Cache before or after the heap check?** A cache hit needs no heap, so `verify_on_stack` looks in the cache first.
5.2 step 9 puts E's heap check before `accept`, so through call 71 a cached beacon can still be refused for
RESOURCE_LOW when the heap is short. Both orders refuse safely; E chooses.

**Q5. Order of checks in `accept`.** Round 0 is Invalid (rounds start at 1); a round whose start time overflows
u64 milliseconds is Overflow; a round below the mark is Stale before any pairing (so a stale beacon costs nothing,
and an invalid signature for a stale round reports Stale); then the BLS check; only a verified round moves the mark.

**Q6. Protections latch.** 7.3 names `order-selftest stack-guard`, which sets the latch; the latch is E's. This branch
has `beacon guard-test`, which ends in a double fault and a stopped kernel, so no counted run can follow in that
boot either way.

**Q7. Address of the stack.** Guard page `0x4444_C000_0000`, stack `0x4444_C000_1000` to `0x4444_C001_1000`: P4
index 136, whose P3 table every address space shares (the heap is P3 273, the process kernel stacks P3 274; this is
P3 275). The stack is therefore mapped in the kernel's and every process's address space, so call 71 and the shell
use the same stack.

**Q8. `verify_on_stack` and interrupts.** The design says callers hold interrupts off. `verify_on_stack` also wraps
itself in `without_interrupts` (which restores the caller's state), so a caller that forgets cannot let a timer
interrupt switch tasks while `rsp` is on the verification stack. Re-entry returns `Internal` (and trips a debug
assertion).

**Q9. Failure at boot.** If the 16 frames cannot be mapped, `init` prints `verification stack NOT set up` and every
later verification returns `Internal` (71). Pages already mapped stay mapped. Not observed.

**Q10 (for engineer G and the design author). drand.cloudflare.com does not serve the v2 API.** 7.4 says the relay
fetches `/v2/beacons/quicknet/rounds/latest` or `/rounds/<n>` from `api.drand.sh` and then `drand.cloudflare.com`.
On 18 December 2026 Cloudflare answered `404 page not found` for `/v2/beacons/quicknet/rounds/1000`; its v1 path
`/52db9ba70e0cc0f6eaf7803dd07447a1f5477735fd3f661792ba94600c84e971/public/<round>` (and `/public/latest`) works and
also returns `randomness`. The fixture was fetched that way, and the two relays agreed on all 20 rounds.

**Q11. Fixture place and format.** `src/beacon/fixture.txt` (C's directory; the kernel includes it with
`include_str!`). The host verifier (J) reads the same file. The format is plain lines documented at the top of the
file: header records (`chain`, `public_key`, `genesis`, `period`, `scheme`, `dst`, `source`, `fetched`) and 100
`case <id> <round> <sig_hex|-> <expect> <kind> <randomness|->` records. Negatives: `wrong_round` (round + 1),
`flipped_bit:<byte>.<bit>`, `other_round_sig:<r>`, `truncated:<n>` (47, 1 or 0 bytes). Kernel results by kind:
published 20/20 valid; wrong round and other round's signature fail the pairing; all 20 flipped bits fail at
decompression (not on the curve or not in the subgroup); truncated fail on length. A host library should agree on
valid/invalid; the reason may differ.

**Q12. Review 1 fixes (design revision 4 states them).**

- T5, the two added reason codes, stated for the design: **71 INTERNAL_ERROR** (`TimeError::Internal`,
  `BeaconError::Internal`) when the verification stack was not set up at boot or `verify_on_stack` is re-entered;
  **72 RESOURCE_LOW** (`TimeError::ResourceLow`, `BeaconError::ResourceLow`) when, after the cache lookups, the heap
  has less than 128 KiB free **or** one 96 KiB block cannot be allocated (and freed at once); in both cases no pairing
  starts. Order inside `verify_on_stack`: verified cache, negative cache, stack ready, heap check (128 KiB, then the
  96 KiB block), re-entry flag, pairing. Order in `accept`: round 0 (Invalid), overflow (Overflow), mark (Stale),
  then `verify_on_stack`.
- T1: the negative cache (16 entries, `(round, SHA-256 of all 48 bytes)` with the failure kind). A hit returns the
  same Invalid with no pairing; verification is deterministic, so a remembered failure cannot hide a valid beacon.
  The cap per pid per round is E's (design 7.3 (b), 4 failed pairings, RESOURCE_LOW), not built here; `lookup` and
  `pairings` are what E needs for it. A first draft of this fix had its own per-pid cap and a new reason code; it was
  dropped when revision 4 placed the cap with E.
- T2: one static mark per boot, as above. The kernel self-test that needs a fresh mark uses a stand-in
  `BeaconSource` over the same stack verifier (a different verifier type, so not a `QuicknetBeacon`); the boot's mark
  is checked separately and only ever moved forward (to at most the newest fixture round, a past round).
- T3: root session, as above. T4: `round_start` returns `Option`.
- Fixture: 38 cases added (format unchanged): for 4 published rounds, the identity point, infinity flag with a
  non-zero x, compression flag cleared, infinity and compression bits both set, the negated point, x + p in place of
  x, the published point plus a point of order 3 and plus a point of order 11 (on the curve, outside the subgroup, so
  the pairing equation holds; only the subgroup check refuses them), an on-curve point outside the subgroup; and a
  published signature under round 0 and under 2^64 - 1. 138 cases in all, 20 valid.

**Q13. The tests bite (each protection removed once, then restored; boot 1 of verify_beacon, bench 20).**

| Removed | Result |
|---|---|
| Subgroup check (`from_compressed_unchecked`) | 13/23: the 8 `sig_plus_torsion` cases verify as valid (fixture 130/138), and the operator-path check accepts the torsioned signature typed at the shell. Every other kind still fails (off-subgroup point fails the pairing). |
| Pairing result (any decoded point accepted) | 12/65: fixture 88/138 (all 20 `wrong_round`, all 20 `other_round_sig`, 4 identity, 4 negated, round 0, round 2^64-1 accepted); the cache test (another round's signature) and the negative-cache test fail. |
| Mark check (`HighWater::check` never Stale) | 14/15: the accept test fails (a round below the mark is accepted, on the stand-in and on the boot's mark); host tests 12/15 (`round_below_mark_is_stale...`, `mark_is_monotone...`, `high_water_advance_refuses_lower_rounds`). |

The restored tree is 8dbc932 rebuilt: verify_beacon 16/16, host tests 15/15.
