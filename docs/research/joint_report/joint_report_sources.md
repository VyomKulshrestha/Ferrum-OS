# Joint report: where every number comes from

Working file for `joint_report.tex` (draft of 10 December 2026). Each row names the source file and line, or the
command or method used for a count made from the record files.

Short names:

- `PLAN` = `docs/research/ledger_gate_joint_test_plan.md` (commit `e5b97d8`)
- `AM1` = `docs/research/ledger_gate_amendment_stage1_2026-12-05.md` (branch `docs/ledger-gate-spec`)
- `AM2` = `docs/research/ledger_gate_amendment_stage2_2026-12-07.md` (commit `1e89a23`)
- `D1` = `docs/research/ledger_gate_stage1_design.md`
- `R1` = `docs/research/ledger_gate_stage1_results.md` (branch `docs/ledger-gate-spec`)
- `R2` = `docs/research/ledger_gate_stage2_results.md` (local commit `f10c393` on `docs/ledger-gate-stage2`)
- `VER` = `tools/ledger/verify_offline.mjs` at tools commit `c56f6f8`; `S2V` = `tools/ledger/STAGE2_VERIFIER.md` there
- `OUT/` = the verifier outputs kept beside the records (`counted-b.*` first stage-1 record, `counted-c.*` second
  stage-1 record, `counted-s2-20261207-6e77ac.*`, `dev-s2-*`, `s2dev-dev-s2-20261206-55fa56.*`); the stage-1 and
  stage-2 text reports are also in the bundles' `reports/` folders
- `REC1a` = record `counted-20261205b`, `REC1b` = `counted-20261206`, `REC2` = `counted-s2-20261207-6e77ac`,
  `REC2u` = `counted-s2-20261207-02dd77` (the record folders as sealed; the same files are in the archives)
- `J1`, `J2` = `docs/research/ledger_gate_stage1_run_journal.md` (`run-journal/stage1`) and
  `docs/research/ledger_gate_stage2_run_journal.md` (`run-journal/stage2`)
- `PUB1`, `PUB2` = `README.md` and `ARCHIVE_SHA256SUMS.txt` of `records/stage1` (`ded6011`) and `records/stage2`
  (`e22fd3b`, local)
- `AGR` = `signer/agreements.txt` in REC2 (RelicTek's confirmations and the lock message of 13:14Z)

Counts marked "count" were made with a read-only Node script over the record's JSON-lines files (one parse per line,
grouped by the fields named). They are not printed by the verifier.

## Abstract and headline numbers

| Claim in the report | Value | Source |
|---|---|---|
| Plan attempts 20 per boot, C1 120 per boot, S1 to S8 once per boot in 17 steps | 20; 120; S1 2, S2 4, S3 2, S4 1, S5 5, S6 1, S7 1, S8 1 | count: REC2 `boot-N/harness.jsonl` entries `kind: "run"`, distinct `rep` per `attempt`, and distinct `rep/sub` for S1 to S8 (same in all three boots); verifier tallies OUT/counted-s2-20261207-6e77ac.verify.txt 182-217 |
| Who makes A1/A2, B6/B7 | host agent; relay | PLAN 65, 86-87; D1 36-52 (components table); REC2 `boot-N/harness.jsonl` `kind: "arm_a"` |
| B4 63, B5 213 entries | | OUT/...6e77ac.verify.txt 183, 190 |
| Exit code meanings | | VER 17-30 and 1374-1378 |
| First stage-1 record exit 4, one P1 line | | OUT/counted-b.verify.txt 1, 58, 99 |
| Second stage-1 record exit 5, 11 lost | | OUT/counted-c.verify.txt 1, 58, 97 |
| Stage-2 record exit 5 offline and online; P1 0, P2 0, pass failures 0, cannot run 0, aborted 0, lost 44, deviations 23 | | OUT/...6e77ac.verify.txt 1, 220, 261, 306; .online.txt 1, 306-308; .verify.json array lengths |
| 14 P2 lines and exit 4 without reading 3 | | OUT/...6e77ac.verify.txt 15 and the 14 C1 loss lines ("pinned-style outcome is: P2"); VER 1374-1378 |
| Online 13 items, live chain 3,987 events | | OUT/...6e77ac.online.txt 2, 307; R2 252-255 |
| Self-test results, all three records | | OUT/counted-s2-20261207-6e77ac.tamper.txt 12-25, 108; OUT/counted-c.tamper.txt 12-25, 108; OUT/counted-b.tamper.txt 12-27, 112 |
| Baseline-relative mode introduced after the first stage-1 run, not in AM2 | | AM1 544-553 (Correction 2, section 7); `grep -ci "tamper\|self-test"` on AM2 gives 0 |

