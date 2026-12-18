# Ledger gate core: independent code review

Reviewed: `userland/ledger-core` at `lg/gate-core` e81bc58 (worktree `cursor-os-base-lg-gate`), against
`docs/research/ledger_gate_stage1_design.md` rev. 2, the joint test plan and the 4 December design review.
Scratch worktree with my experiments (uncommitted): `C:\Users\marcu\Videos\cursor-os-base-lg-review`; my extra
tests are in `userland/ledger-core/tests/review_extra.rs` there. Mutation runner and raw results:
`C:\Users\marcu\AppData\Local\Temp\claude\cf53934102d831c4\90adae2d-8151-4ea2-aacb-ea87ad348ca0\scratchpad\`
(`mutate.mjs`, `mutants.json`, `mutants2.json`, `mutation_log.txt`, `mutation_results*.json`).

Baseline: the host test command gives 94 passed, 0 failed (2 + 6 + 54 + 10 + 6 + 5 + 11), as the author reported.
`cargo clippy --lib` with the crate's own deny list is clean.

Counts: 0 blocker, 3 major, 11 minor.

I found no input, state or ordering in which `request` or `present` returns a signed payment without both the local
policy and a valid verdict, and no case where a valid RelicTek verdict is refused in normal operation. The majors are
security rules that the code gets right but that no test protects: a regression in any of them would pass all 94
tests.

---

## Major

### M-1 Check 8 strictness is untested, and `Gate::boot` accepts a small-order signer key

- Where: `src/verdict.rs:92-98` (`verify_signature`), `src/gate.rs:219-250` (`Gate::boot`).
- Mutation V1: `key.verify_strict(jcs, &sig)` replaced by `key.verify(jcs, &sig)`. All 94 tests pass (survived).
- Why it matters: with the honest pinned keys the two calls behave the same, so the tests cannot tell them apart.
  They differ when the pinned key is weak. `Gate::boot` never checks `cfg.standin` or `cfg.relictek`, so a bad
  `src/ledger/signers.rs` entry (for example a key copied wrongly from `did.json`) is accepted at boot.
- Failing sequence (test `x_weak_pinned_key_is_refused_by_strict_verification`): boot with
  `standin = standin_signer([1, 0, ..., 0])` (the identity point). `Gate::boot` returns `Ok`. Select the stand-in,
  arm C, issue, then present the honest claims with the signature `R = identity, s = 0` (bytes `01 00..00 | 00..00`),
  which nobody had to sign. Today: `SIGNATURE_INVALID`. Under mutation V1: `SIGNED`, a payment signed on a verdict
  anyone can forge. My test kills V1.
- Proposed change: add the test. In `Gate::boot`, refuse a signer key that does not decode or is weak
  (`VerifyingKey::from_bytes(..).map(|k| !k.is_weak())`) with a new `GateError::SignerKey`, and test that too.

### M-2 "Signer change clears the pending table" is untested

- Where: `src/gate.rs:743-744` (`set_signer`). Design 5, last table row; 7.2.
- Mutation G1: delete `self.nonces.clear_pending()` in `set_signer`. All 94 tests pass (survived). The arm-change
  clear is tested (`reason_41_nonce_unknown`); the signer-change clear is not.
- Why it matters: without the clear, a nonce issued while one signer was selected stays usable after the operator
  switches signers, so a verdict from the newly selected signer can be presented for a request that was made under
  the old one. The design forbids exactly this.
- Evidence: test `x_signer_change_clears_pending` (issue, `set_signer(Relictek)`, `set_signer(Standin)`, present the
  honest stand-in verdict, expect `NONCE_UNKNOWN`) passes today and kills G1.
- Proposed change: add the test.

### M-3 A calendar bug would refuse valid verdicts, and the tests would not see it

- Where: `src/time.rs:14-22` (`days_in_month`); `tests/records.rs:191-197`.
- Mutation T1: give January, March, May, July, August and October 30 days (December kept at 31). All 94 tests pass
  (survived). Under T1, every verdict whose `expires_at` falls on the 31st of those months becomes
  `VERDICT_MALFORMED`, so honest attempts on those days would be refused in normal operation.
- Why the tests miss it: the round-trip loop asserts `parse_expires_at(&s).unwrap_or(t) == t`. When the parser
  refuses, `unwrap_or` substitutes the expected value, so the loop passes even if the parser refused every date. The
  only exact checks are 2026-12-04 and 2000-02-29.
- Evidence: test `x_last_day_of_every_month_parses` (last day of each month of 2026, plus 2028-02-29, must parse)
  passes today and kills T1.
- Proposed change: replace `unwrap_or(t)` with `assert_eq!(parse_expires_at(&s), (2000..2100).contains(&year).then_some(t))`
  and add the last-day test.

---

## Minor

### m-1 Rule m-5 (refused requests take no rate slot) is tested for RNG failure only, not for refusal at insertion

- Where: `src/gate.rs:596-599`. Mutation G2 moves `self.rate.record(..)` before `self.nonces.insert(entry)`, so a
  repeated nonce (`RNG_FAILURE` from `insert`) uses up a rate slot. Survived. The mutation only makes the gate
  stricter, which is why this is minor.
- Also, in `tests/gate.rs:1096-1104` the comment says the RNG-failure request does not count, but that request is
  refused at the rate check, so the RNG step is never reached. The later block (`:1132-1149`) does test the RNG
  `None` path.
- Evidence and fix: `x_insert_refusal_does_not_take_rate_slot` (rate 2; issue with `[3;16]`, repeat `[3;16]` gives
  `RNG_FAILURE`, then `[4;16]` must be `ISSUED`) kills G2. Add it and correct the comment.

### m-2 The nonce form in check 11 is untested

- Where: `src/verdict.rs:145`. Mutation V2 removes `!is_lower_hex(nonce, 32)`. Survived. Under V2 an uppercase nonce
  gives `NONCE_MISMATCH` (check 15) instead of `VERDICT_MALFORMED` (check 11). It is still refused, so only the reason
  code deviates. `x_uppercase_nonce_is_malformed` kills V2.

### m-3 Departure 14 (defensive record writing) is untested, and it fails silently

- Where: `src/record.rs:100-109` (`plain`). Mutation R2 (`plain` accepts every byte) survived. Under R2, a member value
  such as `A","seq":99,"x":"` would inject members into the hashed record. `x_record_member_with_quote_is_not_written_raw`
  kills R2.
- Writing `""` for a bad value also produces a record that verifies but says less than it should. Every such value
  comes from kernel-fixed alphabets, so this cannot happen today. Prefer a loud sentinel (for example `INVALID`) and a
  `debug_assert!`.

### m-4 Departure 5's "duplicate allow changes nothing" is untested

- `src/policy.rs:132-134`. Mutation P2 (the duplicate is pushed again) survived. The snapshot would then list the
  address twice, and the list would fill early. `x_duplicate_allow_changes_nothing` kills P2.

### m-5 Three signer-chain checks are untested (host side)

- `src/chain.rs`. These mutations survived:
  - C1: the step 4 `prev_sha256` link check is removed.
  - C2: the step 3 check that genesis `prev_sha256` is 64 zeros is removed.
  - C3: the step 5 `head_seq` check is removed.
- The tamper tests change the real export and cannot re-sign it, so the event hash or the signature fails first.
- Proposed change: build a small synthetic export signed with the test stand-in key, with consistent hashes, that
  breaks only the link, only the genesis `prev`, or only `head_seq`.

### m-6 Departure 6: the tree limit is tied to a Rust struct size, so the verifier cannot reproduce it

- Where: `src/json.rs:193-205`. The 64 KiB budget counts `size_of::<Node>()` bytes per value.
- Evidence (`x_design_valid_verdict_refused_by_tree_limit`): a stand-in-signed verdict of 3,843 bytes with
  26 x 64 zeros in an extra member is refused with `VERDICT_MALFORMED`, although every rule in the design's
  "Accepted" table admits it. A 3,707-byte variant with 22 x 64 zeros is `SIGNED`. The cut lies somewhere between
  about 1,460 and 1,710 values and depends on the compiler's layout.
- Verdict on the departure: it is safe and stricter, and it is reachable only with bytes the selected signer
  actually signed, because check 8 runs before the parser. Real verdicts use about 30 values. Design 6.3, however,
  wants the verifier's reader to apply "the same rules" so that each reader can serve as the other's fuzz oracle, and
  a JS verifier cannot reproduce a Rust struct size.
- Proposed change: state the limit as a value count in both the design and the code (for example "at most 1,024
  values", checked in pass 1), and keep the 64 KiB allocation as a consequence of that limit.

### m-7 CI does not run clippy on `ledger-core`, so the no-panic lints are not enforced

- `.github/workflows/ci.yml:48-54` runs `cargo test` and a `x86_64-unknown-none` build only. The crate's
  `#![deny(clippy::unwrap_used, ..., indexing_slicing)]` is enforced only by clippy, and design section 1 depends on
  it. I ran clippy today and it is clean.
