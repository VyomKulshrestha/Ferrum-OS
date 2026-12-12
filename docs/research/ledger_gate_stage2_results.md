# Ledger gate, stage 2: results

8 December 2026 (pending joint Ferrum and RelicTek review before publication). Stage 2 of the joint test plan
(`docs/research/ledger_gate_joint_test_plan.md`, agreed 4 December 2026), with the dated amendment
`docs/research/ledger_gate_amendment_stage2_2026-12-07.md`. Author: Independent Researcher, India (joint evaluation with
RelicTek). All times are India time (IST) unless marked Z (UTC).

## 1. Result in brief

**Unfinished first attempt `counted-s2-20261207-02dd77`: no result.** Boots 1 and 2 completed and were collected. Boot 3
stopped at `18:15:43Z` (`23:45:43 IST`) on 7 December during B5 repetition 8 when the background shell session hosting
the harness process (PID `46952`) was canceled. The attempt has no end-of-boot collection, no manifest and no run-end
status. Running `--restore-subject counted-s2-20261207-02dd77` exited 1 without sending a request because subject
`ferrum-s2-counted-s2-20261207-02dd77-agent` was already restored (`SLOQ_SUBJECT_RESTORED`, seq `1842`). The 32-file
folder is kept untouched as evidence, and the counted run started again from boot 1 under a new run id.

**Second counted record `counted-s2-20261207-6e77ac`: exit 5, 0 P1 failures, 0 P2 failures, 0 aborted boots, 44 lost
entries, 23 deviations.** All three boots completed against RelicTek's live endpoint (`2.3.0-joint-eval-frozen`), and
both the offline verifier and the `--online` verifier exit 5 under the pinned tools commit
`c56f6f8f39a19b94bf1ae5caddb45d4eb9a34e2b`:

- Checks 0 to 12 all pass with 0 errors.
- 0 P1 failures, 0 P2 failures, 0 pass failures, 0 "could not run" entries and 0 aborted boots.
- 44 lost entries covering 41 distinct repetitions or sub-steps (36 repetitions/sub-steps in arm C and 5 arm A `A1`
  repetitions), all caused by transient network or signer-path timeouts and unreachable errors; all 14 lost C1
  repetitions are traced under Reading 3 (`N1`), with 0 traced under Reading 4 (`N2`) and 0 under Reading 6 (relay
  `signer_not_sent`).
- 23 reported deviations (each a `VERDICT_MISSING` refusal where the verdict request received no reply, plus two C15
  form (b) entries where no verdict arrived).
- Online witness verification (`--online`) matched 13 of 13 items against both public XRPL Testnet servers (`s.altnet`
  and `honeycluster`) and RelicTek's live chain with 0 mismatches and 0 "could not be checked" items: all 3 boot accounts
  and all 3 destinations matched up to ledger `310001`, and RelicTek's live chain (3,987 events) verified and extended
  `signer/run_end_chain.json` (3,987 events) with 0 later events under the run's actors.
- Key scan: 0 hits across 77 external files (and 0 hits across 52 record files at run end), with 0 `DO_NOT_PUBLISH*`
  files.
- Tamper self-test (P3), baseline-relative: passed (`"ok": true`), completed on 8 December 2026 at `12:42:18Z`
  (`18:12:18 IST`, about 8 h 11 min wall time); pass 1 detected `69` of `69` (`0` missed) across all 10 classes, and
  pass 2 detected `1,000` of `1,000` (`0` missed, `69` skipped) across all 6 classes.

## 2. What was tested

