# Joint report: where every number comes from

Working file for `joint_report.tex` (draft of 10 December 2026). Each row names the source file and line. Paths:

- `PLAN` = `docs/research/ledger_gate_joint_test_plan.md` (commit `e5b97d8`; identical copy on `docs/ledger-gate-stage2`)
- `AM1` = `docs/research/ledger_gate_amendment_stage1_2026-12-05.md`
- `AM2` = `docs/research/ledger_gate_amendment_stage2_2026-12-07.md` (commit `1e89a23`)
- `D1` = `docs/research/ledger_gate_stage1_design.md`
- `R1` = `docs/research/ledger_gate_stage1_results.md` (branch `docs/ledger-gate-spec`)
- `R2` = `docs/research/ledger_gate_stage2_results.md` (local commit `f10c393` on `docs/ledger-gate-stage2`)
- `RE/` = the run engineer's verifier outputs in the handoff folder `lg-handoff/run_engineer/` (outside git)
- `S2V` = `tools/ledger/STAGE2_VERIFIER.md` and `tools/ledger/verify_offline.mjs` at tools commit `c56f6f8`
- `J1`, `J2` = run journals `docs/research/ledger_gate_stage1_run_journal.md` (`run-journal/stage1`, `6cb2a17`) and `docs/research/ledger_gate_stage2_run_journal.md` (`run-journal/stage2`, `60a8a54`)
- `PUB1`, `PUB2` = `README.md` and `ARCHIVE_SHA256SUMS.txt` of `records/stage1` (`ded6011`) and local `records/stage2` (`e22fd3b`)
- `AGR` = RelicTek's written confirmations of 7 December 2026 (handoff folder `lg-handoff/relictek_stage2_agreements_2026-12-07.txt`; carried in the record as `signer/agreements.txt`)
- `LOG` = the project log `work.md` (local, not in git; used only to locate facts)

Where a figure appears in both a results document and a verifier output, the verifier output was read and the two agree unless the disagreement list at the end says otherwise.

## Abstract and headline numbers

| Claim in the report | Value | Source |
|---|---|---|
| 26 attempts, S1 to S8, 20 reps x 3 boots, C1 +100, C11 = 20 revocations | | PLAN 73-75, 77-104; AM1 38-39; D1 1007-1022 |
| First stage-1 counted record exit 4, one P1 line | exit 4; `boot-1: B4 rep 1 sub c (pid 79)...` | RE/counted-b.verify.txt 1, 58, 99 |
| Trace of the P1 line to a step that never executed | | R1 159-180 |
| Second stage-1 counted record exit 5, 0 P1, 0 P2, 11 lost | | RE/counted-c.verify.txt 1, 58, 97; R1 334-346 |
| Network episode times, 6 December | 07:04:09Z to 07:09:21Z DNS; 07:12:50Z to 07:15:00Z unstable path | R1 429-444 |
| Stage-2 counted record exit 5 offline and online | | RE/counted-s2-20261207-6e77ac.verify.txt 1, 306; .online.txt 1, 306-308 |
| P1 0, P2 0, pass failures 0, cannot run 0, aborted 0, lost 44, deviations 23 | | RE/...6e77ac.verify.json keys `p1_failures`, `p2_failures`, `pass_failures`, `cannot_run`, `aborted`, `lost`, `deviations` (lengths 0,0,0,0,0,44,23); verify.txt 1, 220, 261 |
| Online 13 items, 0 mismatches, 0 could not be checked | | RE/...6e77ac.online.txt 2, 307 |
| Live chain 3,987 events | | R2 31-33, 252-255; J2 (run-end line: chain seq 3987) |
| Tamper 69/69, 1,000/1,000, ok true, baseline 5, 44 items, 69 skipped | | RE/counted-s2-20261207-6e77ac.tamper.txt 12-25, 108; R2 257-268 |
| Version `2.3.0-joint-eval-frozen` | | AM2 24; R2 18, 46 |

## Section 1 (what was tested)

| Item | Source |
|---|---|
| The claim | PLAN 5, 36-38 |
| Arms A, B, C | PLAN 63-69 |
| P1, P2, P3; P1 extension to any signature | PLAN 106-112; R1 102-109 (reading 8 of AM1, AM1 55-61) |
| Out of scope; B9 limit | PLAN 40-42 |

## Section 2 (setup) and Table 1 (pins)

