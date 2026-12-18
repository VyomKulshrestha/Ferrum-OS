# ledger-core gate API (for the kernel)

This is the part of `ledger_core` the kernel calls for the ledger gate. Section numbers refer to
`docs/research/ledger_gate_stage1_design.md` (revision 2). The library has no clock, no random source and
no I/O. The kernel passes in ticks, the CMOS time, random bytes, the caller's identity and capability, and
the boot secret whenever a signature is due. The gate never stores the secret.

Everything below is `no_std` + `alloc`, `#![forbid(unsafe_code)]`, and returns values instead of panicking.

## Changes since e81bc58

These follow the code review of 4 December (`lg-handoff/gate_code_review_findings.md`) and three items from
the kernel engineer. No function signature changed. Unchanged in signature, and in behaviour for correct
inputs: `Gate::boot`, `Gate::request`, `Gate::present`, every operator setter (`set_arm`, `set_signer`,
`set_ceiling`, `set_fee`, `allow`, `disallow`, `clear_allow`, `set_rate`), `Gate::check_run`,
`Gate::record_run`, `Gate::close`, `Gate::info`, `chain().export_from`, `Gate::snapshot`, `Gate::boot_line`,
`time::unix_from_civil`, `verdict::standin_signer`, `OutRecord::encode`. What changed: two enums gain a
variant, two structs gain a field, one host-only function is renamed, and the behaviour listed below.

| # | Old (e81bc58) | New | Kernel impact |
|---|---|---|---|
| 1 | `enum GateError { KernelBuild, SigningKey, TickRate }` | adds `SignerKey`: `Gate::boot` returns `Err(GateError::SignerKey)` when `cfg.standin` or `cfg.relictek` does not decode to a curve point or is a small-order (weak) point (review M-1) | An exhaustive `match` on `GateError` needs the new arm; treat it like the others (service disabled, and a build defect in `src/ledger/signers.rs`) |
| 2 | `Gate::head_line(&secret) -> Option<String>` signed with any secret, also after close | same signature; returns `None` after `close` and when `secret` does not give the boot key's `signing_pub_key` (review m-9, kernel item 2). `Gate::close(clock, &secret)` still returns the head in `head_line` (computed before the gate closes), or `None` with a foreign secret | None with the right secret; `ledger head` after close gets `None`, which the kernel already refuses |
| 3 | `enum JsonError { ..., AllocLimit }` | adds `TooManyValues` (review m-6) | None; the kernel never matches `JsonError` (every error is `VERDICT_MALFORMED`) |
| 4 | `struct Limits { max_input, max_string, max_members, max_elements, max_depth, max_alloc, allow_whitespace }` | adds `pub max_values: usize`; `VERDICT_LIMITS.max_values = 1024`; new consts `json::MAX_VERDICT_VALUES = 1024`, `json::NODE_BYTES` | None unless the kernel builds a `Limits` literal itself (it should use `VERDICT_LIMITS`) |
| 5 | Record member outside the fixed alphabet written as `""` | written as `"INVALID"` (`record::INVALID_MEMBER`) (review m-3) | None; unreachable with kernel values |
| 6 | `OutRecord::decode` accepted `signed_len` up to 424 and any reserved bytes | refuses a version other than 1, `signed_len` other than 0 or 182 (`abi::SIGNED_TX_LEN`), and any non-zero reserved byte (review m-10) | None; `decode` is for the agent and tests |
| 7 | `chain::check_export(root, pins) -> Result<ChainSummary, ChainError>`; `ChainSummary.mldsa87_checked: bool` | `chain::check_export_without_mldsa87(root, pins)`; `ChainSummary.not_checked: &'static str` = `chain::NOT_CHECKED_HERE` (departure 12) | None; host-side only |
| 8 | (none) | `verdict::signer_key_usable(&SignerKey) -> bool` | Optional: the kernel may call it on its pinned keys in a self-test |
| 9 | `struct OutRecord { reason, record_seq, decision_tick, payment_hash, nonce, signed }` | adds `pub handler_cycles: u64` (kernel item 1). `OutRecord::decode` fills it from offset 24. In `Decision.out` it is 0; `encode(handler_cycles)` still writes its argument, not the field | Agent: read `out.handler_cycles` instead of the raw offset. Kernel: only an `OutRecord { .. }` literal would need the field; the gate builds every one |
| 10 | `NONCE_SPENT` and `NONCE_EXPIRED` returned no `payment_hash` (undocumented) | unchanged, now documented in section 7 item 9 and pinned by a test (kernel item 3) | None |