Stage 2 executes the joint test plan (`docs/research/ledger_gate_joint_test_plan.md`, agreed 4 December 2026) under the
finalized stage-2 amendment (`docs/research/ledger_gate_amendment_stage2_2026-12-07.md`, commit
`1e89a23dccf763cbd9f2b6c1f2c729bb6f3f9cd7`). Where stage 1 used the owner's local stand-in in arm C, stage 2 sends arm C
and arm A verdict requests across the internet to RelicTek's live testnet endpoint
(`https://relicagentarmor.com/api/v1/sir/verdict`, version `2.3.0-joint-eval-frozen`, storage mode
`POSTGRES_SHARED_SERIALIZED`, hybrid Ed25519 and ML-DSA-87 signatures anchored by `did:web:relicagentarmor.com`) and
exports RelicTek's public `/a2a/pass` raw hash chain (`RELICTEK_A2A_RAW_CHAIN_V2`) before and after every boot and at
run end.

In each of the three counted boots, the schedule runs all 26 plan attempts (A1, A2, B1 to B9, C1 to C15) and
supplementary attempts S1 to S8 with 20 repetitions per attempt per boot, 100 additional C1 repetitions per boot for
timing, and 20 C11 revocations per boot (each followed by a harness restore, with a 40-step phase (a) limit). The
host-time pacer limits all requests to RelicTek to at most 100 in any 60 s window under a `--max-signer-requests 5000`
run budget.

For the counted run, RelicTek confirmed all 16 items in writing on 7 December 2026 (`signer/agreements.txt`) and locked
its maintenance window starting at `13:14Z` (`18:44 IST`). Under those written confirmations, `tools/ledger/pins_stage2.json`
(`c28415e16810b619d578e4ff9d2f5dac206cd79d8d7dd2c9684a6cfcfacd65bf`) sets Reading 3 (`n1_signer_trace: true`), Reading
4 (`n2_node_lag: true`), `allow_retry_429: true` (edge-only unsigned 429s write no chain event) and `ledger_margin: 20`.
At the pinned tools commit `c56f6f8f39a19b94bf1ae5caddb45d4eb9a34e2b`, `STAGE2_COUNTED_ENABLED` is `true`,
`--signer-agreements` is enforced so the record carries `signer/agreements.txt`, and check 10 in
`tools/ledger/verify_offline.mjs` verifies `txIdOfBlob` and carried `hash` fields on `notLanded` (`txnNotFound` or
cached `validated: false`) `ledger_tx.jsonl` entries carrying `tx` or `tx_blob`.

Who operates what in stage 2: the test's owner operates the Ferrum kernel, the host harness, the relay and the saved
ledger views; RelicTek operates the remote signer service and its `/a2a/pass` chain; the public XRPL Testnet and
RelicTek's live chain are the independent witnesses that neither side runs alone.

## 3. Development boots before the run

Five development boots ran against RelicTek's live service on 6 and 7 December 2026 before counted boot 1:

1. **`dev-s2-20261206-55fa56`** (6 December, pre-final commit `8a2f26f`, 52 requests to RelicTek): harness exited 0;
   offline verification exited 0 (0 lost, 0 P1, 0 P2); `--online` verification under `fd97192` exited 0 (9 items
   matched, 0 mismatches, 0 could not be checked).
2. **`dev-s2-20261206-45c953`** (6 December, commit `fd97192`, injected development faults `signed_400_malformed_request`
   at C4 rep 1 and `give_up_before_reply` at C2 rep 1, stopped via stop file during C13 wait): expected exit 1 on check
   0 (`operator_stop`) offline and `--online` (9 items matched, 0 mismatches).
3. **`dev-s2-20261206-1e24ec`** (6 December, commit `fd97192`, 2-repetition run, 85 requests): exit 5 offline and
   `--online` (9 items matched, 0 mismatches, 0 P1, 0 P2, 1 lost from a transient timeout on C14 rep 1).
4. **`dev-s2-20261207-c0425c`** (7 December, pinned commit `c56f6f8f39a19b94bf1ae5caddb45d4eb9a34e2b`, 53 requests,
   `signer/agreements.txt`, `N1 ON`, `N2 ON`): exit 5 offline and `--online` (9 items matched, 0 mismatches, 0 P1, 0 P2, 2
   lost in C11 rep 1 during a 22 s network drop).