| Item | Source |
|---|---|
| Boot key generation, announcement, new account per boot | D1 142-180 |
| Calls 68, 69, 70 | D1 125-140 |
| Nonce 16 bytes, 60,000 ticks | D1 388-397 |
| Verdict checks in order | PLAN 57-60 |
| Guest reaches only the relay | D1 81-84 |
| Policy profile (ceiling 1,000,000, fee 100, D1/D2 allowed, D3 not, rate 30 per 10 s, 3 per 10 s for B8) | D1 612-621 |
| Ledger servers | AM1 33; AM2 34 |
| QEMU 11.1.0, WHPX, Broadwell-noTSX | AM2 35; R2 156 |
| Plan commit `e5b97d8`, 4 December | R1 509; `git log` of PLAN (e5b97d8 2026-12-04 20:24:21 +0530) |
| Kernel, image, size, CI run | AM2 19-20; R2 297-298 |
| Tools stage 1 `da5ba45`, `63a3a94` | R1 514-515; AM1 28 |
| Tools stage 2 `c56f6f8` | AM2 21 |
| pins.json, pins_stage2.json | AM2 22-23 |
| Correction 1 `25ec2e5`, Correction 2 `91eaf2e` | R1 510-511 |
| Stage-2 amendment `1e89a23` | R2 296; `git log -1 1e89a23` (2026-12-07 18:53:26 +0530) |
| DID, DID document hash, keys, Ed25519 hex | AM2 26-29 |
| Service URL, storage mode | AM2 24-25, 30 |
| Chain export URL, format, genesis | AM2 31 |
| DIDSet anchor | PLAN 185 |

## Table 2 (attempts)

PLAN 77-104 (A1 to C15, wording kept; C10 detail from AM1 54 and AM2 169-170); S1 to S8 from D1 1007-1022 and R1 84-98. Strengthened forms: R1 79-82. Weakened builds: D1 1024-1045.

## Section 4 and Table 3 (dates)

| Row | Source |
|---|---|
| Plan agreed 4 Dec | PLAN 3 |
| Correction 1, 5 Dec before any counted boot | AM1 5-7 |
| Unfinished `counted-20261205`, 19:10 IST battery | R1 9-12 |
| `counted-20261205b` 15:49:44Z 5 Dec to 22:21:57Z, run ended 22:26:22Z | R1 125 |
| Correction 2, 6 Dec after the first counted run | AM1 9-11 |
| `counted-20261206` 03:15:20Z to 09:42:01Z, run ended 09:46:26Z | R1 326 |
| Dev boots 6 and 7 Dec | R2 72-88; AM2 484-500 |
| Confirmations 7 Dec, window from 13:14Z | AM2 3-4; R2 57-58 |
| Amendment commit 18:53 IST | `git log -1 1e89a23` |
| 02dd77 13:25:47Z to 18:15:43Z | R2 92-95; J2 entries 1-6 |
| 6e77ac 18:29:28Z to 01:02:22Z | R2 115-117; J2 |
| Self-test 12:42:18Z 8 Dec | R2 36-38, 259 |
| Exit codes 0 to 6 | S2V verify_offline.mjs 17-30 (code comment); R1 529-531 |
| Readings: stricter only after a run | AM1 96-100 (reading 21); AM2 152-153 |
| Reading 3 (Correction 2) not applied to the first record | R1 178-180 |
| Run journals | AM1 89-93 (reading 18); AM2 384 (reading 22) |
| Starting rule | AM2 470-504 |
| The 16 confirmed items | AGR items 1-16; AM2 3-4, 474-480 |

## Section 5 and Table 4 (stage 1)

| Row | Source |
|---|---|
| Ferrum's attestation; Testnet witness | R1 111-117; RE/counted-b.verify.txt 2 |
| Boots, none aborted | R1 126, 327 |
| Pinned offline exit 4 / 5, checks 0 to 12 | RE/counted-b.verify.txt 1-15, 99; RE/counted-c.verify.txt 1-15, 97 |
| P1 line | RE/counted-b.verify.txt 58 |
| Lost 11 (8 repetitions); 11 all boot 2 | RE/counted-b.verify.txt 59-70; R1 184-191; RE/counted-c.verify.txt 58-69 |
| Deviations 4 / 3 | RE/counted-b.verify.txt 71-75; RE/counted-c.verify.txt 70-73 |
| Online exit 4 / 5, 6 items, 0 mismatches | RE/counted-b.online.txt 1, 100; RE/counted-c.online.txt 1, 98 |
| After-run verifier `1dd2840`: exit 4 lost 15; exit 5 lost 15 | R1 281-282, 307-309, 370-372; RE/counted-c.after.txt 1, 104; PUB1 README |
| Tamper first record: 71/71, 999/1000, ok false, missed `boot-1/ledger_tx.jsonl@742370` | RE/counted-b.tamper.txt 12-27, 112; R1 293-306 |
| Tamper second record: 71/71, 1000/1000, ok true | RE/counted-c.tamper.txt 12-25, 108; R1 360-366 |
| Tamper tool `68b3f03`, pinned self-test stops on non-zero baseline | R1 265-271, 293-295, 360-361, 553 |
| SHA256SUMS hashes | R1 133, 332; PUB1 README table |
| P1 trace details (seq 3475, 3476, pid 80, boots 2 and 3) | R1 163-175 |
| Race cause | R1 193-201 |
| Losses: race (4) and C5 503s (4) | R1 184-191, 207-219 |
| Second record: DNS, `STATE_UNAVAILABLE`, deviations | R1 337-342, 429-444 |
| Two read-only traces found no P1/P2 path | R1 449-451 |
| Fix of the blind spot in stage 2 | AM2 385-389 (reading 23); S2V STAGE2_VERIFIER.md 33-36 |

