# Order gate, engineer B: notes on the order core

Branch `og/order-core`, from `og/gate-core` at `0076d12`, 18 December 2026. Written against design revision 3
(`6df2ab9`); revision 3 changed nothing in B's sections (the cancel-all round R + 3 is chosen by the harness and E;
the core signs whatever accepted round it is given). Crate: `userland/order-core` (no_std + alloc,
`forbid(unsafe_code)`, the gate core's clippy denies).

## Public interface

| File | Items |
|---|---|
| `src/lib.rs` | `OrderAction` (implements `gate_core::ActionType`: `[ORDER-REC] `, `[ORDER-POLICY] `, `[ORDER-HEAD] `, `FERRUM-ORDER-HEAD-V1`), `TOKEN_SIGN`, `TOKEN_TIGHTEN`, `SIGNED_PREFIX` |
| `src/reason.rs` | `Reason` (table 2.6, implements `ReasonCode`; `ALL`, `from_code`), `OpName` (operator and boot record names) |
| `src/abi.rs` | `RawOrderIn::{parse, to_bytes}`, `decode_order_in`, `Request`, `NewOrder`, `CancelOrder`, `Side`, `OrderType`, `Tif`, `Limits::{decode, encode, all_le, min, in_range, kv}`, `OrderOut::encode`, `InfoOut::encode`, `SpawnIn::{decode, encode}`, `encode_spawn_out`, `TightenIn::{decode, encode}`, `encode_tighten_out`, length constants |
| `src/num.rs` | `Symbol`, `Filters`, `BTCUSDT_FILTERS`, `fmt_fixed`, `push_fixed`, `notional`, `in_collar`, `round_start_ms`, `MIN_NOTIONAL_UNITS` |
| `src/payload.rs` | `client_order_id`, `Query` (generic ordered builder), `new_order_payload`, `cancel_payload`, `cancel_all_payload`, `account_payload`, `sign` (Ed25519 + `verify_strict` self-check, returns `Signed`), `signed_line`, `boot_key_id`, `spki_b64`, `public_key`, `Method`, `Path` |
| `src/record.rs` | `OrderRecord` (30 members, implements `RecordBody`), `RecordCtx`, `snapshot`, `snapshot_sha256_hex`, `exposure`, `escape_process_name`, `detail_ok` |
| `src/book.rs` | `Book` (all state of one boot), `Clock` trait + `TimeAccepted` + `ClockError`, `Decision`, `SessionParams`, `check_session_params`, `SpawnPlan`, `OpError`, `grant_detail`, `tighten_detail` |

`Book` methods: `sign_call` (71), `spawn_check` / `spawn_commit` / `spawn_failed` (73, three parts as 6.2),
`tighten_call` (74), `info` (72), `note_round`, `grant_insert`, `root_grant`, `grants_mark_dead`, `subtree_of`,
`bind_caution`, `session_open`, `session_close`, `session_reenable`, `set_allowed`, `cancel_all`, `account_check`,
`operator_record`, `snapshot`, `exposure`, `effective_limits`.

## What engineer E must know

1. **Step 9 is E's.** `sign_call` takes `&mut dyn Clock`; E implements `accept(round, sig)` as: free-heap check
   (RESOURCE_LOW), `verify_on_stack` or the cache, then the time source's `accept`. The core calls it at most once
   per call and only after steps 1 to 8 pass, maps `ClockError` to the reason, and checks `round_start_ms` against
   its own formula (INTERNAL_ERROR on a mismatch).
2. **Round counters.** The book keeps its own `RoundCounter` that must follow the time source's mark. For every beacon
   accepted outside call 71 (`order beacon`, `order kill`, `order cancel-all`), E calls `book.note_round(round)`.
3. **Records.** Every `Decision` with `record: Some(r)` is appended by E to `Chain<OrderRecord>`; the returned seq goes
   into `Decision::order_out(seq, tick, cycles).encode()`, and for a signed request E prints
   `signed_line(seq, method, path, &signed.signed_request)` after the record line. `record: None` means SERVICE_*
   (no record) or a refusal withheld by the cap (`suppressed = true`); `OrderOut.record_seq` is then `u64::MAX`.
4. **Policy lines.** Every record the core builds carries `policy` (not hashed, not exported), the snapshot whose
   SHA-256 is `limits_sha256`. E prints `[ORDER-POLICY] <policy>` before the record line whenever it differs from the
   last one printed. This also covers the OP_SESSION_CLOSE record inside `session_open`.
5. **Key.** `sign_call(..., key: Option<(&secret, &pub)>, closed)`: `None` is SERVICE_DISABLED, `closed` is
   SERVICE_CLOSED, both with no record. The core makes a `SigningKey` per signature and drops it (zeroized by
   `ed25519-dalek`'s `zeroize` feature); stack wiping stays E's.
6. **Grants.** `root_grant(pid)` for `order run order-agent`; `bind_caution(pid)` for `order run order-caution`;
   `grants_mark_dead(pids)` is the `order` purge hook (it walks `parent_pid` links through dead and exited grants and
   also drops caution bindings). Call 73: `spawn_check` under ORDER, spawn, then `spawn_commit(ctx_with_child_pid,
   plan, child)` or `spawn_failed(ctx, plan)` under ORDER again.
7. **Operator records.** `operator_record(ctx, OpName, kind, detail)` fills session, snapshot and exposure; E sets
   `round` where the record needs it (REVOKE: the mark). `cancel_all(ctx, why, extra, acc, secret, pub)` and
   `account_check` return the record and the `Signed`; neither touches counters.
8. **Lengths.** `sign_call` decodes whatever slice E passes; E passes the kernel copy at the caller's length (empty
   for a bad pointer), so 175 and 177 give BAD_ARGUMENT after the capability check (K13).

## For engineer F (agents) and J (verifier)

- F: `RawOrderIn::to_bytes`, `SpawnIn::encode`, `TightenIn::encode` give the exact ABI bytes; the vectors file has
  23 `OrderIn` encodings with their reasons.
- J: `userland/order-core/vectors/verifier_vectors.json` (payloads, decimals, ids, round starts, collar edges,
  snapshots, a 5-record chain with head, ABI decodings, 12 limit scenarios). Integers above 2^53 are strings.
  `rfc8032_keys.json` holds 12 payloads signed by the independent Node encoder `tools/order/vectors.mjs`.

## Questions where the design was unclear, and the conservative choice taken

1. **`kind` of a record when the request cannot be decoded** (no token, wrong length, kind not 1 or 2): `cancel`
   when the copy has kind 2, otherwise `new`. The reason tells the verifier the request was not decoded.
2. **Fields of a refused record.** Design 9.2: "every field decoded up to the refusal". Taken: nothing for
   CAPABILITY_MISSING or a wrong length; after that, the raw values as given (symbol, side, type and time in force
   names when the value is a known enum, quantity and price for NEW), even if a later field fails. CANCEL records
   carry the client order id once the id is found.
3. **CANCEL with an unknown symbol index**: BAD_SYMBOL at decode (as NEW). A known symbol different from the id's is
   BAD_CANCEL_ID. NEW with `cancel_seq != 0`: BAD_ARGUMENT.
4. **Allow list and symbols without filters.** `order allow ETHUSDT` is refused while a session is open
   (`SymbolHasNoFilters`), the session open is refused with it on the list (4.1), and a NEW for an allowed symbol
   without filters would be POLICY_SYMBOL.
5. **Session open ranges.** Beyond table 2.7 and 5.5, `pref <= 100,000,000` ticks and `unit <= 900,000,000` steps
   (the symbol's maxima), so session arithmetic stays far from overflow.
6. **Snapshot text.** No session: `session=0:` with every number 0. Allow list joined by `,` in symbol index order,
   `allow=` when empty. `source=` from `RecordCtx.time_source`.
7. **OP_POLICY** (`order allow`/`disallow`, table 9.1) is used as a record name although 2.6's list omits it.
8. **Refusal cap (5.6a).** Keyed by pid and the book's current round (the high-water mark at the decision; refusals
   before step 9 count in the round already reached). Applies to REFUSED records of calls 71, 73 and 74.
   `suppressed=<n>` is appended to the next record of that pid with `;` if `detail` is not empty. Operator records are
   never tagged.
9. **`exposure` after a refusal before step 9** shows `r` and `m` of the round already reached (they belong to the
   global round counter, not to the request).
10. **Grant table size** is not stated. Taken: 4,096 grants per boot, never removed (dead grants keep the
    `parent_pid` links X3 needs). Full: SPAWN_FAILED on call 73, `GrantTableFull` for `order run`.
11. **Call 73 check order**: CAPABILITY_MISSING; BAD_ARGUMENT (length, version, flags, reserved words, reserved bytes
    of `Limits`, role not `[a-z0-9-]{1,16}` zero padded); PROGRAM_UNKNOWN; SESSION_NONE; NO_GRANT; GRANT_DEPTH;
    GRANT_WIDER; table full. The child's limits are not range-checked on their own: at most the parent's effective
    limits implies in range.
12. **GRANT record.** `pid` = child, `parent_pid` = caller, `detail` = `q=..;v=..;k=..;s=..;collar=..;opr=..;mpr=..;thr=..;grant_sha256=<SHA-256 of that q=.. text>`
    ("the SHA-256 of L's snapshot" in 6.2). Refusals of call 73 have `pid` = caller and the requested limits as `detail`.
13. **Session change between the parts of call 73** cannot happen on one CPU with interrupts off; if it did, the grant
    is inserted dead and the decision is NO_GRANT.
14. **Call 74 check order**: CAPABILITY_MISSING; BAD_ARGUMENT (length, version, mask bits above 7, reserved bytes);
    SESSION_NONE (no session, another session id, or the caller not bound to the open session); TIGHTEN_LOOSENS;
    APPLIED. Mask 0 and equal values are APPLIED with no change. `detail` = `mask=<n>` plus the proposed values of the
    set bits. Tightening changes only the session `Limits` (6.4); grant limits are untouched.
15. **`OrderInfoOut`**: `limits` are the caller's effective limits; `buy_notional`, `sell_qty`, `orders_signed` are the
    caller's own grant counters (zero without a grant); `session_state` 2 only for the session-level throttle.
16. **Cancel ownership** walks `parent_pid` from the issuing pid upward, through dead grants; the caller itself must
    still hold a live grant (step 5).
17. **Cancel-all and account records**: `decision = signed`, `reason_code` = CANCEL_ALL or ACCOUNT_CHECK,
    `kind` = `cancel_all` or `account`, `symbol` BTCUSDT for cancel-all, `detail = why=<why>` plus an optional extra
    (for example `beacon=BEACON_STALE`).
18. **ClockError::Internal** added to match engineer C's `TimeError::Internal` (INTERNAL_ERROR).
19. **RNG_FAILURE** is never produced by the core (reserved, 2.6).

## Vector sources

- The exchange page (request-security, read 2026-12-18) shows no Ed25519 key, and the signature it shows next to the
  Ed25519 text is 344 base64 characters (256 bytes, the RSA example's size), so only its payload is a vector
  (`vectors/exchange_doc.json`), built byte for byte with the generic `Query` builder.
- Probe logs: all 18 signed requests are rebuilt byte for byte from their fields (quantity and price from integer
  units through `fmt_fixed`), and each sent signature equals `pct_b64` of the logged base64. The signatures are not
  verified: the probe public key is only in the secrets folder, which was not read.
- RFC 8032 TEST 1 and TEST 2 keys, six payloads each, signed by Node `crypto.sign(null, ...)` in
  `tools/order/vectors.mjs`; the Rust signer reproduces all 12 signatures.

## Not done here

- No kernel code, no QEMU. The crate builds for `x86_64-unknown-none` in release and passes clippy there.
- `[profile.dev.package."*"] opt-level = 3` in the crate's `Cargo.toml` speeds up host tests only; the kernel's own
  profiles apply when it depends on the crate.