- Proposed change: add `cargo clippy --lib --target x86_64-unknown-none -- -D warnings` to CI. Optionally also deny
  `clippy::arithmetic_side_effects` with local allows. I reviewed every current site in `time`, `json`, `b64`, `hex`
  and `address`, and all are bounded.

### m-8 Any process can push records out of the 1,024-record export ring

- Where: `src/gate.rs:485-490` and `501-503`; `src/record.rs:285-288`. Every call to 68 or 69 writes a record,
  including `CAPABILITY_MISSING` from a process without the capability, as the design requires. With 5,000 calls per
  11 s per task, a hostile process evicts the whole ring within a second.
- Each record is printed on COM2 at write time, so nothing is lost unless a COM2 line is lost, and the gap check in
  8.4 would show such a loss. But `ledger export` could no longer recover the line.
- Proposed change: record this limit in the design (8.4). The harness should treat an unrecoverable gap as a lost
  boot.

### m-9 `head_line` signs with whatever secret it is given

- `src/record.rs:228-244`, `src/gate.rs:319-326`. If the kernel passes the wrong secret, the result is a head that
  fails to verify, and nothing reports it at signing time.
- Proposed change: derive the public key from `secret`, compare it with `cfg.signing_pub_key`, and return `None` on
  a mismatch (as `sign` already refuses with `INTERNAL_ERROR`).