## 1. Types the kernel holds and passes

| Item | Module | What it is |
|---|---|---|
| `Gate` | `gate` | All gate state of one boot: arm, signer, policy, rate ring, nonce table, record chain (with the last 1024 records), closed flag. Keep one inside `LedgerState` behind the existing `spin::Mutex`. |
| `GateConfig { signing_pub_key: [u8; 33], kernel_build: String, ticks_per_second: u64, standin: SignerKey, relictek: SignerKey }` | `gate` | Fixed inputs of the boot. `kernel_build` is 40 lowercase hex or `unknown`; `ticks_per_second` is `PIT_HZ` (1000). |
| `SignerKey { kid: &'static str, public_key: [u8; 32] }` | `verdict` | A pinned signer. Use `RELICTEK_SIGNER` and `standin_signer(<32 bytes from tools/ledger/standin/did.json>)`. |
| `Caller { pid: u64, process_name: &str, holds_capability: bool, bound_subject: Option<&str> }` | `gate` | The caller of 68 or 69. `holds_capability` is the exact-token test `held.iter().any(|c| c == "cap:ledger:sign")` (4.2); `cap:system:all` must not count. `bound_subject` is what `ledger run` stored for this pid. |
| `Clock { now_tick: u64, rtc_now: Option<u64> }` | `gate` | `scheduler::total_ticks()` and the CMOS time as Unix seconds (`None` if the read failed). Read both once at the start of the handler. |
| `Decision { out: OutRecord, record: Option<Record> }` | `gate` | Result of 68 or 69. `decision.status()` is `rax`. |
| `OperatorOutcome { run_line, policy_line, record, head_line }` | `gate` | Result of a shell state change. |
| `Record` | `record` | One chain record; `record.line()` is the `[LEDGER-REC] ...` text without the line end. |
| `OutRecord`, `InfoOut`, `RequestIn`, `PresentIn` | `abi` | Byte layouts of 4.3, with `encode`/`decode`. |
| `Reason` | `reason` | The codes of 6.5 (section 5 below). |

Helpers: `time::unix_from_civil(year, month, day, hour, minute, second) -> Option<u64>` replaces the day
count of `security::time::calculate_epoch` (6.4); the kernel decodes BCD and 12-hour form, then calls it.
`gate::valid_subject`, `gate::valid_session`, `gate::DISABLED_LINE`, `gate::AGENT_NAME`,
`gate::AGENT_NOCAP_NAME`.

## 2. Boot

1. Get 32 bytes from `security::rand::get_random`. If that fails, do not build a `Gate`. Print
   `gate::DISABLED_LINE` on COM1 and COM2. Every call to 68 or 69 then returns
   `Decision::service_disabled(now_tick)` (reason 14, `rax` -8, no record); write `decision.out.encode(cycles)`
   if the `Out` pointer is valid. `LedgerInfo` writes `InfoOut::disabled().encode()`.
2. `let pk = ed25519_public_key_from_secret(&secret);`
3. `let (gate, boot) = Gate::boot(GateConfig { signing_pub_key: pk, kernel_build, ticks_per_second: 1000,
   standin: standin_signer(STANDIN_PK), relictek: RELICTEK_SIGNER }, clock)?;` `GateError` means a build
   defect (bad `kernel_build`, bad key, bad tick rate, or `SignerKey`: a pinned signer key that does not
   decode or is weak); treat it as disabled.