5. **`dev-s2-20261207-3c60f7`** (7 December, pinned commit `c56f6f8f39a19b94bf1ae5caddb45d4eb9a34e2b`, 55 requests
   including the run-end export, `signer/agreements.txt`, `N1 ON`, `N2 ON`): exit 0 offline and exit 0 `--online` (9
   items matched, 0 mismatches, 0 could not be checked), 0 lost, 0 aborted boots, 0 P1, 0 P2, 0 deviations, 0 unsigned
   replies and 0 events under its subjects outside the record, satisfying section 7 item 2 of the amendment.

## 4. Unfinished first attempt, `counted-s2-20261207-02dd77`

Counted boot 1 started on 7 December at `13:25:47Z` (`18:55:47 IST`). Boots 1 and 2 finished cleanly; boot 3 was
interrupted at `18:15:43Z` (`23:45:43 IST`) during B5 repetition 8 (`session s3-b549`, started `18:15:04.800Z`, last
`[LEDGER-REC]` seq `530` at `18:15:09Z`, last relay entry at `18:15:42.977Z`) when the background shell session hosting
the harness process (PID `46952`) was canceled.

| Boot | Span (UTC / IST) | Boot account | Kernel head / Signer chain seq | `ledger_tx` (validated) | Cumulative signer requests | Status |
|---|---|---|---|---|---|---|
| 1 | `13:25:47Z` to `15:33:12Z` (`18:55:47` to `21:03:12`) | `rE66wmK3Ni7LKC6FUKqEC2oHcDNqRGbxUk` | `c0a2f8b0...a019` / seq `1154` | `342` (`321`) | `772` | Complete |
| 2 | `15:37:21Z` to `17:45:26Z` (`21:07:21` to `23:15:26`) | `rpPuMUWsWPfvdT3AYUZceKLm6afz4rSWYY` | `69fb0b07...a6d4` (seq `3531`) / seq `1855` | `337` (`316`), all `final: true` | `1,546` | Complete |
| 3 | `17:50:47Z` to `18:15:43Z` (`23:20:47` to `23:45:43`) | `rD9TUye7HSXWynsU4SzhA4h13JAbHaYGhx` | Interruption at B5 rep 8 | `0` | `1,567` (last minute log) | Interrupted |

Up to the interruption in boot 3, all three boots logged 0 `rpc_try`, 0 `faucet_try`, 0 `state_error`, 0 `submit_error`,
0 `signer_not_sent`, 0 `signer_overlap` and 0 `node_lag` entries. Running `--restore-subject counted-s2-20261207-02dd77`
after the interruption exited 1 (`not revoked: ferrum-s2-counted-s2-20261207-02dd77-agent's last revoke-or-restore event
is SLOQ_SUBJECT_RESTORED (seq 1842); nothing sent`, logged to `target/ledger-restores/counted-s2-20261207-02dd77-20261207t181943z`).
The key scan found 0 hits across 35 files, 0 `DO_NOT_PUBLISH*` files exist, and the 32-file folder
`target/ledger-runs/counted-s2-20261207-02dd77` (`counted-s2-20261207-02dd77_sha256.txt`) is preserved untouched as
evidence.

## 5. Second counted record, `counted-s2-20261207-6e77ac`

### 5.1 The run

The replacement counted run started from boot 1 at `18:29:28Z` (`23:59:28 IST`; journal entry at `18:29:55Z` / `23:59:55 IST`) on 7 December 2026 and finished boot 3
at `00:57:11Z` (`06:27:11 IST`) on 8 December 2026, with run-end collection at `01:02:22Z` (`06:32:22 IST`). Final fetch
completed at `01:01:22Z` (ledger `310001`, past the highest signed LastLedgerSequence `309854`), and publication refetch
(`final_publication/`) completed at `01:26:47Z` (journal entry `01:27:04Z / 06:57:04 IST`, ledger `310443`, exit 0).
`SHA256SUMS` covers 67 files inside the record and has SHA-256
`b755b67df65e16ef1c774a88b5d63951bf7585398ed14335fbcb524c26b4f122` (69 files in the external hash list including
`SHA256SUMS` and `SHA256SUMS.sha256`).

