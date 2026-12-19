# Order gate, engineer A: notes on design section 1

Branch `og/gate-core`, from `order-gate` at `aba528a`, 18 December 2026. Each point is a place where section 1 of
`order_gate_design.md` did not fit the code as written, with the option taken. In every case the more conservative
option was chosen: XRPL bytes, public paths and tests stay exactly as they were, and the `gate-core` surface stays small.

1. **Record prefix lives on `RecordBody`, not only on `ActionType`.** The ledger tests call `rec.line()` on a
   `Record` with no argument. Once `Record` is `gate_core::chain::Sealed<RecordFields>`, `line()` must find the prefix
   from the record type itself. Taken: `RecordBody` has `const REC_PREFIX`; `ActionType::REC_PREFIX` stays, with the
   default `<Self::Record as RecordBody>::REC_PREFIX`, so an action type cannot declare a different one by accident.
   Alternative not taken: parameterise `Chain` and `Sealed` over the action type (more generic bounds everywhere).

2. **Nonce table entry trait.** Design 1.4 point 3 says: if a test names `PendingEntry`'s fields, keep `PendingEntry`
   concrete. `tests/nonce.rs` builds `PendingEntry { .. }` literally, so it stays a concrete struct in `ledger-core`.
   The generic table therefore needs the entry's nonce, pid and creation tick, not `action_sha256` (which the table
   never reads). Taken: `gate_core::nonce::Pending { nonce(), pid(), created_tick() }`; the design's `PendingPayload`
   with `action_sha256()` is not built. The order gate has no two-step path, so nothing else uses this trait.

3. **Nonce errors.** The generic table cannot return the XRPL `Reason`. Taken: `gate_core::nonce::NonceError`
   (`TableFull`, `Repeated`, `Unknown`, `Spent`, `NotOwned`, `Expired`), and `ledger_core::nonce::NonceTable` is a
   thin newtype over `gate_core::nonce::NonceTable<PendingEntry>` with the same methods and signatures, mapping the
   errors to `NONCE_TABLE_FULL`, `RNG_FAILURE`, `NONCE_UNKNOWN`, `NONCE_SPENT`, `NONCE_NOT_OWNED`, `NONCE_EXPIRED`.
   A plain type alias (design 1.4 point 3) would have changed the return type of `insert`, `take` and `check_room`.

4. **`decode_hex` error type.** `ledger_core::decode_hex` returns `Result<_, ledger_core::Error>` and a test compares
   with `Err(Error::Hex)`. A straight re-export would change the signature. Taken: `gate_core::hex::decode_hex`
   returns `HexError`; `ledger-core` keeps a three-line wrapper with its old signature. The encoders are re-exported.

5. **`status`, `service`, `cap`.** Built as one private module `action.rs` and exposed at the design's paths
   (`gate_core::status`, `gate_core::service::Service`, `gate_core::cap::holds_exact`). `Service` replaces the
   `closed: bool` field in `ledger_core::gate::Gate`; `closed_decision` stays in `gate.rs` because it builds the XRPL
   `Decision`. `holds_exact` is built and tested but the kernel's `holds_ledger_token` (`src/syscall/ledger.rs`) was
   not switched to it: the brief keeps kernel call sites unchanged, and the switch belongs with engineer E's kernel
   integration.

6. **What stayed in `ledger-core/src/record.rs`.** `escape_process_name`, `plain`/`INVALID_MEMBER` and the 14-member
   `body()` are part of the XRPL record schema (section 1.3), so they stay. The order record (9.2) may want the same
   escaping; if so, moving `escape_process_name` into `gate-core` later is a pure move.

7. **`RateWindow` cap.** `gate_core::rate::TickWindow` holds at most `MAX_TICKS = 256`; `ledger-core` keeps
   `MAX_RATE: u32 = 256` and a compile-time assertion that the two are equal.

8. **`RoundCounter` (5.4).** Built in `gate_core::rate` because the 1.2 table puts it there: `advance(round)` resets
   both counters on a newer round, keeps them on the same round, and returns `false` without change on an older one.
   Counting and limits are left to the order core.

9. **Base64 (3.4).** `gate_core::b64::{encode_std, pct_b64}` added and tested against RFC 4648 section 10 vectors.
   The existing base64url decoder is unchanged.

10. **Tests added, none edited.** `userland/ledger-core/tests/golden.rs` (made before any code moved, commit
    `cefe9c4`) pins a 185-line transcript of XRPL bytes (`tests/golden/xrpl_transcript.txt`, SHA-256
    `e6d0224d...0a3d`); `tests/action_type.rs` checks the `XrplPayment` constants and the `ReasonCode` impl;
    `userland/gate-core/tests/core.rs` covers the generic pieces. The design's acceptance item 1.4.4 asks for the
    kernel `ledger-paths` self-test lines as a golden file; those lines carry a per-boot random key, the build commit
    and ticks, so they are not byte-comparable between boots. The host golden test pins the same record code with
    fixed inputs instead, and `verify_ledger_kernel` checks the kernel's lines before and after.