### m-10 `OutRecord::decode` accepts `signed_len` up to 424

- `src/abi.rs:320-328`. On the agent side a `signed_len` above 256 reads reserved bytes as part of the transaction.
  The kernel never writes such a value. Proposed change: accept only 0 or 182, and refuse a non-zero byte in the
  reserved fields.

### m-11 Data: RelicTek's HTTP 400 replies are signed and echo text the agent chose

- In dry run 4, all four 400 replies are signed. Two of them sign a member `destination_received` holding the
  destination string the agent sent. The 401 reply is signed too, with `action, code, error, expires_at, issued_at,
  kid, service_version`. The kernel refuses all five at check 11 (`VERDICT_MALFORMED`, tested).
- The relay mapping of design 9.1 ("`ERR` for 400") is now wrong, as `GATE_API.md` already notes: an honest attempt
  that hits a 400 presents a signed non-verdict instead of length 16, and the expected reason in 11.2 changes from
  `VERDICT_MISSING` to `VERDICT_MALFORMED`.
- The echo also means the agent can get RelicTek to sign a document containing text it chose. This strengthens
  section 17 item 7 (a type member in every signed object). Proposed change: update 9.1 and 10.2 rule 1, and keep
  item 7 open with RelicTek.

---

## The 14 departures in `GATE_API.md` section 7

| # | Verdict | Stricter or looser | Change |
|---|---|---|---|
| 1 `SIGNER_UNSET` at check 4 | Safe; unreachable in a normal run | Stricter | Design: add it to check 4 |
| 2 Nonce window 0..59,999 valid | Safe; refuses 1 tick earlier than "older than 60 s" | Stricter | Design: state the edge |
| 3 Rate tick exactly window old counts | Safe | Stricter | Design: state the edge |
| 4 Rate count at most 256, window 1..86,400 s | Safe; a window of 0 would switch the limit off | Stricter | Design: adopt the bounds |
| 5 Allow-list edits | Safe; behaviour matches the text, but the duplicate case was untested (m-4) | Same | Add the test |
| 6 64 KiB tree limit | Safe (only signer-signed bytes reach it) but not portable (m-6) | Stricter | Design and code: a value-count limit |
| 7 Repeated RNG nonce gives `RNG_FAILURE` | Safe; the check covers pending entries and the last 1,024 spent nonces | Stricter | Design: add it |
| 8 `record_seq = u64::MAX` with no record | Safe | n/a | Design: state it in 4.3 |
| 9 No nonce or `verdict_sha256` in records for 69 checks 2 and 3 | Consistent with "checks 1 to 3 run before the nonce is read"; no other process's hash leaks on `NONCE_NOT_OWNED` (verified) | Same | None |
| 10 Session alphabet | Safe | Stricter | Design: state it, so that the harness's session names comply |
| 11 `ledger signer` with no name refused | Safe | Same | None |
| 12 No ML-DSA-87 head check and no step 8 in `chain` | Acceptable for this crate only. Design 10.5 and the plan ("fails if any check cannot run, ML-DSA-87 included") require the offline verifier to do both. `check_export` returning `Ok` is not step 5 passed. | Looser than 10.5 if `check_export` is ever used alone | Rename it, or return a distinct "Ed25519 part of step 5 only" status. The design should name the verifier and its ML-DSA-87 implementation as the component that performs step 5 in full and step 8 |
| 13 Prefix check as JSON value equality | Safe; member order inside an event is not part of any hash, and values (including the unhashed `timestamp`) are compared | Slightly looser than byte equality | Design: say "JSON value equality" |
| 14 Bad record values written as `""` | Unreachable today; silent if ever reached (m-3) | n/a | Use a sentinel plus a test |
| 15 Module `gate` | Fine | n/a | None |

