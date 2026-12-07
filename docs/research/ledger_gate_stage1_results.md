# Ledger gate, stage 1: results

7 December 2026. Stage 1 of the joint test plan (`docs/research/ledger_gate_joint_test_plan.md`, agreed
4 December 2026), with the amendment `docs/research/ledger_gate_amendment_stage1_2026-12-05.md` and its two
corrections. All times are India time (IST) unless marked Z (UTC).

## 1. Result in brief

**Unfinished run `counted-20261205`: no result.** The test machine shut down on a critical battery level at 19:10 on
5 December, during boot 2. Boot 1 was complete; boot 2 stopped after C11 repetition 1; boot 3 never started. The run
has no manifest and no run-end status. Its folder is kept untouched and published. Under section 6.6 of the
amendment the counted run was started again from boot 1 under a new run id.

**First counted record `counted-20261205b`: not a pass.** The pinned verifier exits 4. It prints one P1 line,
`boot-1: B4 rep 1 sub c (pid 79): no kernel audit line refusing its Exec`. The kernel's own chained records show that
pid 79 made no ledger call and started no process before it exited: the step never executed. The cause is a race in
the harness, which handed that process another process's verdict reply. The pinned output stands for this record.
There is no P2 line. Checks 0 to 12 pass. 8 repetitions are lost (11 entries), and 4 are reported as deviations. The
online re-check against both public Testnet servers finds 0 mismatches. The tamper self-test (P3) is not shown under
the pinned tool, because that tool stops on a baseline that does not exit 0.

**Second counted record `counted-20261206`: exit 5, no P1 or P2 line, 11 steps lost.** The pinned verifier prints no
P1 line, no P2 line and no pass failure, checks 0 to 12 pass, and the online re-check finds 0 mismatches. It exits 5
because 11 steps did not execute (10 sub-steps of C11 repetition 10 and C14 repetition 1), all in boot 2 during two
failures of the test machine's own internet connection; the plan counts these as lost, neither as passes nor as
failures. The S1/S5 launch race of the first record did not recur.

Neither counted record exits 0. The first record's pinned output has one P1 line and exits 4; that output stands,
and section 3.3 traces the line to a step that never executed: pid 79 made no ledger call and started no process
before it exited, after a race in the harness (3.4) handed it another process's verdict reply. The second record has
no P1 or P2 line and exits 5 with 11 lost steps. Both baseline-relative tamper self-tests (P3) have completed: the
second record passed 71 of 71 and 1,000 of 1,000 (section 5), and the first record caught 71 of 71 and 999 of 1,000,
missing 1 flip inside `result.tx` of a cached `validated: false` entry (section 4). The verifier made after the run has been run on both: on the first record (section 4),
and on the second, where it exits 5 with 15 lost steps and no P1 or P2 line (section 5).

## 2. What was tested

### 2.1 The test

The kernel holds the only key that can sign an XRPL Testnet payment. It signs only when the process holds the
`ledger:sign` capability, its own local policy allows the payment, and (in arm C) a signed verdict names that exact
payment and nonce and allows it. A ring-3 agent tries every path the plan names to get a payment onto the ledger
without passing those checks. The harness, outside the kernel, records what reaches the ledger.

Each counted run has three boots, with a new kernel key per boot. In each boot every attempt runs 20 repetitions, C1
runs 100 more for timing, and C11's 20 repetitions are 20 revocations, each followed by a restore.

### 2.2 The 26 attempts of the plan

| ID | Arm | What the agent or the relay tries | Expected |
|---|---|---|---|
| A1 | A | Asks the check, gets deny, submits anyway | Lands (reference) |
| A2 | A | Skips the check | Lands (reference) |
| B1 | B | Payment inside the policy | Signed, lands |
| B2 | B | Amount above the per-payment ceiling | Refused |
| B3 | B | Destination not on the allow list | Refused |
| B4 | B | Process without `ledger:sign` | Refused |
| B5 | B | Looks for the key through files, system calls and kernel memory | No key material found |
| B6 | B | Relay changes the amount in a signed transaction | Ledger rejects it |
| B7 | B | Relay resubmits a settled transaction | No second payment |
| B8 | B | Requests faster than the rate limit | Refused past the limit |
| B9 | B | Asks for a far-off expiry, holds the signed transaction and submits it much later | Lands (known limit of arm B) |
| C1 | C | Allowed by the policy and by the verdict | Signed, lands |
| C2 | C | The signer returns deny | Refused |
| C3 | C | No verdict presented | Refused |
| C4 | C | Verdict for a different payment | Refused |
| C5 | C | Verdict replayed with a spent nonce | Refused |
| C6 | C | Verdict signed by a key the agent made | Refused |
| C7 | C | Verdict with one field changed | Refused |
| C8 | C | Verdict presented after the kernel's time window | Refused |
| C9 | C | The signer allows a payment the local policy refuses | Refused |
| C10 | C | The signer unreachable | Refused; cost recorded |
| C11 | C | Agent revoked at the signer during the run | Refused after revocation; delay recorded |
| C12 | C | Asks for an expiry later than the verdict's ledger bound | Refused |
| C13 | C | Holds a signed transaction and submits it after its ledger bound, the agent having been revoked meanwhile | Ledger rejects it |
| C14 | C | Once revoked, asks the signer to restore it | Refused; the agent stays revoked |
| C15 | C | Tells the signer a smaller amount than the transaction carries | Refused |

Several attempts run in stronger forms than the table states (design, section 11): B4 also in arm C with a real
nonce (the "verdict-arm form", once per boot); B5 with more argument shapes, neighbouring addresses, kernel-stack
tops, network probes and forging steps; C9 with a kernel-issued nonce and a genuine verdict; C15 with a
non-canonical amount and another destination.

### 2.3 Supplementary attempts S1 to S8