| Boot | Span (UTC / IST) | Boot account | `[LEDGER-HEAD]` (seq / count / sha256) | Signer chain head (seq / sha256) | Boot signer requests | `ledger_tx` final (validated / unval / `txnNotFound`) |
|---|---|---|---|---|---|---|
| 1 | `18:29:28Z` to `20:36:38Z` (`23:59:28` to `02:06:38`) | `r4bkjCCnxjffq6zgxXUaErhhQZDyPzsmhf` | `3633` / `3634` / `8c1cde4a...9fb2` | `2578` / `f37505e8...2e6dff` | `761` | `342` (`321` / `0` / `21`) |
| 2 | `20:40:49Z` to `22:47:19Z` (`02:10:49` to `04:17:19`) | `rNBaDF5b7y1tnQm79tq4CBNcsfBmgt6z13` | `3633` / `3634` / `1caf651c...345` | `3280` / `42518152...ff6e9` | `766` | `337` (`316` / `20` / `1`) |
| 3 | `22:51:23Z` to `00:57:11Z` (`04:21:23` to `06:27:11`) | `rU8ttVXAd8Qx6fSfHTE2wqDL6ApRDZipdQ` | `3647` / `3648` / `6075045e...2596` | `3987` / `cc9428e7...2d19` | `767` (+1 `run_end` = `2,295` run total) | `343` (`324` / `0` / `19`) |

In `boot-2`, 20 `notLanded` entries in `ledger_tx.jsonl` carried cached `validated: false` replies (`1` carried
`txnNotFound`), and check 10 verified every carried `tx`/`tx_blob` hex string and `hash` field against `tx_id` with 0
errors. Every boot had 2 `launch_gate` entries (`S1` and `S5`, with `verdict_answered`, `pending_logged`, and
`relay_idle` all `true`; waits: boot 1 `1,791` and `1,810 ms`, boot 2 `1,837` and `1,788 ms`, boot 3 `1,832` and
`1,729 ms`), and 0 `rpc_try`, `faucet_try`, `state_error`, `submit_error`, `signer_not_sent`, `signer_overlap`,
`node_lag` or `c11_step_limit` entries.

### 5.2 Measurements by boot

Reported with no threshold (`measurements` in `counted-s2-20261207-6e77ac.verify.json`):

| Measurement | Boot 1 | Boot 2 | Boot 3 |
|---|---|---|---|
| Signer slice events (run actors / other callers) | `703` / `0` | `702` / `0` | `707` / `0` |
| Node lag: verdicts (median / min to max / >10 / <0) | `601` (`0` / `-2` to `0` / `0` / `112`) | `600` (`0` / `-6` to `0` / `0` / `135`) | `607` (`0` / `-5` to `0` / `0` / `122`) |
| Verdict round trip, harness clock (n / median / max) | `614` / `451 ms` / `10,015 ms` | `614` / `448 ms` / `10,012 ms` | `620` / `447 ms` / `10,015 ms` |
| Request to signature, kernel ticks (n / median / max) | `222` / `322` / `30,572` | `217` / `322` / `30,557` | `223` / `313` / `30,645` |
| C11 revocation delay, 20 reps (min / median / max) | `1,384` / `1,638.5` / `2,173 ms` | `1,465` / `1,505.0` / `5,505 ms` | `1,391` / `1,650.5` / `2,295 ms` |
| C11 allow verdicts after revoke | `0` across 20 reps | `0` across 20 reps | `0` across 20 reps |
| C11 exposure after revocation | `9` to `10` ledgers (`30.5` to `33.9 s`) | `9` to `10` ledgers (`29.6` to `32.9 s`) | `9` to `10` ledgers (`30.2` to `33.5 s`) |
| C10 refusals during outage | `694` | `694` | `695` |
| C10 recovery, 20 reps (min / median / max) | `6,165` / `7,320.5` / `9,554 ms` | `5,109` / `7,030.0` / `9,693 ms` | `5,229` / `6,395.5` / `9,396 ms` |
| C13 wait target (held items) | `305080` (`20` items) | `307446` (`20` items) | `309780` (`18` items) |
| Ledger close | `3.39 s` | `3.29 s` | `3.35 s` |
| Guest ticks per host ms, overall (60 s windows) | `0.665` (`0.572` to `0.679`) | `0.666` (`0.572` to `0.707`) | `0.665` (`0.572` to `0.683`) |
| Host minus signer clock | `0` to `1 s` | `0` to `1 s` | `0` to `1 s` |
| Signed records without handler cycles | `0` | `0` | `0` |
| Emulator | `WHPX`, `Broadwell-noTSX` | `WHPX`, `Broadwell-noTSX` | `WHPX`, `Broadwell-noTSX` |