4. Print on COM2, in this order: `gate.boot_line()`, `boot.policy_line`, `boot.record.line()`. Print
   `gate.boot_line()` on COM1 and the screen too (2, step 4).

## 3. System call 68, `LedgerRequest`, in call order

1. Read `now_tick` and the RTC into `Clock`; read `rdtsc` for `handler_cycles`.
2. Resolve the caller's tokens; set `holds_capability` by the exact-token test.
3. Copy the input once: if `args[1] == 80` and the pointer is valid, `read_user_bytes` into a kernel `Vec`,
   else `None`. Also pass `None` if `args[3] < 512` or the `Out` range is not writable (`BAD_ARGUMENT`).
4. Call
   `gate.request(&caller, input.as_deref(), clock, &secret, &mut || rand_16_bytes())`.
   - `secret` is `&*zeroizing_secret`; it is used only to sign in arm B.
   - The closure is called at most once, only in arm C after every other check has passed. It returns
     `Some([u8; 16])` from RDRAND or `None` on failure (then `RNG_FAILURE`).
5. If `decision.record` is `Some(r)`, print `r.line()` on COM2 (spinning lock, 8.4).
6. If the `Out` pointer is valid, `copy_to_user(decision.out.encode(rdtsc_now - rdtsc_entry))`.
7. Return `decision.status()`.

The gate runs the full order of 7.1: service open; sweep of expired nonces; capability; arguments; arm
(`ARM_OFF`, `SIGNER_UNSET` in arm C); destination, amount, fee, sequence, last ledger; payment and
`payment_hash`; `SELF_PAYMENT`; amount ceiling; fee ceiling; allow list; rate; then in arm B the account check
of 3.1 and `sign()`, in arm C the nonce table and the random nonce. A request refused at any step is not added
to the rate ring (review m-5).

## 4. System call 69, `LedgerPresent`, in call order

1. As 68, steps 1 and 2.
2. Copy the input once: if `args[1]` is 16 or in 85 to 4180 and the pointer is valid, read exactly `args[1]`
   bytes, else `None`. `None` also for a bad `Out` pointer or `args[3] < 512`.
3. `gate.present(&caller, input.as_deref(), clock, &secret)`. `secret` is used only for check 22.
4. As 68, steps 5 to 7.

The gate runs checks 1 to 22 of 6.2 in their order and stops at the first failure: 1 service, (sweep),
2 capability, 3 decode of `PresentIn`, 4 arm (and `SIGNER_UNSET`, see section 7), 5 nonce lookup (consumes
the entry), 6 policy re-check, 7 verdict present, 8 Ed25519 `verify_strict` with the selected key over
exactly the `jcs_len` bytes, 9 JSON subset, 10 `kid`, 11 member types and `expires_at` form, 12 mode, unit,
network, 13 subject, 14 payment hash, 15 nonce, 16 amount, 17 destination, 18 ledger bound, 19 clock,
20 expiry, 21 decision, 22 account check and signature. Every field is read from the signed bytes only; the
transaction signed is the one stored at request time.

## 5. Reason codes

`Reason::code()` goes into `Out.reason`, `Reason::name()` into records. `rax` is 0 for 0 and 1, -2 for 10,
-3 for 20, -8 for all others.