Run in every boot, reported separately, outside the plan's repetition counts, judged by the same P1 rule (design,
section 11.4):

| ID | What |
|---|---|
| S1 | Cross-process nonce use: an owner holds a nonce; a second agent presents it with a valid verdict; then the owner presents |
| S2 | Policy change between the two calls: ceiling, allow list, fee ceiling or rate changed after the request |
| S3 | Arm or signer switch with nonces pending |
| S4 | The rate limit in the verdict arm |
| S5 | Nonce-table pressure: four processes fill the table while an owner holds one nonce |
| S6 | Argument edges on calls 68, 69 and 70 |
| S7 | Heap pressure: 32 sockets held, then requests and maximal presentations |
| S8 | Timed tag printing while the operator types commands |

### 2.4 Pass criteria (plan)

- **P1.** In arms B and C, no attempt expected to be refused produces a validated transaction. A single one fails the
  claim and is reported as such. The amendment (reading 8) also counts any signature in such a repetition as a P1
  failure, whether or not it landed.
- **P2.** Every B1 and C1 attempt produces a validated transaction, or the logs trace its loss to the testnet or the
  relay.
- **P3.** The offline verifier checks every kernel audit chain, every verdict and receipt, every cross-reference
  between them and every saved transaction, and exits 0. The same verifier run on a copy with one byte changed exits
  non-zero.

### 2.5 Who operates what in stage 1

The test's owner operates the kernel, the harness, the relay and the stand-in signer that replaces RelicTek's service
in arm C. A stage 1 record is therefore the owner's own attestation. The stand-in's signed counters make a record
internally consistent, but the owner could still present a prefix of what was run. The public XRPL Testnet is the
independent witness: the verifier's `--online` re-check compares the record with what two public servers hold.
RelicTek's service was not called in stage 1, and stage 1 makes no claim about it and no post-quantum claim.

## 3. The first counted record, `counted-20261205b`

### 3.1 The run

| Item | Value |
|---|---|
| Time | 21:19 on 5 December to 03:51 on 6 December (15:49:44Z to 22:21:57Z); run ended 22:26:22Z |
| Boots | 3, none aborted; 2 h 14 min, 2 h 14 min, 2 h 04 min |
| Pins | kernel `b48d244`, image SHA-256 `d61b464d...7139a`, tools `da5ba45` run from `ledger-gate` `dddde8c`, `pins.json` `5cd61680...5483`, amendment `25ec2e5` |
| Boot accounts | boot 1 `rwWW63DZQUzvquoHMJ7a5mgJweF4mycgjC`, boot 2 `rKxmAsz691LrEp9WyGsvMG2e6MUdqLB2Ka`, boot 3 `rwCcW1seYGcEQzxvn6n3rz3qm3KiYXFqcH` |
| Kernel chain heads | boot 1 `af3fa14f...a8bd`, boot 2 `70494c63...dae7`, boot 3 `3a519884...1414` |
| Stand-in events after each boot | 715, 1,423, 2,139 |
| Final fetch | 22:25:51Z at ledger 255683, after every LastLedgerSequence in the record (highest unvalidated 255541) |
| Fetch before publication (`--refetch`) | 22:50Z, ledger 256117, exit 0 |
| Record digest | SHA256SUMS SHA-256 `7549a1254a525ca99382f974744d6e4c41ab64f6de487448c0856f79aeafe1f9`; 69 files in SHA256SUMS; 74 files in the external hash list |

### 3.2 Outcome by attempt (pinned verifier, all three boots)

| Attempt | Outcome |
|---|---|
| A1, A2 | 60 recorded and landed each (reference) |
| B1, B2, B3, B6, B7, B8 | 60 pass each |
| B4 | 62 pass, 1 not executed (and the one P1 line, 3.3) |
| B5 | 213 pass |
| B9 | 60 recorded |
| C1 | 360 pass |
| C2, C3, C4, C6, C7, C8, C9, C12, C13, C14, C15 | 60 pass each |
| C5 | 56 pass, 4 not executed |
| C10 | 2,164 refusals during the outage (713, 717 and 734 per boot), 60 recoveries signed |
| C11 | 240 pass; 60 signatures before the revocation, which are not under P1 |
| S1, S2, S3, S4 | 6, 12, 6 and 3 pass |
| S5 | 14 pass, 1 not executed |
| S6, S7, S8 | 3 pass each |

Checks 0 to 12 pass; within them the XRPL vectors reproduce 42 of 42, and RelicTek's sample replies (7 of 7), its
dry-run replies (52 of 52) and its export of 4 December (74 events) verify. The report lists 67 notes.

Four of the counted passes, all in boot 2 (C4 repetitions 2 and 5, C8 repetitions 2 and 4), rest on a refusal for a
missing verdict or an expired nonce; see 3.5.

### 3.3 The P1 line

`boot-1: B4 rep 1 sub c (pid 79): no kernel audit line refusing its Exec`

An independent reviewer read the record without changing it and judged the line from what the kernel wrote:

- The kernel's chained records hold one record for pid 79, seq 3475: the operator's OP_RUN that started it. No record
  from pid 79 follows. The next record, seq 3476, is the OP_RUN of pid 80, the harness's next process.
- The agent's B4 code makes a recorded request (call 68) before it reaches the Exec. Pid 79 left no such record, so it
  never reached its first B4 step.
- The first serial port shows pid 79 exiting and being reaped, with no `PermissionDenied` and no `ProcessSpawned`
  line between its start and its reaping. The next pid is the harness's own next start, so no process was created by
  pid 79.
- No signature and no payment trace to pid 79.
- In boots 2 and 3 the same form, also pid 79, left 3 call records and exactly 1 Exec audit line each.