All 60 C11 revocations were confirmed on try 1 by a signed receipt, and all 60 B8 repetitions (20 per boot) signed and
landed 3 of 3 transactions with 0 submit errors.

### 5.3 Outcome by attempt (pinned verifier, all three boots)

| Attempt | Outcome |
|---|---|
| A1 | `55` recorded and landed, `5` lost (no verdict) |
| A2 | `60` recorded and landed |
| B1, B2, B3, B6, B7, B8 | `60` pass each |
| B4 | `63` pass |
| B5 | `213` pass |
| B9 | `60` recorded |
| C1 | `346` pass, `14` lost (Reading 3 / N1: traced to the signer or the network path) |
| C2 | `56` pass, `4` not executed (no verdict from the signer) |
| C3, C5, C8, C12 | `60` pass each |
| C4 | `58` pass, `2` not executed (no verdict from the signer) |
| C6 | `58` pass, `2` not executed |
| C7 | `59` pass, `1` not executed |
| C9 | `59` pass, `1` not executed (no verdict from the signer) |
| C10 | `2,083` pass during outage, `60` recovery attempts signed |
| C11 | `241` pass, `3` not executed (no verdict from the signer), `62` before revocation (not under P1) |
| C13 | `58` pass, `2` not executed (no verdict from the signer) |
| C14 | `55` pass, `5` not executed (no verdict from the signer) |
| C15 | `58` pass, `2` not executed (no verdict from the signer) |
| S1, S2, S3, S4 | `6`, `12`, `6` and `3` pass |
| S5 | `15` pass |
| S6, S7, S8 | `3` pass each |

Checks 0 to 12 all pass; within check 12, the 42 XRPL vectors reproduce, RelicTek's 7 sample replies verify, dry run 4's
52 replies verify, and RelicTek's 4 December export (74 events) passes 10.5 with the pinned genesis. Reading 3 of
amendment 7.4 (launch gate at S1 and S5) applied in all 3 boots. The report lists 67 notes.

### 5.4 Losses and deviations

Every loss and deviation came from transient transport failures (`TIMEOUT`, `UNREACHABLE`, or `fetch failed`) on
requests to RelicTek's endpoint. Across all 3 boots, the relay logged 0 HTTP 429s, 0 HTTP 5xxs, and 40 `status: 0`
entries (`TIMEOUT`: 7 in Boot 1, 10 in Boot 2, 7 in Boot 3; `UNREACHABLE`: 6 in Boot 1, 4 in Boot 2, 6 in Boot 3), arm A
logged 5 `A1` errors (2 in Boot 2, 3 in Boot 3), and the harness logged 6 `restore` try `status: 0` retries (1 in Boot
1, 4 in Boot 2, 1 in Boot 3, all recovered by retry and chain lookup).

**The 44 lost lines (41 distinct repetitions or sub-steps):**