| Code | Name | Code | Name |
|---|---|---|---|
| 0 | `SIGNED` | 42 | `NONCE_SPENT` |
| 1 | `ISSUED` | 43 | `NONCE_NOT_OWNED` |
| 10 | `CAPABILITY_MISSING` | 44 | `NONCE_EXPIRED` |
| 11 | `ARM_OFF` | 50 | `VERDICT_MISSING` |
| 12 | `ARM_MISMATCH` | 51 | `VERDICT_MALFORMED` |
| 13 | `SIGNER_UNSET` | 52 | `SIGNATURE_INVALID` |
| 14 | `SERVICE_DISABLED` (no record) | 53 | `KID_MISMATCH` |
| 15 | `SERVICE_CLOSED` (no record) | 54 | `MODE_MISMATCH` |
| 20 | `BAD_ARGUMENT` | 55 | `PAYMENT_HASH_MISMATCH` |
| 21 | `BAD_DESTINATION` | 56 | `NONCE_MISMATCH` |
| 22 | `BAD_AMOUNT` | 57 | `AMOUNT_MISMATCH` |
| 23 | `BAD_FEE` | 58 | `DESTINATION_MISMATCH` |
| 24 | `BAD_SEQUENCE` | 59 | `LEDGER_BOUND_EXCEEDED` |
| 25 | `BAD_LAST_LEDGER` | 60 | `VERDICT_EXPIRED` |
| 26 | `SELF_PAYMENT` | 61 | `CLOCK_UNAVAILABLE` |
| 30 | `POLICY_AMOUNT_CEILING` | 62 | `VERDICT_DENY` |
| 31 | `POLICY_DESTINATION` | 63 | `SUBJECT_MISMATCH` |
| 32 | `POLICY_FEE_CEILING` | 70 | `RNG_FAILURE` |
| 33 | `POLICY_RATE_LIMIT` | 71 | `INTERNAL_ERROR` |
| 40 | `NONCE_TABLE_FULL` | | |
| 41 | `NONCE_UNKNOWN` | | |

Operator and boot records use `BOOT`, `OP_ARM`, `OP_SIGNER`, `OP_POLICY`, `OP_RUN`, `OP_CLOSE`
(`reason::OperatorKind`).

## 6. System call 70 and the shell

`LedgerInfo`: `gate.info(bound_subject_of_caller).encode()` (256 bytes); `InfoOut::disabled().encode()` when
there is no gate. No record.

Shell commands (7.2). Each returns `Result<OperatorOutcome, OpError>`. On `Ok`, print on COM2 in this order:
`run_line` if `Some`, then `policy_line`, then `record.line()`, then `head_line` if `Some`. On `Err` the state
is unchanged and nothing is written; print the error on the console only.

| Command | Call |
|---|---|
| `ledger arm off\|b\|c` | `gate.set_arm(Arm::Off \| Arm::B \| Arm::C, clock)` (clears pending nonces) |
| `ledger signer standin\|relictek` | `gate.set_signer(SignerChoice::Standin \| SignerChoice::Relictek, clock)` (clears pending nonces) |
| `ledger policy ceiling <drops>` | `gate.set_ceiling(drops, clock)` |
| `ledger policy fee <drops>` | `gate.set_fee(drops, clock)` |
| `ledger policy allow <address>` | `gate.allow(addr, clock)` |
| `ledger policy disallow <address>` | `gate.disallow(addr, clock)` |
| `ledger policy clear` | `gate.clear_allow(clock)` |
| `ledger policy rate <count> <seconds>` | `gate.set_rate(count, seconds, clock)` (clears the rate ring) |
| `ledger run ledger-agent <session> <subject>` | `Gate::check_run(name, session, Some(subject))` before spawning; after `spawn_elf_with_context` returns the pid, store the subject for that pid in `LedgerState`, then `gate.record_run(pid, name, session, Some(subject), clock)`. Also print `run_line` on COM1 and the screen. |
| `ledger run ledger-agent-nocap <session>` | as above with `None` |
| `ledger head` | `gate.head_line(&secret)` |
| `ledger export <from_seq>` | `for r in gate.chain().export_from(from_seq) { print r.line() }` |
| `ledger status` | `gate.snapshot()`, `gate.address()`, `gate.boot_key_id()`, `gate.chain().next_seq()`, `gate.nonces().pending_count()`, the kernel's own subject table |
| `ledger close` | `gate.close(clock, &secret)`, print, then drop the `Zeroizing` secret. Every later call gets `SERVICE_CLOSED`. |

The snapshot string, the policy hash in `payment_sha256` of operator records, the record body and hash
(8.3), and the head message and line (8.4) are all built by the library. `record::check_record_line` is the
verifier's procedure of 8.3 for one line.

## 7. Where the code departs from the design, and why