## Section 1 and Section 2

| Item | Source |
|---|---|
| Claim, arms, P1 to P3, out of scope | PLAN 5, 36-42, 63-69, 106-112 |
| P1 extension to any signature | AM1 55-61 (reading 8) |
| Baseline record, DOI, date | PLAN 188 |
| Kernel design statements (key, calls 68 to 70, nonce, verdict checks, audit record per call 68 or 69) | D1 36-52, 125-180, 388-415; PLAN 57-60 |
| Policy profile including 256 per 10 s for C13 and S5 | D1 612-621, 885-888 |
| Ledger servers, emulator | AM2 34-35 |
| Table 1 pins | AM2 19-31; PLAN 179-190; R1 509-516 |
| Manifest `harness_commit` and `plan_commit` | REC1a, REC1b, REC2 `manifest.json` (`harness_commit` = `dddde8c...`, `c1f9bd4...`, `c56f6f8...`; `plan_commit` = `e5b97d8...`) |
| `tools/ledger` identical between pinned and manifest commits | `git diff --stat da5ba45 dddde8c -- tools/ledger` and `git diff --stat 63a3a94 c1f9bd4 -- tools/ledger`: both empty; with `-- tools scripts` each differs in `scripts/verify_ledger_attempts.mjs` only |
| `b48d244` is the pinned commit, not the head of `lg/kernel` | `git log -1 --format=%h lg/kernel` gives `fb46b88` |

## Section 3

| Item | Source |
|---|---|
| Table 2 rows | PLAN 77-104 (wording shortened in B9, C12, C13; C10 and C15 annotated); S1 to S8 from D1 1007-1022 |
| "Refused by" column | REC2 `expected.json`, field `refuser` of each entry of `attempts` |
| Eight scratch builds (W1 to W4, WD, WS1 to WS3), W1 validated on a mock ledger, deleted after the runs; the ninth case the earlier kernel at `11b06db` lacking latch, IOPL 0 and path escaping | D1 1024-1045 (row at 1040); `git branch -r --contains 11b06db` lists `origin/ledger-gate`, `origin/lg/host` and others |
| Harness revokes per boot: C11 20, C14 20, C13 1 | count: REC2 `boot-N/harness.jsonl` `kind: "revoke"` first tries by `attempt`, same in each boot |
| Reference [6] commit | `git log -1 origin/docs/ledger-gate-spec -- docs/research/ledger_gate_stage1_design.md` gives `71acf3b` |
| 64 fault tests | `git show c56f6f8:tools/ledger/test/bad_records.test.mjs`, count of top-level `test(` calls = 64 |
| Development record with a P1 line | OUT/dev-s2-20261206-45c953.verify.txt (line starting `P1:`) |

## Section 4