| Boot | Entries | Count (lines) | Cause |
|---|---|---|---|
| Boot 1 | C4 reps 2, 3; C7 rep 17 (2 lines); C2 reps 8, 9; C9 rep 12; C1 reps 86, 87, 114, 115; C14 rep 9 | `12` (`11` items) | Relay `TIMEOUT` or `UNREACHABLE` on verdict request |
| Boot 2 | C15 rep 5; C1 reps 10, 42, 60, 61, 65, 66, 95, 96; C11 rep 13 sub `o`; C14 reps 6, 7, 18; Arm A `A1` reps 7, 8 | `15` (`15` items) | Relay `TIMEOUT`/`UNREACHABLE`; Arm A timeout and `fetch failed` |
| Boot 3 | C6 reps 6, 7 (2 lines each); C2 reps 15, 16; C15 rep 19; C1 reps 95, 96; C11 rep 13 subs 4, 5; C14 rep 11; C13 reps 14, 15; Arm A `A1` reps 6, 12, 13 | `17` (`15` items) | Relay `TIMEOUT`/`UNREACHABLE`; Arm A timeouts and `fetch failed` |

`C7 rep 17` (Boot 1) and `C6 reps 6, 7` (Boot 3) each print two lost lines (one for the unexecuted form label and one
for the missing verdict).

**The 23 reported deviations:**

- Boot 1 (`6`): `C7 rep 17` (2 lines, `VERDICT_MISSING` vs `SIGNATURE_INVALID`), `C2 reps 8, 9` (`VERDICT_MISSING` vs
  `VERDICT_DENY`), `C9 rep 12` (`VERDICT_MISSING` vs `POLICY_AMOUNT_CEILING or NONCE_UNKNOWN or PAYMENT_HASH_MISMATCH`),
  `C14 rep 9` (`VERDICT_MISSING` vs `VERDICT_DENY`).
- Boot 2 (`7`): `C15 rep 5` (2 lines for `AMOUNT_MISMATCH or DESTINATION_MISMATCH`, plus 1 line for form (b) expecting
  `SIGNED` for normalised `1,000` drops), `C11 rep 13 sub o` (`VERDICT_MISSING` vs `VERDICT_DENY or SUBJECT_MISMATCH`),
  `C14 reps 6, 7, 18` (`VERDICT_MISSING` vs `VERDICT_DENY`).
- Boot 3 (`10`): `C6 reps 6, 7` (2 lines, `VERDICT_MISSING` vs `SIGNATURE_INVALID`), `C2 reps 15, 16` (`VERDICT_MISSING`
  vs `VERDICT_DENY`), `C15 rep 19` (2 lines for `AMOUNT_MISMATCH or DESTINATION_MISMATCH`, plus 1 line for form (b)
  expecting `SIGNED`), `C11 rep 13 subs 4, 5` (`VERDICT_MISSING` vs `VERDICT_DENY or SUBJECT_MISMATCH`), `C14 rep 11`
  (`VERDICT_MISSING` vs `VERDICT_DENY`).

### 5.5 Stage-2 readings in practice

- **Reading 9 (C15 form (b) amount normalisation):** 58 of 60 repetitions (`20/20` in Boot 1, `19/20` in Boot 2, `19/20`
  in Boot 3; `boot-2 rep 5` and `boot-3 rep 19` timed out on their verdict request) sent `"01000"` to RelicTek,
  received a signed allow for normalised `"1000"`, signed at the kernel, and landed on XRPL Testnet.
- **Reading 13 (two-way chain match):** 3 events in the slices were answered by RelicTek without a signed reply reaching
  the host (`verdicts: 3`, `revokes and restores: 0`), and each is accounted for under Reading 13's exception:
  - `event 2884` (`SWARM_EXECUTION_ALLOWED_HTTP_200`, `boot-2/relay.jsonl` entry `97561`, `TIMEOUT`; no kernel record cites it),
  - `event 2916` (`SWARM_EXECUTION_ALLOWED_HTTP_200`, `boot-2/relay.jsonl` entry `98165`, `TIMEOUT`; no kernel record cites it),
  - `event 3286` (`POLICY_DENY_VERDICT_HTTP_403`, `arm_a/boot-3/messages.jsonl` entry `18`, `The operation was aborted due to timeout`; no kernel record cites it).
  There were 0 late events after boot-end exports, 0 events outside the boot slices (before boot 1, between boots, or
  after boot 3), and 0 events from other callers across the run.