---

## Mutation table

Each mutation was applied alone to the scratch worktree and the full suite was run (minus the 1 M-case JSON fuzz
test). "Killed (review)" means it survived the author's 94 tests and my added test kills it.

| Id | Mutation | Result |
|---|---|---|
| V1 | check 8: `verify_strict` to `verify` | Survived; killed (review) |
| V2 | check 11: nonce form not checked | Survived; killed (review) |
| V3 | check 18: one ledger of grace | Killed |
| V4 | check 20: one second of grace | Killed |
| V5 | check 11: `max_ledger_index` truncated to u32 | Killed |
| V6 | check 10: missing `kid` accepted | Killed |
| P1 | rate: tick exactly window old not counted | Killed |
| P2 | allow: duplicate pushed again | Survived; killed (review) |
| P3 | rate: allows rate + 1 | Killed |
| N1 | global table limit 64 to 65 | Killed |
| N2 | used nonce recorded as expired | Killed |
| N3 | owner check removed | Killed |
| N4 | repeat of a spent nonce not refused | Killed |
| N5 | sweep removed | Killed |
| R1 | body: nonce and verdict_sha256 swapped | Killed |
| R2 | `plain()` filter removed | Survived; killed (review) |
| R3 | head count = seq | Killed |
| R4 | export ring 1,023 | Killed |
| G1 | signer change keeps pending nonces | Survived; killed (review) |
| G2 | arm C rate slot taken before insert | Survived; killed (review) |
| G3 | `sign()`: own-account comparison removed | Survived; unreachable through the public API (defensive) |
| G4 | close keeps pending nonces | Survived; equivalent (the closed flag gates every later call) |
| G5 | sweep removed from 69 | Survived; nearly equivalent (`take` checks age; only `pending_count` differs until the next 68) |
| G6 | blob length check 182 loosened to at most 256 | Survived; unreachable (`Payment::sign` always gives 182) |
| G7 | arm B no longer refused at check 4 | Killed |
| A1 | `PresentIn`: `jcs_len` not tied to total length | Killed |
| T1 | 31-day months Jan to Oct as 30 days | Survived; killed (review) |
| C1 | chain step 4 link check removed | Survived (m-5) |
| C2 | chain genesis `prev` zeros not checked | Survived (m-5) |
| C3 | chain `head_seq` not checked | Survived (m-5) |

Tests that assert too little: the round-trip loop in `tests/records.rs:191-197` (M-3); the comment-versus-behaviour
mismatch in `tests/gate.rs:1096-1104` (m-1). The per-reason tests use `assert_reason`, which checks the exact reason,
the status, the record's `reason_code` and `local_decision`, `check_record_line` and the `Out` round trip. That is
good practice.

---

## Checked and found sound

- **68 path, line by line** (`gate.rs:477-607`): order matches 7.1 exactly. Every refusal returns before any state
  change. The rate is recorded only after `sign` succeeds (B) or `insert` succeeds (C). The RNG closure is called
  once, after `check_room`. The `Payment` is built from kernel values (account, key, flags 0, no NetworkID) plus the
  five agent fields, and the hash is taken over `signing_bytes_unchecked` of that same struct.