| Item | Source |
|---|---|
| Table 3 commit times | `git log --date=iso-strict` with `TZ=UTC`: `e5b97d8` 14:54:21Z 4 Dec; `25ec2e5` 09:09:43Z 5 Dec; `91eaf2e` 03:11:10Z 6 Dec; `1e89a23` 13:23:26Z 7 Dec |
| Unfinished stage-1 run 09:39:46Z to 13:40Z | J1 53, 56-57 |
| First stage-1 record 15:49:44Z to 22:26:22Z on 5 Dec | J1 74, 80 |
| Second stage-1 run start, Correction 2 four minutes before | J1 commit `397fa89` 03:15:08Z; REC1b `boot-1/harness.jsonl` `boot_start` 03:15:31Z; `91eaf2e` 03:11:10Z |
| Second stage-1 record end 09:46:26Z | R1 326 |
| Lock message 13:14Z acknowledging `7adf66a` | AGR (lock section) |
| `7adf66a` against `1e89a23`: 17 lines | `git diff -M --stat 7adf66a 1e89a23` (8 insertions, 9 deletions; header, CI run id, DID re-fetch time, start date) |
| Stage-1 journal "starting" before boot | J1 commit `722fae8` 18:04:07Z; REC1a `boot-2/harness.jsonl` `boot_start` 18:09:30.599Z |
| Table 4 (stage-2 journal lag) | J2 `git log --date=iso-strict` (UTC): `3a1d211` 13:26:38Z, `ca4766f` 15:43:53Z, `bcbeceb` 18:22:30Z, `d8025c9` 18:30:08Z, `ae444a2` 20:53:11Z, `7d9a8f3` 23:01:11Z, `29aaeec` 01:09:20Z, `ad43ffe` 02:25:41Z; boot starts from `boot-N/harness.jsonl` `kind: "boot_start"` in REC2u (13:25:47.394Z, 15:37:20.949Z, 17:50:46.647Z) and REC2 (18:29:28.021Z, 20:40:48.567Z, 22:51:23.244Z) |
| Readings stricter only, not applied backwards | AM1 96-100; R1 178-180; AM2 152-153 |
| Checks 0 to 12 | VER comments at 321 (check 1), 343 (check 0), 530 (check 2), 592 (check 12), 635 (3), 662 (4), 711-764 (5), 778 (6), 830 (7), 906 (8), 963 (10), 1205 (9), 1280 (11); D1 1089-1097 |
| Stage-1 development boots `dev-re1` to `dev-re6` | J1 "Development boots" section; OUT/dev-re*.console.txt |
| The 16 items | AGR items 1-16 |
| No statement from RelicTek after the run | AGR is dated 7 December; we hold no later written statement from RelicTek |
| dev-re1 to dev-re6 named; journal lists the last three | AM1 (`grep -o "dev-re[1-6]"` finds dev-re1 to dev-re6, also on `origin/docs/ledger-gate-spec`); J1 lists dev-re4, dev-re5, dev-re6 only |
| Start rule "among its conditions" | AM2 470-504 (five conditions; item 3 at 501) |

## Section 5 (stage 1)

| Item | Source |
|---|---|
| Table 5 | OUT/counted-b.verify.txt 1-15, 58-75, 99; OUT/counted-c.verify.txt 1-15, 58-73, 97; OUT/counted-b.online.txt 1, 100; OUT/counted-c.online.txt 1, 98; OUT/counted-c.after.txt 1, 104; R1 281-282, 307-309, 370-385 (after-run, 12 online items); tamper files as above; R1 133, 332 |
| P1 trace facts | REC1a `boot-1/ledger_chain.jsonl` lines 3476-3477 (seq 3475 pid 79 `OP_RUN`, seq 3476 pid 80 `OP_RUN`); `grep -c '"pid":79,'` gives 1, 4, 4 in boots 1 to 3; `boot-1/serial.log` 7429-7435; `boot-2/serial.log` 7434-7444 |
| Race cause, losses, after-run additions | R1 184-201, 207-219, 282; B8 rep 11 R1 224-228; B4 arm C form in 2 boots R1 495-497 |
| Second record failure windows | count: REC1b `boot-2/relay.jsonl`: 62 `rpc_try` (first 07:04:09.452Z, last 07:15:00.198Z; largest gap 07:08:56.400Z to 07:12:50.116Z), 11 `state_error` (07:04:39.547Z to 07:13:17.154Z; the one at 07:09:21.342Z ends the first window); 70 lines containing "fetch failed" |
| DNS as the operator's observation | R1 431-438, 455-456 |
| After-run additions on the second record | R1 372-375 |
| Missed byte and its explanation | OUT/counted-b.tamper.txt 20-23; R1 299-306 |
| Fix in stage 2 | AM2 385-389 (reading 23) |

## Section 6 (stage 2)