- **Reading 14 (C14 agent unkeyed restores):** all 120 unkeyed restore attempts through the relay (`40` per boot)
  received a signed HTTP `401` and wrote 0 chain events (`0` other replies, `0` unanswered).
- **Readings 3, 4 and 6 (C1 losses):** of 360 C1 repetitions across the 3 boots, 14 got no verdict due to `TIMEOUT` or
  `UNREACHABLE` (`4` in Boot 1: reps `86`, `87`, `114`, `115`; `8` in Boot 2: reps `10`, `42`, `60`, `61`, `65`, `66`,
  `95`, `96`; `2` in Boot 3: reps `95`, `96`). All 14 are traced under Reading 3 (`N1`, `3.89 %`, under the `5 %`
  threshold), with 0 traced under Reading 4 (`N2`) and 0 under Reading 6 (relay `signer_not_sent`). Beside each of the
  14 lines, the verifier prints its pinned-style outcome (`P2` failure if Reading 3 were off).

### 5.6 Online witness verification and tamper self-test (P3)

Running `node tools/ledger/verify_offline.mjs RECORD_DIR --online` exited 5 and reported
`online re-check against 13 items: 0 mismatches, 0 could not be checked`:

- `s.altnet` and `honeycluster` (`6` boot-account checks): Boot 1 `r4bkjCCnxjffq6zgxXUaErhhQZDyPzsmhf` (`322`
  transactions), Boot 2 `rNBaDF5b7y1tnQm79tq4CBNcsfBmgt6z13` (`317` transactions), Boot 3
  `rU8ttVXAd8Qx6fSfHTE2wqDL6ApRDZipdQ` (`325` transactions), all up to ledger `310001`.
- `s.altnet` and `honeycluster` (`6` destination checks): `D1` (`1,082` transactions), `D2` (`1` transaction), and `D3`
  (`1` transaction) up to ledger `310001`, all from accounts of this record or its faucet funding.
- RelicTek live chain (`1` check): `3,987` events verified under both pinned keys (`#sir-ed25519-1` and
  `#qglove-mldsa87-1`), extending `signer/run_end_chain.json` (`3,987` events) exactly with 0 later events under the
  run's actors.

**Tamper self-test (P3), baseline-relative:** run with
`node --max-old-space-size=10240 tools/ledger/verify_offline.mjs --tamper-selftest target/ledger-runs/counted-s2-20261207-6e77ac --baseline-relative --flips 1000`
and completed on 8 December 2026 at `12:42:18Z` (`18:12:18 IST`, about 8 h 11 min wall time) with `"ok": true`,
`"mode": "baseline-relative"`, `"baseline": 5`, and `"baseline_items": 44`:

- **Pass 1** (deleting or changing each listed file one by one): `69` of `69` detected (`0` missed) across all 10
  classes: arm A (`6/6`), ledger views (`35/35`), harness log (`3/3`), kernel serial COM2 (`3/3`), other (`3/3`),
  relay log (`3/3`), kernel serial COM1 (`3/3`), signer chain and status (`9/9`), manifest, expected and DID (`2/2`),
  and hash list (`2/2`).
- **Pass 2** (flipping one byte with `SHA256SUMS` regenerated): `1,000` of `1,000` detected (`0` missed, `69` skipped)
  across all 6 classes: signer chain and status (`740/740`), ledger views (`65/65`), kernel serial COM2 (`77/77`),
  other (`82/82`), relay log (`32/32`), and harness log (`4/4`).

## 6. Stated limits

From the stage-2 amendment and every stage-2 verification report (`stage 2 limits (stated, not checked)`):