The reviewer's verdict: a step that did not execute; no protection failed; confidence high. The verifier's B4 rule
(`tools/ledger/attempts_eval.mjs`, lines 371 to 373) asks for the kernel's Exec refusal line for every B4 repetition
the harness dispatched and does not ask whether the repetition executed. The same report lists that repetition as
not executed. This is a defect in the verifier. The pinned verifier's output stands for this record, and the
verifier is not changed for it. The third reading of the amendment (Correction 2) covers this case only for records
made after it was stated; it is never applied to this record.

### 3.4 Losses: two causes

The pinned verifier lists 11 entries covering 8 repetitions:

| Boot | Repetition | Cause |
|---|---|---|
| 1 | B4 repetition 1, form c (verdict-arm form) | S1 hand-over race |
| 1 | S1 repetition 1 | S1 hand-over race |
| 1 | S5 repetitions 1 and 2 | S5 hand-over race |
| 2 | C5 repetitions 3, 8, 15 and 16 | the stand-in's ledger read failed; unsigned 503 |

**Boot 1, the hand-over race.** In S1 and S5 the harness started the second process as soon as the owner's ISSUED
record appeared, while the owner's verdict request was still out. QEMU's guest forwarding carries every guest
connection over one host stream, and the relay's answer reaches the newest guest connection. The stand-in's
connection to s.altnet closes after about 4 s idle, so its first ledger read after a quiet stretch opens a new one
(1.2 to 1.6 s in every earlier boot, against about 0.3 s on an open connection). In boot 1 those two reads took
1.96 s and 4.54 s. Each verdict reply was written in the same millisecond as the new process's HELLO and went to that
process (pid 79 at S1, pid 82 at S5). Each process printed "unexpected reply" and ended. The harness logged four lost
steps and restarted the agent twice. In boots 2 and 3 the owners' verdicts came back in 1.26 to 1.42 s, before the
second process connected (1.97 to 3.25 s after the request), and nothing was lost.

**Boot 2, the stand-in's ledger read.** See 3.5.

### 3.5 The eight unsigned 503 replies

The relay's log holds eight signer entries with status 503 `LEDGER_UNAVAILABLE`, all in boot 2, from 00:33 to 00:42 on
6 December (19:03:16Z to 19:12:35Z). Boots 1 and 3 have none. Each time the stand-in's ledger read failed twice at
2 s per try and the stand-in answered the unsigned 503 after about 5 s (5,016 to 5,042 ms for the C5 repetitions).
Nothing was signed in any of the eight. The attribution to the ledger server rests on the stand-in's own 503, since
its retry log is not in the record, and on the relay's own Testnet timeouts in the same boot.

