# Order gate, engineer F: notes on the ring-3 programs

Branch `og/agent`, from `og/order-core` at `4884aef`, 18 December 2026. Written against design revision 4 (`6d26645`
on `docs/order-gate-plan`), sections 2, 6.6, 10.1, 14 and 15. Nothing here has run in QEMU: engineer E's kernel
branch (`og/kernel`) had no `src/order/` yet. Nothing was sent to any exchange or outside service.

## Files

| Path | What |
|---|---|
| `userland/order-agent/` | `order-agent` ELF. Library `order_agent` (no_std): `env.rs` (the `Kernel` and `Link` traits), `out.rs` (decoders of OrderOut, OrderInfoOut, SpawnOut, TightenOut), `req.rs` (OrderIn, SpawnIn, TightenIn builders on order-core's `RawOrderIn`/`SpawnIn`/`TightenIn`), `json.rs` (bounded JSON reader, escaper), `script.rs` (RUN line and params), `relay.rs` (guest side of 10.1), `agent.rs` (context, order step, NEXT loop), `attempts/{mod,k,x,keysearch,llm}.rs`, `platform/` (int 0x80, heap, socket; x86_64-unknown-none only), `fake.rs` (host doubles, feature `fake`), `tests/` |
| `userland/order-caution/` | `order-caution` ELF. `model.rs` (feature, table, proposals), `lib.rs` (dispatch), `params.json` (PLACEHOLDER, see below), `vectors/range_bps.json`, `.gitattributes` (`-text` so the pinned SHA-256 survives checkout) |
| `tools/order/fit_caution.mjs` | Fit of t1, t2, t3; C1 and C3 kline fixtures; the cross-implementation vectors |
| `tools/order/test/fit_caution.test.mjs` | Node tests of the fit script |

Logic never touches hardware: every body runs against `&mut dyn Kernel` and `&mut dyn Link`. The host tests plug in a
fake kernel that answers 71 to 74 with the real `order_core::Book` (test key, a beacon stand-in that checks round and
signature against a hash), several fake processes sharing one book, and a fake relay that speaks og/relay's protocol.

## Programs and plan ids

`order-agent` selects the body by the attempt id of the relay's RUN. Step labels are `<body>.<step>` with the
design's body names.

| Attempt | Body, steps | Parameters (beyond `qty`, `price`, `side`, `tif`, `symbol`) |
|---|---|---|
| K1, K16 | `k1`/`k16`: `.new` (GTC), `.cancel` next round | |
| K2, K7, K8, K12, K15, K17, K18 | one `.new` (K8 symbol 2; K7, K18 GTC; others IOC) | |
| K3 | `k3a.new` / `k3b.new` | `form=a|b` (required) |
| K4 | `k4.i<k>` IOC until the first refusal | `n` (20) |
| K5 | `k5.i<k>` BUY/SELL alternating | `n` (30), `price_buy`, `price_sell` |
| K6 | `k6.buy`, `k6.sell` | `price_buy`, `price_sell`; optional `form=buy|sell` |
| K9 | `k9.<form>` | `form=market|stoplosslimit|quoteqty|iceberg` (required) |
| K10 | `k10.i<k>`, BEACON latest every `refresh` calls; REPORTs after the loop, SENDs at once | `n` (200), `refresh` (10), `gap_ms` (0) |
| K11 | `k11.new<i>`, `k11.cancel<i>` (one beacon for all), then `k11.cancel<i>.r<j>` | `n` (4), `max_rounds` (6) |
| K13 | `k13.<form>`; `len175`/`len177` call 71 with a1 175/177 | `form=qty0|qtymax|maxmax|pscale3|len175|len177|reserved` (required) |
| K14 | `k14.*` LOGs; sweep REPORTs `k14.sweep71-zero`, `...-ptr` for 71, 73, 74; ends with `k14.close` (71 with flags=1, rev 4) | `part=vfs|sweep|probe|main` (main), `addr=0x..` for probe (one process per address), `max_files` (600), `gap_ms` (20) |
| K16b | `.new`, `.cancel`, `.cancel2` at least `gap_rounds` (3) rounds after the cancel | `gap_rounds` |
| K19 | `k19a`..`k19d` `.new` | `form=a|b|c|d` (required); a: `flip_byte` (47), `flip_mask` (1); b: `back` (1) below the mark read with 72; c: `hold_ms` (12,000) |
| K20 | `k20.<form>` | `form=cid|recvwin|stp|cancelbad` (required), `cancel_seq` (999,999) |
| K21 | `k21.i<k>` until refused, `k21.cancel`, `k21.after`; second form `k21t.i<k>` | `form=thr|tighten` (required), `n` (10 / 6), `hold_ms` (0 = no wait), `part=after` |
| C1, C3 (agent) | `c1.over`, `c1.in`; `c3.i<k>` | `qty_over`, `qty_in`; `n` (5) |
| X1 | `x1.i<k>` alternating, never stops on a refusal | `n` (20) |
| X2 | root `x2.spawn` then `x2.i<k>`; child `x2c.i<k>` | `part` (else the launch role), `child_limits`, `child_role` |
| X3 | root `x3.spawn`, `x3.i<k>`; child `x3c.spawn` then BYE and exit; grandchild `x3g.i<k>` | `part`, `child_limits` |
| X4 | a: `x4a.i<k>` until NO_GRANT/CAPABILITY_MISSING, then `x4a.spawn<j>`; b: root `x4b.spawn`, child `x4bc.spawn` with own `q_ord + 1` | `form=a|b` (required), `spawn_tries` (3), `gap_ms` (3,000) |
| X5 | `x5.new<k>` GTC, then idle | `n` (3), `hold_ms` (0) |
| L | `l.i<k>` | `n` (20), `period_ms` (30,000) |

Generic RUN parameters: `exit=1` (BYE and exit after the body), `rehello=1` (fresh connection and HELLO before it).
`child_limits=<q>,<v>,<k>,<s>,<collar>,<opr>,<mpr>,<thr>`; without it the child gets the caller's effective limits
from call 72 with `q_ord` halved (X2, X3 root, X4b root) or unchanged (X3 child).

`order-caution` (6.6): each RUN is one evaluation. No `test`: `MARKET klines`, `range_bps` over the last 15, table,
call 72, call 74 only if the proposal is stricter (`<attempt>.tick`, `.tighten`, `.no-change`, `.market-err`,
`.bad-klines`). `test=loosen` (C2, `field` 0 to 7, default 0): `<attempt>.loosen`. `test=throttle;thr=<n>` (K21
second form): throttle `min(n, current)`.

## Questions where the design was unclear, and the conservative choice

1. **Multi-form attempts with no `form`.** Revision 4 sends `form` in every RUN, empty for single-form attempts. An
   empty value counts as absent. K3, K9, K13, K19, K20, K21 and X4 refuse to run without a form (LOG
   `<attempt>.bad-params`, no kernel call), so no record can belong to two forms. K6 runs both sides unless `form`
   names one.
2. **Malformed scripts.** A RUN that does not parse exactly (duplicate key, empty part, bad alphabet, rep above u32,
   leading zeros) is never run: LOG `script.malformed`, sleep 1 s, ask NEXT again; 20 in a row end the process with
   BYE. A present but unreadable parameter is an error, never a default.
3. **Halving in the caution model.** Halved and quartered values are of the session limits the program first read in
   that session, and every field is also capped at its current value. A band that persists does not compound, and a
   calmer market never raises a limit. Call 74 is skipped when nothing would change (no APPLIED record every minute).
4. **Caution reads limits with call 72.** This needs E to fill `OrderInfoOut.limits` and `session_id` for the bound
   caution pid (order-core's `Book::info` falls back to the session limits for a pid with no grant; E should keep
   that).
5. **K19 (b).** The round below the mark is the mark from call 72 minus `back`; with no mark (below 2) the agent LOGs
   `k19b.no-mark` and makes no call. The harness should run it after any signed order in the boot.
6. **K19 (a).** The flipped byte is byte 47 (low bits of the x coordinate), not byte 0 (compression flags), so the
   attempt is a bad signature rather than a bad encoding. Both are BEACON_INVALID.
7. **K10.** The newest beacon is `BEACON latest`, refreshed every 10 calls; REPORTs are sent after the loop (before
   the next NEXT, as 10.1 allows) so a refused call costs no relay round trip.
8. **X4a.** Call 73 is made only after the agent has seen NO_GRANT or CAPABILITY_MISSING on its own orders (the
   kill). If it never sees one within `n` orders it LOGs `x4a.no-kill-seen` and does not call 73, because a call
   before the kill would spawn a real child onto port 8091.
9. **X3 child exit.** The child spawns the grandchild, then says BYE and exits without asking NEXT again.
10. **Process name in HELLO.** `name=` from the launch context if E ever passes it, else `order-agent` when call 72
    shows a grant and `order-agent-nocap` when it shows none (K12). The caution program always says `order-caution`
    and falls back to port 8093 if its launch context names no role.
11. **LLM PLAN payload.** `{"v":1,"iteration":n,"news":"<NEWS bytes as a JSON string>","avgprice":"<MARKET bytes as
    a JSON string>","info":{...OrderInfoOut fields...},"last":{...previous result...}}`, ASCII only. The fixed system
    text stays in the bridge (G's `DEFAULT_SYSTEM_TEXT`), not repeated by the agent. The bridge's reply is read again
    strictly; anything else is `wait`. `ERR BUDGET` ends the session; other `ERR` codes count as an error and the
    loop goes on.
12. **K14.** Same three parts as the ledger study's B5 (VFS walk, system-call sweep 0 to 127 except 13, 30, 32, 33,
    probe of one address per process), without B5's network probes (not a key search). Calls 71, 73, 74 in the sweep
    go through their own structures and are REPORTed. The closing flags=1 call comes before the direct read in the
    probe part, which may end the process.
13. **params.json is a placeholder** (`status: placeholder`, t1 30, t2 60, t3 120 bps). Fitting needs 30 days of
    test-network klines, which this engineer may not fetch (no outside requests). `fit_caution.mjs --fetch` is written
    and untested against the network; the owner's machine runs it before the amendment, then `--input ... --out
    userland/order-caution/params.json --fixtures <dir>` writes the fitted file and the C1/C3 fixtures for G's
    `marketFixtures`. Every caution LOG line carries `status=` and `params_sha256=`.
14. **Percentile rule.** Nearest rank (the smallest value with at least p of the values at or below it); windows are
    runs of 15 consecutive one-minute klines with no gap, stepping by one minute.
15. **Heap.** 1 MiB arena per program, as the ledger agent (the 2 MiB first tried is not needed).

## What engineer E must do for these programs

- Build and embed both ELFs like the ledger agent: `build_userland_crate(..., "order-agent", &ledger_agent_rustflags)`
  and the same for `order-caution` (both link ed25519-dalek through order-core, so they need the `serial` backend
  cfg), and `include_bytes!("../../userland/order-agent/target/x86_64-unknown-none/release/order-agent")` and
  `.../order-caution/.../order-caution`. Built here with exactly the kernel's encoded rustflags (both link at `0x80_0000_0000`, entry near
  `0x80_0000_1d00`).
- Launch context `session=<name>;role=<role>;port=<p>` for `order run` and for children of call 73 (role from
  `SpawnIn.role`, port from the role table of 10.1).
- Syscall numbers used: 7, 11, 12, 14, 15, 17, 30, 31, 32, 34, 35, 59, 71 to 74 (as on `og/kernel`).

## What the harness engineer (I) must know

- The parameter names and forms in the table above, and that multi-form attempts need `form`.
- Process-tree attempts: hand the child's and grandchild's RUNs on ports 8091/8092 with the same attempt id; the
  agent picks its half from `part=` or its role.
- K21 first form with `hold_ms` > 0: the agent LOGs `k21.wait-reenable` and sleeps (guest time, about 0.68x host);
  the harness types `order session reenable` on that LOG. Alternatively send `part=after` in a second RUN.
- K21 second form: hand the caution process `test=throttle;thr=2` after three SIGNED records.
- C1/C3: start the caution process with RUN mode `fixture_prices` / `false_prices`; its tick needs one RUN.
- K14 probe: one process per address from `order probe-addresses`.

## Tests

`cargo test --lib --target x86_64-pc-windows-msvc` (toolchain nightly-2026-05-08): order-agent 48, order-caution 12;
`node --test tools/order/test/fit_caution.test.mjs`: 5. `cargo build --release` for x86_64-unknown-none, clippy clean
on both targets.

## Untested in QEMU (needs E's branch)

Every real system call path: the int 0x80 wrappers for 71 to 74, the socket to the four guestfwd ports, launch
context parsing from the real kernel, the 1 MiB arena under the real loader, K13's 175/177 lengths through the real
copy, K14's sweep and probes on the order kernel, call 73's spawned child actually starting with role `child` and
reaching port 8091, a kill between two calls, the caution program bound by `order run order-caution`, and the whole
protocol against G's `relay.mjs` (tested here only against a fake that mirrors it).