| Item | Source |
|---|---|
| Signer's rule | AM2 37-46; AGR item 5 |
| Table 6 | R2 74-88; OUT/dev-s2-*.verify.txt and .online.txt headers and `deviations`/`P1:`/`ABORTED` lines; 55fa56 offline at `8a2f26f`: OUT/s2dev-dev-s2-20261206-55fa56.verify.txt (exit 0); online at `8a2f26f`: OUT/s2dev-dev-s2-20261206-55fa56.online.txt 1-2 and last lines (exit 3, 8 items, 1 could not be checked: "the pins file names no chain export URL"); online at `fd97192`: OUT/dev-s2-20261206-55fa56.online-fd97192.txt (exit 0, 9 items) |
| Unfinished run | R2 92-108; REC2u last lines; count: REC2u `boot-1/relay.jsonl` `kind: "signer"` status 0: 14 verdict requests and 2 restore requests; `boot-2`: 20 verdict requests |
| Table 7 | R2 123-127; J2 entries for 6e77ac; OUT/...6e77ac.verify.txt 5-7 |
| Kernel records signed/refused per boot and by reason | count: REC2 `boot-N/ledger_chain.jsonl`, `local_decision` and `reason_code` (362/1,693; 357/1,698; 363/1,699; totals 1,082 and 5,090) |
| C10 accounts for 2,083 `VERDICT_MISSING` | OUT/...6e77ac.verify.txt 203; REC2 `expected.json` C10 `reasons: ["VERDICT_MISSING"]` |
| Table 8 | OUT/...6e77ac.verify.txt 182-217; OUT/counted-b.verify.txt 20-56; OUT/counted-c.verify.txt 20-56 |
| Losses by cause | R2 193-197; count: REC2 `boot-N/relay.jsonl` `kind: "signer"` without `request.action`: status 0 = 13, 14, 13 (40); double-unanswered repetitions from the lost list against those counts (11 items vs 13 in boot 1, 13 vs 14 in boot 2, 12 vs 13 in boot 3); REC2 `boot-N/harness.jsonl` `restore` tries with status 0: 1, 4, 1; `chain_export` with `which: "lookup"` and status 0: 1, 0, 1 |
| 45 verdict requests without a reply to us: 40 relay, 5 arm A; 3 answered per the chain; 42 unknown | count: relay status 0 as above (13 + 14 + 13 = 40); REC2 `arm_a/boot-N/messages.jsonl` entries with status 0 or an error: 0, 2, 3 (5); OUT/...6e77ac.verify.txt 12-14 (events 2884 and 2916 on relay entries, 3286 on an arm A entry); 45 - 3 = 42 |
| Self-test pass 2 signer-chain ranges | VER 1559-1560: twelve keys, drawn from the text index of `{"seq":2,` on, in `boot-N/signer_chain.json` only |
| Online re-check repeatability | AM2 398-403 (later events of other callers allowed; mismatch if the chain does not verify or does not begin with the run-end export) |
| No 3xx anywhere | `grep -c '"status":3[0-9][0-9]'` over REC2 `boot-*/relay.jsonl`, `boot-*/harness.jsonl`, `arm_a/boot-*/messages.jsonl`: 0 in each |
| Table 9 | OUT/...6e77ac.verify.json `lost` (all 44) |
| C1 losses, 3.89 %, 5 % rule | R2 237-241; OUT/...6e77ac.verify.txt 15; AM2 164-166 |
| Deviations: 23 lines, 21 refusals | OUT/...6e77ac.verify.txt 261-283; REC2 `boot-2/relay.jsonl` 96805, 96814, 96823 (C15 rep 5 `present`, `present-b` refused `VERDICT_MISSING`, `present-c` refused `DESTINATION_MISMATCH`) |
| C15 form (b) | R2 225-227; REC2 `boot-2/relay.jsonl` 96802 (`"500"`, `TIMEOUT`) and 96811 (`"01000"`, `UNREACHABLE`); `boot-3/relay.jsonl` 97326, 97335 (same) |
| 58 `AMOUNT_MISMATCH` | count from REC2 `boot-N/ledger_chain.jsonl` (20, 19, 19) |
| C11, C14, two-way match | R2 146-148, 158, 228-236; OUT/...6e77ac.verify.txt 5-14 |
| Table 10 | R2 142-156; OUT/...6e77ac.verify.json `measurements` |
| Online re-check, time and scope | OUT/counted-s2-20261207-6e77ac.online.txt (file time 07:54 IST = 02:24Z), line 2; R2 245-255; AGR item 4 |
| Tamper passes | VER 1623-1683 (pass 1 1641-1654, pass 2 1655-1680), `coveredRanges` 1532-1566, `substitute` 1567-1582; seed default 1 in `tamperSelfTest`; OUT/...6e77ac.tamper.txt |
| Hash list in the journal | J2 commit `ad43ffe` 02:25:41Z; J2 refetch entry |

## Section 7