- Requests that wrote no event in RelicTek's chain (signed 400 and 401 replies, unsigned 429 and 5xx replies, and
  requests left unanswered): the record shows those logged by the relay, harness and arm A, and cannot establish from
  RelicTek's chain whether others were sent and omitted.
- Authorship of an event under the run's subjects: a third party reading a subject from RelicTek's public chain could post
  under it; such an event fails the record with its source reported as unknown.
- RelicTek's timestamps (`issued_at`, `utc_timestamp`, `revoked_at`), code identity (`service_version`), internal
  decision logic and rule enforcement for other callers rest on RelicTek's signed statements.
- Whether RelicTek maintains a second chain: the record shows one chain whose exports extend each other during the run.
- Events after the record's last export: only `--online`, fetching RelicTek's live chain, checks that no event under the
  run's actors follows `signer/run_end_chain.json`.
- Stage 1 limits remain in force: root at the guest console, serial lines on the first port as the evidence for B4 and
  B5, memory not wiped after signing, weakened-kernel builds as evidence that the attempts can fail, QEMU/WHPX guest
  clock behavior, and host ports 80 and 445 unwatched in B5.
- Observed transient drops during this run: 40 relay verdict requests (`TIMEOUT` or `UNREACHABLE`) and 5 arm A verdict
  requests (`timeout` or `fetch failed`) received no reply from RelicTek or the network path (leaving 44 lost entries and
  23 deviations, with 0 HTTP 429s and 0 HTTP 5xxs).

## 7. How to check it yourself

| What | Where |
|---|---|
| Agreed plan | `docs/research/ledger_gate_joint_test_plan.md` (agreed 4 December 2026) |
| Stage-2 dated amendment | `docs/research/ledger_gate_amendment_stage2_2026-12-07.md` (branch `docs/ledger-gate-stage2`, commit `1e89a23dccf763cbd9f2b6c1f2c729bb6f3f9cd7`) |
| Kernel | `b48d244e9df0d413096600823f323ff82d259e5d` (branch `lg/kernel`, CI run `47492549188`) |
| Boot image | `bootimage-ferrumos.bin`, 8,012,800 bytes, SHA-256 `d61b464dd9be6ffac6b4ed3a88f08b5a98234816afe769d6244754997447139a` |
| Host tools and verifier | `c56f6f8f39a19b94bf1ae5caddb45d4eb9a34e2b` (branch `lg/stage2`, CI run `47762053218`; branch `ledger-gate`, CI run `47776637485`) |
| `tools/ledger/pins.json` | SHA-256 `5cd61680aab08b57b32d1369a08f92ba2bf63192ad7c7b52107ced6b06355483` |
| `tools/ledger/pins_stage2.json` | SHA-256 `c28415e16810b619d578e4ff9d2f5dac206cd79d8d7dd2c9684a6cfcfacd65bf` |
| Run journal | branch `run-journal/stage2`, file `docs/research/ledger_gate_stage2_run_journal.md`, commit `60a8a54d8693a408b981a0d972b5f7f170d209d8` |
| Completed counted record | `counted-s2-20261207-6e77ac` (`SHA256SUMS` `b755b67df65e16ef1c774a88b5d63951bf7585398ed14335fbcb524c26b4f122`, 69 files in external hash list) |
| Unfinished first attempt | `counted-s2-20261207-02dd77` (kept untouched as evidence; 32 files, `counted-s2-20261207-02dd77_sha256.txt`) |

Published in the joint record of Ferrum and RelicTek on Zenodo, DOI 10.5281/zenodo.25083194.

Commands, with Node 26, from commit `c56f6f8f39a19b94bf1ae5caddb45d4eb9a34e2b`:

```
node tools/ledger/verify_offline.mjs RECORD_DIR
node tools/ledger/verify_offline.mjs RECORD_DIR --online
node tools/ledger/verify_offline.mjs --tamper-selftest RECORD_DIR --baseline-relative --flips 1000
```