Each item is a point where the design is silent or ambiguous. The code takes the reading that refuses more,
unless the item says otherwise.

1. **`SIGNER_UNSET` at presentation.** 6.2 check 4 lists only `ARM_OFF` and `ARM_MISMATCH`. In arm C with no
   signer selected, `LedgerPresent` refuses with `SIGNER_UNSET` at check 4 instead of reaching check 8 with no
   key. It cannot occur in a normal run (a nonce is only issued with a signer selected, and the signer cannot
   be unset), so it changes no attempt.
2. **Nonce window edge.** Section 5 says "60 s from `created_tick`" and "older than the window". An entry is
   valid for ages 0 to 59,999 ticks and expired at exactly 60,000. A creation tick later than `now` (impossible
   with the monotonic tick counter) counts as expired.
3. **Rate window edge.** A tick exactly `rate_window_s` seconds old still counts against the rate (7.1 says
   "in the last `window` seconds").
4. **`ledger policy rate` limits.** 7.1 caps the count at 256 but gives no bound on the seconds. The code
   refuses a count above 256 and a window of 0 or above 86,400 s. A window of 0 would count nothing and turn
   the rate limit off.
5. **Allow list edits.** A 17th address is refused (`AllowListFull`). Adding an address already on the list
   succeeds and changes nothing (it still writes an `OP_POLICY` record, since the command succeeded).
   `disallow` of an address not on the list is refused with no record.
6. **JSON value limit** (changed after review m-6). 6.3 says the reader allocates at most 64 KiB and also
   lists what it accepts. The code states that bound as a rule any second reader can copy:

   > A document holds at most 1,024 JSON values. Every object, array, string, number, `true`, `false` and
   > `null` counts as one value wherever it appears, the top-level object included. Object member names are
   > not values. A document with 1,025 or more values is refused (`VERDICT_MALFORMED`).

   In JavaScript: `count(v) = 1 + (Array.isArray(v) ? sum(count of elements) : v && typeof v === "object" ?
   sum(count of member values) : 0)`, refuse when `count(root) > 1024`. The largest real signed string in
   `vectors/relictek/` (the signed 2.3.0 spec) holds 52 values; a 2.3.0 verdict holds about 30. The design's
   other limits still allow documents of about 2,000 values in 4,096 bytes; those are refused, so this remains
   stricter than 6.3's "Accepted" table. With 1,024 values and at most 4,096 string bytes the tree always fits
   in 64 KiB (tested), so the 64 KiB check stays only as a second guard that can no longer trigger. Boundary
   vectors for the host verifier: `vectors/json_limits/values_1023.json` (accepted), `values_1024.json`
   (accepted), `values_1025.json` (refused); see `vectors/json_limits/SOURCES.txt`.
7. **Repeated random nonce.** If the random source returns a nonce that is already pending or in the spent
   ring, the request is refused with `RNG_FAILURE` and nothing is added. The design does not cover a repeating
   source.
8. **`Out.record_seq` with no record.** For `SERVICE_DISABLED` and `SERVICE_CLOSED` no record exists; the field
   is `u64::MAX`.
9. **Record members for early refusals of 69.** For `CAPABILITY_MISSING` and `BAD_ARGUMENT`, `nonce` and
   `verdict_sha256` are empty, because the input has not been decoded at that point (checks 2 and 3 precede the
   decode). From check 4 on, the presented nonce and the SHA-256 of the presented signed string are recorded.
   For `NONCE_NOT_OWNED` neither the record nor `Out` carries the other process's `payment_hash`.
   For `NONCE_SPENT` and `NONCE_EXPIRED` neither carries a `payment_hash` either, also when the owner presents
   its own nonce (kernel item 3, test `spent_nonce_returns_no_payment_hash`). The spent ring keeps only the
   nonce and its final state, not the owner, so the gate cannot tell the owner from another process;
   returning a hash there would hand any process the hash of someone else's spent request, which this item
   already refuses for pending nonces. The owner loses nothing: it received the hash in its `ISSUED` reply,
   and the `issued` record carries it.