| Item | Source |
|---|---|
| Steps not tested under exit 5 | OUT/...6e77ac.verify.json `lost` (36 arm C items); OUT/counted-c.verify.txt 58-69 |
| Guest clock: verifier and harness figures | R2 153; count: REC2 `boot-N/harness.jsonl` `kind: "guest_clock"`: `ticks_per_host_ms` 0.667 in each boot, `window_60s_min` 0.197/0.198/0.197, `window_60s_max` 1.976/1.994/1.99 |
| Branches of the rule exercised | count: REC2 `boot-N/relay.jsonl` verdict requests by status and signed `decision`/`reason`: 200 allow 1,397; 403 deny `POLICY_DENY_PREAGREED_TEST_RULE` 174; 423 deny `AGENT_REVOKED_SLOQ_CASCADE` 237; status 0 40; payment hashes starting `0000`: 0; largest `amount_drops` 5,000,000 |
| 0 429, 0 5xx | R2 194-195, 287-289 and the count above |
| Redirects | `git merge-base --is-ancestor f600a2e X`: true for `fd97192`, `c56f6f8`; false for `8a2f26f`, `da5ba45`, `63a3a94`; `git log -1 f600a2e` (2026-12-06 17:48 IST); R1 484-486; `redirect: "manual"` in `scripts/verify_ledger_gate.mjs`, `tools/ledger/{arm_a,online_check,relay,testnet}.mjs` at `c56f6f8`; AGR lock message ("keep the current harness key") |
| Ten hash-list-only kinds | VER 67-78 (`UNCOVERED`); OUT/...6e77ac.verify.txt 295-305 |
| Ferrum trusted for | OUT/...6e77ac.verify.txt 3; OUT/counted-b.verify.txt 2 |
| RelicTek checked vs trusted | AM2 247-249 (401 replies carry no storage mode), 393-403, 424-447; OUT/...6e77ac.verify.txt 148-153; AM2 27 (DID re-fetch) |

## Section 8 and Section 9

| Item | Source |
|---|---|
| Node 26, ML-DSA-87, exit 3 | VER 22-24; S2V 22 |
| `--json` | VER 4, 1758 |
| 40-line print cap | VER 1516-1517 (`R.lost.slice(0, 40)`) |
| Timings | R1 334 (1,307 s offline), 357 (1,990 s online); R2 258-259 (self-test about 8 h 11 min, `--max-old-space-size=10240`) |
| Table 12 | PUB1 and PUB2 `README.md` tables and `ARCHIVE_SHA256SUMS.txt` |
| What the bundles lack | PUB1 file list (`reports/` has no `counted-b.verify.txt` or `counted-b.online.txt`); PUB2 file list (2 archives, 9 reports, README, hash list) |

## Disagreements and gaps found in the files

1. OUT/...6e77ac.verify.txt line 1 says `lost 44`; its list at 220-260 shows 40 lines (A1 boot 2 rep 8 and boot 3 reps
   6, 12, 13 are not printed). VER 1517 caps the list at 40. `verify.json` `lost` has all 44.
2. R2 78-79 and J2 give the fault-exercise boot `45c953` as "expected exit 1 on check 0" with 9 items matched; its
   verifier output also prints lost 20, aborted boots 1, one P1 line and 2 deviations. R2 80-84 give 1 and 2 lost for
   `1e24ec` and `c0425c`; their outputs also print 1 and 2 deviations.
3. R2 75-77 and J2 give `55fa56`'s online result at `fd97192` (exit 0, 9 items); at its own commit `8a2f26f` the online
   run exits 3 with 8 items and 1 could not be checked (OUT/s2dev-dev-s2-20261206-55fa56.online.txt).
4. PUB1 README names `63a3a94`/`c1f9bd4` or `1dd2840` for verifying both stage-1 records; the first record's pinned
   tools are `da5ba45` (R1 514, AM1 28; its manifest names `dddde8c`). PUB1 `reports/` lacks the first record's pinned
   outputs.
5. PUB2 README says the 02dd77 host shell session "exited"; R2 10-13 and J2 say it "was canceled".
6. The stage-1 failure windows: R1 431 gives 07:04:09Z to 07:09:21Z; the relay's last `rpc_try` of that window is at
   07:08:56.400Z and its last `state_error` (a timeout) at 07:09:21.342Z. The report uses 07:04:09Z to 07:09:21Z.
7. AGR (lock message) acknowledges amendment `7adf66a`; the final amendment is `1e89a23` (17 lines differ, no pin or
   reading).
8. Privacy: REC2 `signer/agreements.txt` (inside the sealed archive, covered by `SHA256SUMS`) holds four lines with
   e-mail addresses. The development records `c0425c` and `3c60f7` carry an earlier `signer/agreements.txt` with two
   such lines.
9. The plan says the verifier ships inside the record; neither bundle held a tools snapshot. Since closed: the
   assembled file set (`release_audit/zenodo_candidate/`) holds snapshots at `c56f6f8` and `63a3a94`.