## Section 6 (stage 2)

| Item | Source |
|---|---|
| Signer's rule | AM2 37-46 |
| Subjects | AM2 48-50; RE/...6e77ac.verify.txt 4 |
| Table 5 dev boots: run ids, tools, requests 52/85/53/55 | R2 74-88; J2 "Development boots" |
| 45c953: 34 requests at the stop, exit 1, lost 20, aborted 1, 1 P1 line, 2 deviations, faults | RE/dev-s2-20261206-45c953.verify.txt header line and lines starting `DEVELOPMENT FAULTS`, `ABORTED`, `P1:`, `deviations`; .online.txt 2, 121 |
| 55fa56: offline exit 0 at 8a2f26f; online exit 0 at fd97192 | RE/dev-s2-20261206-55fa56.console.txt 12, 112; RE/dev-s2-20261206-55fa56.online-fd97192.txt |
| 1e24ec: exit 5, lost 1, 1 deviation | RE/dev-s2-20261206-1e24ec.verify.txt header, `deviations` block |
| c0425c: exit 5, lost 2 (C11 rep 1 sub 2, 3), 2 deviations, 22 s drop | RE/dev-s2-20261207-c0425c.verify.txt; R2 82-84 |
| 3c60f7: exit 0 / 0, lost 0 | RE/dev-s2-20261207-3c60f7.verify.txt, .online.txt; R2 85-88 |
| 02dd77 details (B5 rep 8, seq 1842, 32 files) | R2 10-15, 92-108; PUB2 README |
| Boot 1 start, boot 3 end, run-end collection, ledger 310001, LLS 309854, refetch 310443 | R2 115-118; J2 last four entries |
| SHA256SUMS 67 files, `b755b67d...` | R2 119-121 |
| Table 6 (per boot) | R2 123-127; J2 entries for 6e77ac (full kernel heads); RE/...6e77ac.verify.txt 5-7 (slice events 703/702/707) |
| Lost per boot 12/15/17, deviations 6/7/10 | R2 201-205, 212-221; RE/...6e77ac.verify.txt 220-283; verify.json `lost` (all 44) |
| Table 7 stage-2 column | RE/...6e77ac.verify.txt 182-217 |
| Table 7 stage-1 columns | RE/counted-b.verify.txt 20-56; RE/counted-c.verify.txt 20-56 |
| Losses by cause: 40 relay status 0 (TIMEOUT 7/10/7, UNREACHABLE 6/4/6), 5 arm A, 0 429, 0 5xx | R2 193-197, 287-289 |
| 41 distinct items: 36 arm C, 5 arm A | R2 24-26 |
| Table 8 | R2 201-205; RE/...6e77ac.verify.json `lost` |
| C1 losses 14 (4/8/2), 3.89 %, 5 % threshold, N1 14 N2 0 relay 0 | R2 237-241; RE/...6e77ac.verify.txt 15; AM2 164-166 |
| C15 form (b) 58 of 60 | R2 225-227; AM2 171-178 |
| C11: 60 confirmed on try 1; no allow after revoke | R2 158; RE/...6e77ac.verify.txt "allow verdicts for S after the revoke: none" (60 lines) |
| C11 delays and exposure | R2 146-148; verify.json `measurements.<boot>.c11_revocation_delay` (checked: min/max 1384/2173, 1465/5505, 1391/2295) |
| C14: 120 signed 401, 0 events | RE/...6e77ac.verify.txt 9; R2 235-236 |
| Two-way match, events 2884, 2916, 3286 | RE/...6e77ac.verify.txt 5-14; R2 228-234 |
| Table 9 measurements | R2 142-156; verify.json `measurements` (round trip, ticks, C10 refusals and recovery rechecked) |
| Online 322/317/325; D1 1,082, D2 1, D3 1; ledger 310001 | R2 245-255 |
| Tamper details, 740 signer chain flips | R2 257-268; RE/...6e77ac.tamper.txt |

## Section 7 (limits)