- **69 path** (`gate.rs:614-712`): order matches checks 1 to 22. The nonce is consumed only at check 5, and only by
  its owner. Check 6 re-reads the live policy. Every verdict field is read from the verified bytes only. The expected
  values come from the stored entry, never from the input. The signed transaction is the stored `Payment`.
- **Hash binding**: in `x_payment_hash_is_hash_of_signed_message`, the 120 signing bytes rebuilt from the returned
  blob hash to `Out.payment_hash` and to the hash issued at request, and the blob's signature verifies (strict) under
  the boot key over those bytes.
- **Arm, signer, policy and closing**: arm and signer changes clear pending entries; a policy change is re-checked; a
  rate change clears the ring; a closed gate writes nothing.
- **Pid binding**: kernel pids are monotonic (`src/process/mod.rs:977-990`), so no reuse; `NONCE_NOT_OWNED` leaves
  the entry pending and leaks no hash in `Out` or in the record.
- **Subject**: `None` always fails; the comparison is byte-exact.
- **Verdict parsing**:
  - The Ed25519 check is over exactly the `jcs_len` bytes that are then parsed.
  - Duplicate keys are refused after unescaping, so `"kid"` and `"k\u0069d"` collide.
  - Unknown members are ignored, as 6.2's notes require.
  - Hash and nonce must be lowercase hex and are compared as lowercase hex.
  - `max_ledger_index` is range-checked to `0..=2^32-1`, and negative values are refused.
  - The ledger-bound direction is right (`LLS <= max`; equality allowed and tested).
  - Expiry: `now <= floor(expires_at)`.
  - `expires_at` form: exactly 20 or 24 characters, years 2000 to 2099, calendar date validated, no `+`, `t`, `z` or
    other fraction lengths.
  - The civil-time arithmetic cannot overflow for any `u64` (`format_rtc_utc(u64::MAX)` runs in a debug build).
- **JSON reader**: recursion bounded at 8, every loop advances, both passes allocate a counted, bounded amount, and
  the duplicate check is O(64²) per object. The author's 1 M-case fuzz test passes in the full suite.
- **Real data**:
  - All 7 sample replies and all 52 dry-run-4 replies give the designed outcome (25 `SIGNED`, 20 `VERDICT_DENY`,
    7 `VERDICT_MALFORMED`).
  - Every reply fails under the stand-in key.
  - `verdict_sha256` equals `proof.jcs_sha256`.
  - The vendored copies in `vectors/relictek/` are byte-identical to the files in `lg-handoff` and `Downloads`.
- **Records**: the 14 members are in table order; the escape of `process_name` follows 8.2; the 84-character
  verifier procedure works; `prev_sha256` links; seq 0 has 64 zeros. The head message starts with `F`, while every
  XRPL signing message starts with `STX\0`, and the head is signed with `ed25519-dalek` directly.
- **`chain` against the real export**:
  - Steps 1 to 5 pass.
  - The genesis entry is pinned to `912161fb…75b8` and is neither skipped nor recomputed.
  - Each event's member set is exact.
  - Head: JCS equality, `jcs_sha256`, `kid` and `pqc_kid`.
  - Step 7 holds on the dry-run verdicts.
- **ABI**:
  - Every offset of `RequestIn`, `PresentIn`, `Out` and `InfoOut` matches 4.3.
  - All fields are little-endian and decoded without alignment assumptions.
  - Reserved bytes are written as zero.
  - `RequestIn`: length exactly 80, version 1, flags 0, and zero bytes after the address terminator.
  - `PresentIn`: length 16, or 85 to 4,180 with `jcs_len` in 1..=4096 and `84 + jcs_len == len`.
- **Panics**: no `#[allow]` escape outside `#[cfg(test)]`; clippy is clean with the deny list.

## Not verified

- The kernel side: the handlers, the copy-once rule, capability resolution, the subject table, COM2 printing, and
  `copy_to_user` failure after a signature. I did not build the kernel.
- The `x86_64-unknown-none` library build. CI does it; I did not run it.
- ML-DSA-87 and step 8 of 10.5 (left to the verifier); the stand-in signer and the relay.
- Behaviour under a skewed CMOS clock (host-controlled, out of scope); key-dependent timing (out of scope).
- Interrupt-off latency of a 4,096-byte presentation (one Ed25519 verification plus two linear parser passes).
  Reasoned to be small, but not measured.