10. The record README verifies the first stage-1 record with the `63a3a94` snapshot; the record was made with
    `da5ba45`. README 171 states the offline verifier files, `pins.json` and vectors are identical at both; the report
    says the same in Section 8 and Table 11. Consistent.
11. Exit 6: the record README (line 144) now gives both meanings (mock record, or an unpinned verification), as
    `verify_offline.mjs` 1374-1378 and the report do. Resolved.
12. The plan file: the record README (line 55) now names commit `e5b97d8` and notes it is unchanged at the head of
    `docs/ledger-gate-spec` (`0204169`). Resolved.
13. P3: the plan (line 112) says "a copy with one byte changed"; the report says "a copy"; the record README (line
    136) says "any copy". The README differs from the plan.

## Section 8 and 9 (third revision): the assembled file set

Short names: `ZC` = `lg-handoff/release_audit/zenodo_candidate/`, `RA` = `lg-handoff/release_audit/release_audit_2026-12-10.md`, `RS` = `lg-handoff/release_audit/reader_seat_log.txt`.

| Item | Source |
|---|---|
| 49 files; 46 of them 119,293,597 bytes (all but the report, README.md and MANIFEST_SHA256.txt) | `ls -l` over ZC after the tools rebuild and the `OPTIONAL_FILES.md` update, byte sum of the 46 files (folder total 119,504,602 with README 29,267) |
| Table 13 rows (names, bytes, SHA-256) | ZC `MANIFEST_SHA256.txt`, file sizes from `stat`; all 48 hashes recomputed, 0 mismatches; order as ZC `README.md` 17-63. Tools rows: c56f6f8 786,159 bytes `369228ae...f321`, 63a3a94 562,305 bytes `abecc56a...0192`; `OPTIONAL_FILES.md` 5,798 bytes `157f2483...26f5` |
| Tools snapshots byte-identical to their commits (88 of 88, 59 of 59 files) | release audit of 10 December (blob hashes against `git ls-tree`, git 2.54.0 with `core.autocrlf=false`); not rechecked here |
| Requirements, commands, `--json`, tools per stage | ZC `README.md` 69-114, 171 |
| About 20 to 25 minutes per counted record | reader's-seat runs of 23, 22 and 21.5 minutes (release audit) |
| Role words in documentation files of the snapshots | searched the documentation files for role words for Ferrum's own work (coordinator, orchestrator, engineer, independent reviewer and similar), ignoring case, and counted matching lines per file: c56f6f8 `tools/ledger/README.md` 7, `STAGE2_VERIFIER.md` 4; 63a3a94 `tools/ledger/README.md` 7. The audit's 1 line in `VERIFIER_CHANGES_AFTER_PINS.md` uses a word outside this list; not reproduced here |
| No `LICENSE` in either snapshot; `LICENSE` at the repository root at both commits | `tar -tzf` of both archives (no match); `git ls-tree c56f6f8 -- LICENSE`, `git ls-tree 63a3a94 -- LICENSE` |
| Reader's seat (three records, rebuilt tools): manifest 48/48; 6e77ac 67/67 exit 5 byte-identical; counted-20261206 69/69 exit 5 byte-identical; counted-20261205b 69/69 exit 4 byte-identical | RS block summaries at lines 52, 134, 218, 301; `exit` at 129, 213, 296; "same as the shipped report" at 133, 217, 300; Node 26.13.0 as stated by the release audit |
| Known properties (paths, role names, agreements.txt em dashes and addresses) | ZC `README.md` 183-188; em dashes checked at `signer/agreements.txt` lines 61 and 68 |
| Role-name counts in the snapshots (8 and 6) | `git grep -n -i coordinator c56f6f8` / `63a3a94` over the snapshot paths |
| 2,236 signed objects under both schemes | RA 49 (the audit's own count with `mldsa_count.mjs`; not printed by the verifier) |
| What is still not in the record; open-decision file changes | ZC `README.md` 178-183; ZC `OPTIONAL_FILES.md` |
| `records/stage1` published at `ded6011`, corrected at `f39a551` (pushed 10 December); `records/stage2` local head `5f7265e`, not pushed | push of 10 December (fast-forward of `10207ea` and `f39a551`); RA addendum 166 for the local commits |
| `7adf66a` parent of `1e89a23`, the 17 lines | ZC `README.md` 168; `git diff -M --stat 7adf66a 1e89a23` |
| "the orchestrator" in the stage-1 journal | J1 109-110 |