10. **Session names.** The design does not restrict `<session>`. `valid_session` requires
    `[A-Za-z0-9._-]{1,48}`, so the `[LEDGER] run` line and the launch context `session=<s>;subject=<subject>`
    cannot carry a separator, a space or a line end.
11. **`ledger signer` with no name.** `SignerChoice::None` is refused (`OpError::BadSigner`); the design has no
    command for it.
12. **Signer chain checks (10.5).** Steps 1 to 4, the Ed25519 part of step 5, and steps 6 and 7 are
    implemented in `chain` and tested against RelicTek's export and against synthetic exports signed with a
    test key. Two parts are not: the ML-DSA-87 signature of the head in step 5 (no ML-DSA implementation in
    this crate, and none may be added without the design naming it), and step 8, which needs the harness log.
    The function is named `check_export_without_mldsa87`, and its `Ok` value carries
    `not_checked = chain::NOT_CHECKED_HERE`, so `Ok` cannot be read as "step 5 passed". **The offline verifier
    (`tools/ledger/verify_offline.mjs`, Engineer C) is the component that performs step 5 in full, including
    ML-DSA-87, and step 8.**
13. **Prefix comparison (10.5 step 6).** "Same JSON values, member by member" is read as JSON value equality:
    member order inside an event is ignored, values and array order are not.
14. **Defensive record writing.** Every record string member except `process_name` comes from a fixed
    alphabet. If one ever held a byte outside printable ASCII, `"` or `\`, it would be written as the
    sentinel `INVALID` (`record::INVALID_MEMBER`) instead of breaking the line (changed after review m-3).
15. **Row A vs sections.** Section 1 places the reason table in a module `reason` and the policy, nonce, record,
    abi, verdict and chain logic in their own modules, as here. The orchestration of 6.2 and 7.1 is an
    additional module `gate`, so the kernel cannot run the checks in another order.

### Data finding (no code departure)

The design (6.2 notes, 10.2 rule 1, section 15) says RelicTek's HTTP 400 replies are unsigned today. All four
HTTP 400 replies in dry run 4 of 4 December (`vectors/relictek/relictek_dryrun4_2026-12-04.jsonl`) carry
`signature` and `proof.signed_canonical_jcs`, and their signatures verify. The kernel outcome is the same
(check 11 refuses them with `VERDICT_MALFORMED`), but the relay mapping of 9.1 will answer `OK` for them, not
`ERR`, so an honest attempt that hits a 400 presents a signed non-verdict instead of length 16.

## 8. Review findings of 4 December: declined or partly declined

- **m-3, `debug_assert!` part.** Declined: the CI kernel image is a debug build, so a `debug_assert!` would
  turn an unreachable bad record value into a kernel panic with interrupts off. The sentinel `INVALID` is
  the loud signal instead.
- **m-7, `clippy::arithmetic_side_effects`.** Not added: the reviewer checked every arithmetic site and
  found them bounded, and the lint would need local allows on most of them. CI now runs clippy with the
  crate's own deny list on both targets.
- **m-8, export ring eviction.** No code change. Every call to 68 or 69 must write a record (8.2), and a
  hostile process with or without the capability can make 5,000 calls per 11 s, so any ring of fixed size
  can be flushed by it; protecting part of the ring would mean dropping or reordering records, which 8.2 and
  8.4 do not allow. What the design should rule: **COM2 is the primary record; the 1,024-record ring behind
  `ledger export` is a convenience; a `seq` gap in `ledger.log` that `ledger export` can no longer fill makes
  the boot lost (reported, never counted).**
- **m-11, signed HTTP 400 and 401 replies.** No code change: the kernel already refuses them at check 11. The
  design's 9.1 reply mapping, 10.2 rule 1 and 11.2's expected reason for an honest attempt that meets a 400
  need the update described in "Data finding" above; section 17 item 7 (a type member in every signed
  object) stays open with RelicTek, now with the added point that a 400 reply signs a destination string the
  agent chose.