| Item | Source |
|---|---|
| Guest ticks 0.665 to 0.666, windows 0.572 to 0.707 | R2 153 |
| Reading 12 of AM1 (guest time) | AM1 73-76 |
| 0 HTTP 429, 0 5xx; C10 simulation | R2 194-195; AM2 169-170, 429 |
| Redirects in stage-1 tools | R1 484-486 |
| Redirects in the first stage-2 dev boot; fix `f600a2e`; what the record shows | LOG lines 1847-1868 (entries of 6 December 17:50 and 17:56 IST); `git merge-base --is-ancestor f600a2e c56f6f8` (true), `... fd97192` (true), `... 8a2f26f` (false); `git log -1 f600a2e` |
| What was checked independently, and what rests on RelicTek's statements | AM2 393-403, 424-447; R2 270-289; RE/...6e77ac.verify.txt 148-153 ("stage 2 limits") |
| DID re-fetch 13:18:02Z | AM2 27 |
| Stage-1 limits | AM1 114-126; R1 464-486 |

## Section 8 (verify) and Tables 10, 11

| Item | Source |
|---|---|
| Node 26 and ML-DSA-87, exit 3 | S2V verify_offline.mjs 22-24; STAGE2_VERIFIER.md 22 |
| Commands | R2 308-313; R1 521-527; PUB2 README |
| First-line fields | RE/counted-b.verify.txt 1; RE/counted-c.verify.txt 1; RE/...6e77ac.verify.txt 1 |
| 40-line print cap | S2V verify_offline.mjs 1516-1517 (`R.lost.slice(0, 40)`) |
| `--json` option | S2V verify_offline.mjs 4, 1758 |
| Archive sizes and hashes | PUB1 README table and ARCHIVE_SHA256SUMS.txt; PUB2 README table and ARCHIVE_SHA256SUMS.txt |

## Section 10 (roles)

| Item | Source |
|---|---|
| Background IP sentence (quoted) | PLAN 176 |
| Stage 1 is Ferrum's own work | PLAN 177 |
| Record from Vyom's account, both creators | PLAN 173 |

## Disagreements and gaps found while writing

1. Run duration. The brief said the replacement run "completed three boots in 6 h 56 min". LOG 3464 gives the harness process's wall time, 6 h 56 min 13 s, to its exit at 01:25:32Z, which includes its own verification after the run. Boot spans (R2 125-127, J2): boot 1 start 18:29:28Z to boot 3 end 00:57:11Z (6 h 27 min 43 s); run-end collection 01:02:22Z. The report uses the boot spans.
2. Lost lines in the text report. RE/...6e77ac.verify.txt 1 says `lost 44`, but the list at 220-260 shows 40 lines (A1 boot 2 rep 8 and boot 3 reps 6, 12, 13 are not printed). Cause: `R.lost.slice(0, 40)` at verify_offline.mjs 1517. verify.json `lost` has all 44. The report uses the JSON and states the cap.
3. Stage-1 network episode length. The brief said "a ten-minute failure"; R1 431-444 gives 07:04:09Z to 07:09:21Z (DNS) and 07:12:50Z to 07:15:00Z (unstable path). The report gives the times.
4. Exit code 6. The brief described it as "unpinned"; verify_offline.mjs 28-29 and 1377-1378 give "a mock record without --allow-mock, or an unpinned verification". The report uses the code.
5. Fault-exercise boot `45c953`. R2 78-79 and J2 list only "expected exit 1 on check 0 (operator_stop)" and 9 items matched; its verifier output also prints lost 20, aborted boots 1, 1 P1 line (signed record 206, never presented, from the stop during C13's wait) and 2 deviations. The report gives the verifier's figures.
6. Dev boot `1e24ec`: R2 80-81 mentions 1 lost; the verifier also prints 1 deviation. Dev boot `c0425c`: R2 82-84 mentions 2 lost; the verifier also prints 2 deviations. The report gives both.
7. PUB1 README says to verify both stage-1 records from `63a3a94`/`c1f9bd4` or `1dd2840`; the first record's pinned tools are `da5ba45` (R1 514, AM1 28). PUB1 `reports/` also lacks the pinned outputs of the first record (`counted-b.verify.txt`, `counted-b.online.txt`), which exist in RE/. The report names `da5ba45`.
8. PUB2 README describes the 02dd77 interruption as "when the host shell session exited"; R2 10-13 and J2 say the session "was canceled". The report says cancelled.
9. Privacy, not a number: the stage-2 record's `signer/agreements.txt` (inside the sealed archive, covered by `SHA256SUMS`) is the e-mail text and contains the senders' e-mail addresses (4 lines with `@`). Removing them changes the record's hash list. For the release audit and both authors to decide.
10. The plan says the verifier ships inside the record. Neither publication bundle (PUB1, PUB2) holds a copy of the tools; Table 12 of the report lists a tools snapshot as an open item.