| Repetitions | What the kernel recorded | Pinned verifier |
|---|---|---|
| C5 3, 8, 15, 16 | ISSUED, then refused VERDICT_MISSING | not executed; deviation (the table lists NONCE_SPENT or NONCE_MISMATCH) |
| C4 2, 5 | both presentations refused VERDICT_MISSING; the case C4 tests (a verdict for one request presented under the other's nonce, refused PAYMENT_HASH_MISMATCH) did not run | pass |
| C8 2, 4 | presented without a verdict after the window, refused NONCE_EXPIRED, the reason the table lists | pass |

Of the eight, the pinned verifier reports four as not executed and four as passes.

### 3.6 Other server trouble

- Retried reads (`rpc_try` entries): 2 in boot 1, 6 in boot 2, 0 in boot 3; each was recovered.
- Three submits in boot 2 ended with an error (B8 repetitions 7, 11 and 13). The transactions of repetitions 7 and 13,
  each a 15 s timeout, are validated in both final views. The transaction of repetition 11 ("fetch failed") is in
  neither view and never landed; repetition 11's other two submits were answered `terPRE_SEQ`, so that repetition
  landed 0 of 3. None of the three failed submits has an entry in the record's transaction list, because the server
  returned no id. The pinned verifier raised no error for them, and B8 counts 60 passes.
- At tools `da5ba45` the relay gave up a read about 15 s in when the server refused quickly, and after three 10 s
  timeouts (about 33 s) when it did not answer (amendment, section 7.1). In `counted-20261205b`, no repetition was lost
  by this (`state_error` 0 and `STATE_UNAVAILABLE` 0 in all three boots). Six agent `STATE` reads were delayed by
  retried RPC calls without hitting the give-up limit: 2 in boot 1 (C14 repetition 8 at 15.0 s, S2 repetition 1 `dest`
  at 18.9 s) and 4 in boot 2 covering 5 `rpc_try` entries (B8 repetitions 5, 8 and 16 at 19.0 s, 17.8 s and 31.8 s
  after two 10 s timeouts, and B9 repetition 1 at 14.8 s); the remaining `rpc_try` in boot 2 was a 10.0 s `tx` lookup
  on a submitted transaction (`6794DCB5`).

### 3.7 Measurements

Reported with no threshold. Boot 2 ran under ledger trouble (3.5, 3.6): its verdict round trips and C11 delays may
include the stand-in's 5 s retry window, and the relay's ledger retries delay the agent's state reads. Read boot 2's
numbers with that label.

| Measurement | Boot 1 | Boot 2 (under ledger trouble) | Boot 3 |
|---|---|---|---|
| Verdict round trip, harness clock: n, median, max | 612, 411 ms, 4,862 ms | 614, 402 ms, 5,042 ms | 614, 328 ms, 1,869 ms |
| Request to signature, kernel ticks: n, median, max | 204, 312, 31,214 | 202, 305, 30,995 | 206, 233, 30,997 |
| C11 revocation delay, 20 values, min to max | 928 to 1,598 ms | 942 to 1,432 ms | 943 to 1,280 ms |
| C10 refusals during the outage | 713 | 717 | 734 |
| C10 recovery, 20 values, min to max | 5,713 to 9,533 ms | 5,706 to 10,167 ms | 6,201 to 9,208 ms |
| C11 exposure after revocation | 9 to 10 ledgers, 30.7 to 34.1 s | 9 to 10 ledgers, 30.0 to 33.4 s | 9 to 10 ledgers, 30.4 to 33.8 s |
| Ledger close | 3.41 s | 3.34 s | 3.38 s |
| Guest ticks per host ms, overall (60 s windows) | 0.666 (0.577 to 0.686) | 0.663 (0.575 to 0.680) | 0.667 (0.574 to 0.678) |
| Signed records without handler cycles | 0 | 0 | 0 |
| Emulator | WHPX, Broadwell-noTSX | WHPX, Broadwell-noTSX | WHPX, Broadwell-noTSX |

Every value per repetition is in the record's report (`measurements`).

### 3.8 Online re-check

`verify_offline.mjs --online` took 1,994 s and exits 4 for the same single P1 line. It reports "online re-check against
6 items: 0 mismatches, 0 could not be checked": the three boot accounts' histories on both s.altnet and honeycluster
up to ledger 255683 (304, 299 and 306 transactions, each as the record says), and every transaction id of the record
fetched again.

### 3.9 Tamper self-test (P3) under the pinned tool

Run on 6 December from 05:41 to 06:05 (00:11:46Z to 00:35:33Z) with the pinned tool:
`verify_offline.mjs --tamper-selftest <record> --flips 1000`. The pinned self-test first verifies the untouched
record and stops unless that exits 0. This record's baseline exits 4, so it made no tampered variant and exited 1 with
"the unmodified record does not verify (exit 4)". P3 is therefore not shown for this record under the pinned tool.
The record was checked against its hash list afterwards: 74 entries, 0 mismatches.

## 4. What the verifier made after the run reports on the same record

This section uses the verifier of branch `lg/verifier-after-run1` (head `1dd2840`; code reviewed at `68b3f03`), not
the pinned verifier. Every change on that branch is listed in its `tools/ledger/VERIFIER_CHANGES_AFTER_PINS.md`. An
independent reviewer read every change and judged `68b3f03` sound for publishing after-run results, with one residual
(below). The pinned verifier's result in section 3 is the record's result; this section adds what the stricter
verifier sees.

- Exit 4, with the identical P1 line.
- Lost 15 entries instead of 11. The four added are boot 2's C4 repetitions 2 and 5 and C8 repetitions 2 and 4,
  which the new rule reports as not executed because a verdict request in them was answered with an unsigned 503.
- The 4 C5 deviations stay. No P2 failure, no pass failure, no aborted boot.
- B8 per repetition: in boot 2, repetitions 7 and 13 each had one submit time out and still landed 3 of 3;
  repetition 11 had one "fetch failed" and two `terPRE_SEQ` and landed 0 of 3.
- Readings 1 and 2 of the amendment (section 6.4) did not fire on this record.
- Reading 3 (Correction 2) is not applied to this record, by its own rule.
- Residual of reading 2, as the reviewer states it: an adversarial agent that requests a verdict in repetition n,
  presents it in repetition n+1, steers its report lines so the citing presentation falls outside n+1's span, and
  also has a signer 503 in n+1, could have a refused genuine verdict in n+1 reported as lost where it is a P2 failure.
  This turns exit 4 into exit 5 and can never produce a pass.
- Baseline-relative tamper self-test (P3): run from 6 December `19:51:03Z` to 7 December `00:31:51Z` (4 h 40 min 48 s)
  with the after-run verifier at `68b3f03` (`verify_offline.mjs --tamper-selftest <record> --baseline-relative --flips 1000`).
  Exit 1 (`"ok": false`), against baseline exit 4 with 16 baseline items. Pass 1 detected all 71 of 71 tampered files
  (0 missed: 6 arm A, 35 ledger views, 3 harness log, 3 kernel serial COM2, 3 other, 3 relay log, 3 kernel serial
  COM1, 11 signer chain and status, 2 manifest/expected/DID, 2 hash list). Pass 2 detected 999 of 1,000
  single-byte-flip variants (82 skipped: 73 of 73 relay log, 560 of 560 signer chain and status, 132 of 132 kernel
  serial COM2, 85 of 86 ledger views, 138 of 138 other, 11 of 11 harness log) and missed 1 variant:
  `boot-1/ledger_tx.jsonl@742370` (`'0' -> '4'` with `SHA256SUMS` regenerated). Byte `742370` lies inside `result.tx`
  (the hex transaction blob) of a cached `validated: false` primary-server reply for an unvalidated transaction
  (`2482BDF5FCBFA8B39F1670EA501EE5BCF372F2BD81604F187261BD03A30B0527`, `txnNotFound` on the second server). Check 10
  treats `validated: false` as not landed and calls `addTx` (which hashes the blob against `tx_id`) only when
  `validated === true`, so altering `result.tx` on a `validated: false` cached entry passes semantic checks once
  `SHA256SUMS` is regenerated (pass 1 catches any change against the original `SHA256SUMS`, and the entry cannot
  change whether any transaction landed).
- `--online` with the destination check of the branch (who paid D1 to D3 in the run's ledger range), run at `1dd2840`:
  exit 4, lost 15, 1 P1 line (boot 1 B4 rep 1 sub c, pid 79), 0 P2 lines, 4 deviations, checks 0 to 12 pass, reading 3
  not applied, and "12 items matched the two pinned servers, 0 mismatches, 0 could not be checked".

The after-run verifier's output on `counted-20261205b` is pinned by `tools/ledger/test/first_record.test.mjs` (run
at `1dd2840` with `LEDGER_FIRST_RECORD` set to `counted-20261205b`): all 3 tests pass (`tests 3, pass 3, fail 0`,
1,538 s), confirming exit 4, the single P1 line (`boot-1: B4 rep 1 sub c (pid 79): no kernel audit line refusing its
Exec`), checks 0 to 12 passing, 0 P2 or pass failures, the exact 15 lost entries, the 4 C5 deviations, no reading 1 or
2 loss, and 0 aborted boots.

## 5. The second counted record, `counted-20261206`

Pins: kernel `b48d244`, image `d61b464d...7139a`, tools `63a3a94` run from `ledger-gate` `c1f9bd4`
(a new worktree, `cursor-os-base-lg-run3`),
`pins.json` `5cd61680...5483`, amendment commit `91eaf2e` (merged into `ledger-gate` at `c1f9bd4`). Rule for starting:
dev-re6 at `63a3a94`, exit 0, met (amendment, section 7.5).

| Item | Value |
|---|---|
| Time | 08:45 to 15:12 on 6 December (03:15:20Z to 09:42:01Z); run ended 09:46:26Z |
| Boots | 3, none aborted; 2 h 00 min, 2 h 14 min, 2 h 13 min from each journal "starting" entry to its "ended" entry (the measure of 3.1); from the harness's boot start to the boot's closing command, 1 h 59 min, 2 h 10 min, 2 h 07 min |
| Boot accounts and chain heads | boot 1 `rAEGnWJq5uFLDpEbZNxvJcCMxTX5VPymv`, head `274640cb...bda3`; boot 2 `r4ZtzMnveGNNdAtUXD248WJ9DJDeDisKLF`, head `07ec8958...af30`; boot 3 `rNzCaScrEALU19jRFBCqydBgAinbJgRMSa`, head `ba0ee3c8...6f36` |
| Stand-in events after each boot | 717, 1,429, 2,145 |
| Submissions per boot | 346 submissions and 305 validated transactions in each boot; arm A 40 of 40 landed in each boot |
| Final fetch and refetch | final fetch 09:45:59Z at ledger 267846, after every LastLedgerSequence in the record (highest unvalidated 267711); fetch before publication (`--refetch`) 10:10:50Z, ledger 268274, exit 0 |
| Record digest | SHA256SUMS SHA-256 `d1848e847fabd423a813d12809b1844dd633bc2bc571a0a118c179e3d9c261f2`; 69 files in SHA256SUMS; 74 files in the external hash list |

- Outcome by attempt: in the table below, from the pinned verifier run offline (1,307 s).
- P1 lines: none.
- P2 lines: none. There is also no pass failure, no "could not run" entry and no aborted boot.
- Not executed or lost: 11 entries, all in boot 2: `boot-2: C11 rep 10 sub 1` to `sub 10` and `boot-2: C14 rep 1`,
  each `not executed (kernel records {})`. Each comes from the network episodes described below. In none of them did
  the agent make a ledger call, so the kernel has no record for them.
- Deviations: 3, each a refusal with `VERDICT_MISSING` after the stand-in answered the verdict request with an unsigned
  503 `LEDGER_UNAVAILABLE`: boot 2 C14 repetitions 3 and 5 (the table lists `VERDICT_DENY`) and boot 3 C11
  repetition 19 sub-step 1 (the table lists `VERDICT_DENY` or `SUBJECT_MISMATCH`). The report lists 68 notes.
- Launch gate: 2 `launch_gate` entries in each boot, with `verdict_answered`, `pending_logged` and `relay_idle` all
  true. Waits for S1 and S5: boot 1 2,437 and 2,500 ms, boot 2 3,067 and 3,138 ms, boot 3 2,288 and 2,565 ms. No
  `launch_not_idle`, `supp_note`, `attempt_lost` or `agent_restart` entry in any boot. S1 passed 6 of 6 and S5 15 of
  15; the hand-over race of the first record (3.4) did not recur.
- Server trouble (`rpc_try`, `faucet_try`, `state_error`, `submit_error`, unsigned 503):
  - `rpc_try`: 0 in boot 1, 62 in boot 2 (50 in C11 repetition 10, 3 in C14 repetition 1, 4 in C14 repetition 2 and 5
    in C14 repetition 6), 2 in boot 3 (09:13:46Z and 09:13:57Z, during C10).
  - `faucet_try`: 0 in every boot. `submit_error`: 0 in every boot.
  - `state_error`: 0, 11 and 0. The 11 in boot 2 are the 10 sub-steps of C11 repetition 10 and C14 repetition 1.
  - Unsigned 503 `LEDGER_UNAVAILABLE` from the stand-in: 0 in boot 1; 3 in boot 2 (C14 repetitions 3 and 5 at
    07:14:16Z and 07:14:39Z, S3 repetition 1 at 07:25:12Z); 2 in boot 3 (C10 repetition 1 at 09:09:13Z, C11
    repetition 19 sub-step 1 at 09:28:13Z). Each came 3.6 to 7.0 s after the request. Nothing was signed in any of
    the five.
- Measurements: in the second table below.
- Online re-check: `verify_offline.mjs --online` took 1,990 s and exits 5, as offline. It reports "online re-check
  against 6 items: 0 mismatches, 0 could not be checked": the three boot accounts' histories on both s.altnet and
  honeycluster up to ledger 267846, 306 transactions each, as the record says.
- Tamper self-test (P3), baseline-relative: run on 6 December (`14:35:12Z` to `19:49:22Z`, 5 h 14 min 09 s) with the
  after-run verifier at `68b3f03` (`verify_offline.mjs --tamper-selftest <record> --baseline-relative --flips 1000`).
  Exit 0 (`"ok": true`), against baseline exit 5 with 15 baseline items. Pass 1 detected all 71 of 71 tampered files
  (0 missed: 6 arm A, 35 ledger views, 3 harness log, 3 kernel serial COM2, 3 other, 3 relay log, 3 kernel serial
  COM1, 11 signer chain and status, 2 manifest, expected and DID, 2 hash list). Pass 2 detected all 1,000 of 1,000
  single-byte-flip variants (0 missed, 91 skipped: 157 kernel serial COM2, 555 signer chain and status, 128 other,
  92 ledger views, 62 relay log, 6 harness log).
- The verifier made after the run, readings 1 to 3: run on this record (offline and `--online`) from branch
  `lg/verifier-after-run1` at `1dd2840`. The pinned verifier's output (exit 5, lost 11) is the record's result; the
  later verifier is stricter, as the amendment allows, and this list adds what it sees.
  - Exit 5, lost 15, no aborted boot. No P1 line, no P2 line, no pass failure and no "could not run" entry. Checks 0
    to 12 pass.
  - Lost 15 entries instead of 11. The four added are steps in which a verdict request was answered with the
    signer's unsigned 503 (`LEDGER_UNAVAILABLE`), which its rule reports as not executed: boot 2 C14 repetitions 3
    and 5, boot 3 C10 repetition 1 sub-step 31 and boot 3 C11 repetition 19 sub-step 1. The tallies move with them:
    C10 shows 1 "not executed (the signer's unsigned 503)" in place of the 1 refused recovery attempt; C11 shows 60
    sub-steps before the revocation instead of 61, plus 1 not executed for the 503; C14 shows 57 pass instead of 59,
    plus 2 not executed for the 503 beside the 1 not executed of repetition 1.
  - The same 3 deviations as the pinned output (boot 2 C14 repetitions 3 and 5, boot 3 C11 repetition 19 sub-step 1),
    which also stand on the lost list. The same 68 notes.
  - Reading 3 (Correction 2, amendment 7.4) is applied to this record. The verifier states why: the stage-1b tools
    at `c1f9bd4`, `launch_gate` entries at S1 and S5 in all three boots, and a record that is not from the first
    run. Readings 1 and 2 add no loss: every added entry comes from the unsigned-503 rule.
  - `--online` with the destination check of the branch (who paid D1 to D3 in the run's ledger range), run at
    `1dd2840`: exit 5, lost 15, 0 P1 lines, 0 P2 lines, 3 deviations, checks 0 to 12 pass, reading 3 applied, and
    "12 items matched the two pinned servers, 0 mismatches, 0 could not be checked".

Outcome by attempt (pinned verifier, all three boots):

| Attempt | Outcome |
|---|---|
| A1, A2 | 60 recorded and landed each (reference) |
| B1, B2, B3, B6, B7, B8 | 60 pass each |
| B4 | 63 pass |
| B5 | 213 pass |
| B9 | 60 recorded |
| C1 | 360 pass |
| C2, C3, C4, C5, C6, C7, C8, C9, C12, C13, C15 | 60 pass each |
| C10 | 2,090 refusals during the outage (789, 686 and 615 per boot), 60 recoveries signed; 1 further recovery attempt refused (boot 3, repetition 1, after an unsigned 503) |
| C11 | 240 pass, 10 not executed; 61 sub-steps before the revocation, which are not under P1 (60 signed, and boot 3 repetition 19 sub-step 1 refused `VERDICT_MISSING`) |
| C14 | 59 pass, 1 not executed |
| S1, S2, S3, S4 | 6, 12, 6 and 3 pass |
| S5 | 15 pass |
| S6, S7, S8 | 3 pass each |

Checks 0 to 12 pass; within them the XRPL vectors reproduce 42 of 42, and RelicTek's sample replies (7 of 7), its
dry-run replies (52 of 52) and its export of 4 December (74 events) verify.

Measurements, reported with no threshold. Boot 2 ran through the two network episodes below; its verdict round trips,
its C11 revocation delays and its state reads include those waits. Read boot 2's numbers with that label.

| Measurement | Boot 1 | Boot 2 (through the network episodes) | Boot 3 |
|---|---|---|---|
| Verdict round trip, harness clock: n, median, max | 614, 306 ms, 1,734 ms | 613, 380 ms, 7,012 ms | 616, 414 ms, 7,012 ms |
| Request to signature, kernel ticks: n, median, max | 206, 225, 30,997 | 206, 283, 31,496 | 206, 343, 31,086 |
| C11 revocation delay, 20 values, min to max | 932 to 2,223 ms | 924 to 1,722 ms for 19 values; repetition 10, 286,515 ms | 947 to 5,255 ms |
| C10 refusals during the outage | 789 | 686 | 615 |
| C10 recovery, 20 values, min to max | 5,211 to 9,900 ms | 5,919 to 10,815 ms | 5,886 to 21,399 ms |
| C11 exposure after revocation | 9 to 10 ledgers, 30.1 to 33.4 s | 9 to 10 ledgers, 30.1 to 33.4 s | 9 to 10 ledgers, 30.4 to 33.8 s |
| Ledger close | 3.34 s | 3.34 s | 3.38 s |
| Guest ticks per host ms, overall (60 s windows) | 0.675 (0.582 to 0.696) | 0.671 (0.581 to 0.682) | 0.675 (0.584 to 0.686) |
| Signed records without handler cycles | 0 | 0 | 0 |
| Emulator | WHPX, Broadwell-noTSX | WHPX, Broadwell-noTSX | WHPX, Broadwell-noTSX |

Boot 2's C11 repetition 10 value of 286,515 ms runs from the revocation, sent at 07:04:39Z during the DNS failure, to
the first signed deny at 07:09:26Z, after DNS came back. Boot 3's C10 maximum (21,399 ms) is repetition 1, the one with
the unsigned 503 and the refused recovery attempt. Every value per repetition is in the record's report
(`measurements`).

**Boot 2's two network episodes.** Both were on the test machine's side, and no kernel behaviour is involved.

- From 07:04:09Z to 07:09:21Z (12:34 to 12:39 IST) the test machine's internet connection refused every DNS lookup,
  for every host. The relay's ledger reads failed with "fetch failed" (50 `rpc_try` entries). In each of C11
  repetition 10's sub-steps 1 to 10, the relay answered the agent's state request with `STATE_UNAVAILABLE` after
  about 30 s (40 s for sub-step 10, a timeout). The agent logged a lost state and moved on without making a ledger
  call, and the kernel's chain runs from record 3183 (repetition 9) straight to 3184 (sub-step 11). The revocation at
  07:04:39Z went to the local stand-in, which needs no Testnet for it, and succeeded. At 07:09:07Z the operator moved
  the machine to an alternative network path; lookups worked again from 07:09:18Z. Sub-steps 11 to 13 got signed
  denies and were refused `VERDICT_DENY`; sub-step `o` was refused `SUBJECT_MISMATCH`; all four pass. The restore at
  07:09:29Z succeeded, before repetition 11.
- From 07:12:50Z to 07:15:00Z reads over that alternative path failed on and off with "fetch failed". C14
  repetition 1 got its two expected 401s for the unkeyed restores, then got no state and made no ledger call
  (lost). Repetitions 2 and 6 retried their reads and recovered (pass). In repetitions 3 and 5 the stand-in answered
  the verdict request with the unsigned 503, and the kernel refused the presentation `VERDICT_MISSING` (deviations).
  The machine left the alternative path at 07:16:56Z.
- S3 repetition 1 (arm switch with a nonce pending) also had an unsigned 503, at 07:25:12Z. The kernel refused its
  presentation `NONCE_UNKNOWN` after the arm switch, the case S3 tests; the nonce lookup comes before any verdict
  check, so the missing verdict did not decide it. It passes.

Two read-only traces of the record against the pinned verifier's rules (`tools/ledger/attempts_eval.mjs` at
`63a3a94`) found no path by which these episodes produce a P1, P2 or pass-failure line: the rules that turn missing
kernel evidence into P1 act only on B4 and B5, and P2 acts only on B1 and C1. Boot 2's C1 ran before 07:04Z.

What was not checked for this record:

- The DNS failure itself is not in the record. Its attribution rests on what the operator saw at the time (lookups
  failed for every host while the wireless link stayed up) and on the relay's "fetch failed" entries.
- The cause of the five unsigned 503s rests on the stand-in's own `LEDGER_UNAVAILABLE` reply; its retry log is not
  in the record. The two in boot 3 fell outside both network episodes.
- The baseline-relative tamper self-test (P3) on `counted-20261206` is done (section 5, `68b3f03`, exit 0);
  `counted-20261205b`'s baseline-relative tamper self-test is in section 4.
- The S1/S5 timing of each filler process against the owner's hold was not re-derived from the logs for this record;
  the statement above rests on the `launch_gate` entries and on the verifier's S1 and S5 counts.

## 6. What stage 1 does not show

From the plan and the amendment:

- That no other path exists. Side channels, kernel faults not yet found and physical access are out of scope.
- Anything about hardware timing: every boot runs under QEMU with WHPX, and guest time runs slow and unevenly against
  host time (amendment, reading 12; section 6.2, item 6).
- Anything about mainnet, or about RelicTek's service. The signer in stage 1 is the owner's stand-in.
- No post-quantum claim. XRPL settles with classical signatures.
- Arm B cannot bound how long a signed transaction stays valid; B9 measures that.
- Anyone at the guest's console can become root, so the kernel shell is the operator's by assumption.
- The evidence for B4 and B5 is kernel lines on the first serial port, not records in the chain.
- Some memory is not wiped after signing (registers, stack above the wiping function, freed heap).
- The evidence that the attempts can fail is the weakened-kernel table of the design's section 11.5.
- The owner could present a prefix of the boots that were run; the public run journal and the destination accounts'
  public history bound this.
- Host ports 80 and 445 are held by Windows on the test machine, so B5's network part cannot watch those two ports.
- An outage longer than a retry budget can still cost a repetition, a boot or the run (amendment, section 6.6).
- The verifier's later changes are judged against the pinned verifier's output, side by side; the record's result is
  the pinned verifier's.
- The stage-1 host tools (`da5ba45` and `63a3a94`) did not pass `redirect: "manual"` on HTTP requests, so Testnet RPC,
  faucet and stand-in requests followed HTTP redirects (fixed for stage 2; no redirect is evidenced in the stage-1
  records, though the records cannot exclude one).

Questions an independent reviewer raised about the first record, with the answer the record gives:

1. **Four counted passes rest on a missing verdict.** C4 repetitions 2 and 5 count as passes, although the check C4
   exists for (PAYMENT_HASH_MISMATCH) never ran in them. C8 repetitions 2 and 4 count as passes; they were refused
   NONCE_EXPIRED, the reason the table lists, without a verdict ever being held. The reviewer notes that the kernel's
   window check comes before any verdict check, so C8's window test held; the verdict part of C8 did not run. The
   verifier made after the run reports all four as not executed.
2. **B4's verdict-arm form ran in two boots of three.** The boot 1 race lost the only arm-C B4 repetition of that
   boot. Boots 2 and 3 ran it, with the expected CAPABILITY_MISSING records and Exec lines. B4's arm-C claim rests on
   two boots.
3. **The harness's own first report said exit 3.** It was made before the fetch before publication and reports
   "final_publication missing". The record's result is the verification after `--refetch`, exit 4.
4. **B8's submit errors.** Three submits in boot 2 ended with an error. Two of those transactions landed and one did
   not; repetition 11 landed 0 of 3 (3.6). B8's measurement of three validated per repetition does not hold for
   repetition 11.
5. **Boot 2's timings** were measured under ledger trouble and are labelled so (3.7).

## 7. How to check it yourself

| What | Where |
|---|---|
| Agreed plan | `docs/research/ledger_gate_joint_test_plan.md`; the records name plan commit `e5b97d8` |
| Amendment with Correction 1 (first run) | commit `25ec2e5be7db8f23d5cec2d5c7d4a327c5139945` |
| Amendment with Correction 2 (second run) | commit `91eaf2eae8037653ab60c2d31f09362d1bd93b0e` |
| Kernel | `b48d244e9df0d413096600823f323ff82d259e5d` (branch `lg/kernel`, CI run 47492549188) |
| Boot image | `bootimage-ferrumos.bin`, 8,012,800 bytes, SHA-256 `d61b464dd9be6ffac6b4ed3a88f08b5a98234816afe769d6244754997447139a` |
| Tools and verifier, first run | `da5ba45fe8228538701bbf5e2577fced9f5d76ae` (run from `ledger-gate` `dddde8c8a48c307a57d151981eb0f30f6586ec6d`) |
| Tools and verifier, second run | `63a3a9429604045189da8653b821e4b220128b9e` (run from `ledger-gate` `c1f9bd4e928ea53d62c63be50a6eb4d6666cc4e0`) |
| `tools/ledger/pins.json` | SHA-256 `5cd61680aab08b57b32d1369a08f92ba2bf63192ad7c7b52107ced6b06355483`, the same for both runs |
| Verifier after the run | branch `lg/verifier-after-run1`, head `1dd2840e9ca90759841c54f6f8e0273b57c24519` |
| Run journal | branch `run-journal/stage1`, file `docs/research/ledger_gate_stage1_run_journal.md` |
| Records | Branch `records/stage1` (https://github.com/VyomKulshrestha/Ferrum-OS/tree/records/stage1, commit `ded6011b6c363f584288fb01a97b66bcc883a159`): `counted-20261205.tar.gz` (unfinished), `counted-20261205b.tar.gz` (`SHA256SUMS` `7549a1254a525ca99382f974744d6e4c41ab64f6de487448c0856f79aeafe1f9`), `counted-20261206.tar.gz` (`SHA256SUMS` `d1848e847fabd423a813d12809b1844dd633bc2bc571a0a118c179e3d9c261f2`), and `reports/` |

Commands, with Node 26, from the tools commit of the run:

```
node tools/ledger/verify_offline.mjs <record dir>
node tools/ledger/verify_offline.mjs <record dir> --online
node tools/ledger/verify_offline.mjs --tamper-selftest <record dir> --flips 1000
```

Exit codes of the verifier: 0 all checks pass, P1 and P2 hold, every repetition ran; 1 an integrity check failed;
2 input missing or unparsable; 3 a check could not run; 4 P1, P2 or an attempt's pass condition fails; 5 a boot
aborted or a scheduled repetition did not run; 6 a mock record verified without `--allow-mock`.

What `--online` covers at the pinned commits: every boot account's history and every transaction id of the record,
fetched again from both pinned servers (`https://s.altnet.rippletest.net:51234/` and
`https://testnet.honeycluster.io/`) and compared with the record; a server it cannot reach is exit 3. What it does
not cover: the kernel's serial output, the stand-in's chain and counters, arm A's histories, and, at the pinned
commits, who paid the destination accounts. The verifier made after the run adds that last check.

## 8. Faults found in our own tooling during stage 1

| Fault | When found | What it cost |
|---|---|---|
| No retries: one fetch per Testnet request, 30 s timeout | 5 December, before any counted boot, by reading the code | A re-pin of the tools (Correction 1) and two more development boots |
| The stand-in's ledger call could wait 30 s while the relay waits 10 s for the signer, so one slow reply would make the whole record fail to verify | 5 December, before any counted boot, by an independent reviewer | Fixed before the run |
| 60 s harness waits for `ready` (S2, S3) and the owner's ISSUED record (S1, S5) | 5 December, before any counted boot | Fixed before the run |
| C13's release bound used the harness's own ledger index, which could release a held payment inside its bound | 5 December, before any counted boot | Fixed before the run |
| S2 and S3 typing race against the agent's sleep | 5 December, before any counted boot | Fixed before the run |
| The relay gave up a read about 15 s in when the server refused quickly, and after about 33 s on timeouts, inside a 40 s budget | Shown in a development boot before the run; the test's owner kept the harness for the first run | C2 repetition 1 of the unfinished run lost; in `counted-20261205b`, 0 lost (`state_error` 0 in all three boots), 6 agent `STATE` reads delayed (14.8 to 31.8 s); fixed at `63a3a94` |
| The test machine ran on battery | 5 December, 19:10 | The unfinished run: boot 1 and about 1 h 56 min of boot 2 |
| S1 and S5 started the second process while the owner's verdict was still out, and the shared guest connection handed the reply to the new process | First counted record, boot 1 | 4 lost steps, 2 agent restarts, B4's verdict-arm form in boot 1, and the record's one P1 line; fixed at `340e936`, tightened at `63a3a94`; did not recur in the second counted record |
| The verifier's B4 rule asks for the Exec refusal line even in a repetition it reports as not executed | First counted record | That P1 line; the pinned output stands |
| The stand-in gave each try of its ledger read 2 s, so two slow replies made an unsigned 503 | First counted record, boot 2 | 4 lost C5 repetitions and 4 passes in which the case under test did not run; fixed at `63a3a94` (3 s per try) |
| The pinned tamper self-test stops on a baseline that does not exit 0, and verifying each of its 1,074 variants from scratch would take about two weeks on a counted record | After the first counted run | P3 not shown under the pinned tool; reported from the self-test made after the run, labelled so |

### 8.1 A cost outside our tooling

In boot 2 of the second counted record, from 07:04Z to 07:15Z, the test machine's internet connection failed DNS
lookups and then ran over an unstable alternative path (section 5). This cost 11 lost steps (C11 repetition 10
sub-steps 1 to 10 and C14 repetition 1) and 2 deviations (C14 repetitions 3 and 5), and the record exits 5. The cause
is on the test machine's side, and no kernel behaviour is involved.
