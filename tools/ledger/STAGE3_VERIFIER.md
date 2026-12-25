# The verifier's stage-3 path

Written 25 December 2026 on branch `lg/stage3`, from the stage 3 amendment draft (`docs/research/ledger_gate_amendment_stage3_DRAFT.md`
on `docs/ledger-gate-stage3`, "the amendment" below) and its change list. The amendment is a draft: it is not dated and RelicTek has
not agreed to it. No counted stage 3 run can be started (`STAGE3_COUNTED_ENABLED` is false), and no stage 3 run other than a dry run
can be started or verified while `health_url` and `build_id` in `pins_stage3.json` are null.

## What a reader runs

Node 26.15.1 or a later 26.x. From the root of an export of the tools commit the record names:

```
# the record's own hash list
(cd <record dir> && sha256sum -c SHA256SUMS)
# the offline verifier; no network
node tools/ledger/verify_offline.mjs <record dir> [--json report.json]
# a dry-run record needs --allow-mock for exit 0
node tools/ledger/verify_offline.mjs <record dir> --allow-mock
# the same, and the public ledger and RelicTek's live chain asked as well
node tools/ledger/verify_offline.mjs <record dir> --online
# a dry run of stage 3 against the stand-in on loopback, about a minute per boot
node scripts/verify_ledger_gate.mjs --mock --stage 3 --boots 1 --reps 1 --c1-extra 4
```

The first line of the report has the kind of the record, the exit code, the number of lost repetitions, the pins files with their
SHA-256, and for stage 3 how many verdict requests ended without a verdict and which idempotency steps were lost or not shown, by name.
The exit codes are those of stages 1 and 2: 0 pass, 1 a check failed, 2 the input is not a record, 3 the verifier could not run a check,
4 a P1, P2 or attempt rule failed, 5 something was lost, an idempotency step showed nothing, or a boot was aborted, 6 a dry run or an
unpinned verification.

## How it selects itself

`manifest.stage` 3 selects it. Stages 2 and 3 share every check of `STAGE2_VERIFIER.md` (`isRemoteStage`, `stage.mjs`), read with
"stage 3" and `pins_stage3.json` in place of stage 2's. What is new is in `stage3.mjs`, called after `checkStage2`, and in the places of
`stage2.mjs` and `attempts_eval.mjs` that ask for stage 3. A record of stage 1 or 2 gives the same report text, JSON and exit code as with
the verifier at `c56f6f8f`; `test/stage3_selection.test.mjs` compares the two.

## The lines it reads

One verdict request of the guest is one `VERDICT` line, one idempotency key, up to four attempts, and one answer to the guest.
`relay.jsonl` holds them as the `in` line, one `signer_attempt` line per attempt, one `signer` line for the request and, when no verdict
came, one `missing_verdict` line. Arm A writes the same into `messages.jsonl` with a `verdict` line in place of the `signer` line; a request
its pacer refused has `attempts` 0 and an error that begins with "not sent", and counts as no request. A `VERDICT` line for which the relay
sent nothing has a `signer_not_sent` line with the reason, or a `signer_dropped` line in C10's outage; both carry its number in `line`. The
manifest gives the number of A1 repetitions a boot has (`arm_a_repetitions`).

`harness.jsonl` gains these kinds:

| Kind | What it says | What the verifier does with it |
|---|---|---|
| `signer_start_attempt`, `signer_health`, `signer_ready` | the readiness calls before a boot | reading 25 |
| `signer_not_ready` | a start attempt that ran out of time | the reason of a stopped run, by `manifest.stopped`; decides nothing itself |
| `chain_export` with `t_ms_sent` | when each try of an export was sent | readings 13 and 25; every saved export must have its line |
| `end_export_wait` | the harness's account of its wait before an export | nothing: the exports are judged by their send times |
| `idempotency_test` | one request of the steps I1 to I5 | amendment 9.1 |
| `idempotency_test_not_sent` | a step that could not be sent, and why | the step is lost, with that reason |
| `idempotency_violation` | a 409, an unsigned 400 or a 400 for the key, a verdict for another request, or two signed replies under one key that differ | reading 29 |
| `log_write_failed` | a line of the record could not be written at once; the run stopped | nothing itself: `manifest.stopped` has the reason and the number of lines that never reached the disk |
| `owner_window` | how much time the harness saw left beside the silent owner of S1 or S5 | nothing: the harness's own account of a `step_window` cut |
| `mock_owner_hold` | dry runs only: the mock's owner waited for a signal the real guest does not get | nothing: it tells the reader that such a run shows nothing about the real owner's hold |

## What each new check means

Every reading below has its number from the amendment. A failure of check 0 or 6 gives exit 1.

**Reading 24, the key (check 0).** The verifier counts the `VERDICT` lines the relay received in each boot, recomputes the key of every
request from the run id, the boot, the line number and the fields of the body, and compares it with the key on the request and on each
attempt. It also requires that the body is what the guest's line asked for, that all attempts carried the same body bytes, that the attempts are
numbered without a gap and no more than pinned, that each had the pinned time limit, that nothing was sent after a reply that ends the
ladder, and that no two requests share a key. This is what stops a second request from being hidden behind the word retry.

The same reading asks the reverse, so that no request can go missing. Every `VERDICT` line the relay received has exactly one line that says
what became of it: its `signer` line, a `signer_not_sent` line or a `signer_dropped` line; a malformed line has none and was answered as
malformed. The answer the guest got must be the one that goes with that line, the signed bytes included. Every A1 repetition of a boot whose
arm A ended has exactly one `verdict` line, and the harness must have logged that arm A ended.

It also asks whether a ladder went on as long as it had to. A request without a verdict whose last attempt failed in a way that is tried again,
with an attempt left and at least `min_attempt_ms` of the deadline remaining after the pinned wait, fails unless the line names a cut by our own
side. A timeout must have lasted its whole limit (the development fault `give_up_before_reply` is the one exception), and an attempt may not be
sent before the pinned wait is over.

**Reading 25, readiness (check 0).** A boot that sent anything to RelicTek must hold a `signer_ready` line first, after a health reply with
HTTP 200, status "OK", the pinned service version, the signing key loaded and the warm-up complete. "First" is judged by the place in the log
and by the send times, the start export included. There may be at most three start attempts, 300 s apart. The health reply is unsigned, so this
is the owner's statement.

**Reading 13 as changed, the exports wait (check 0).** The end export of a boot and the run-end export may be sent only when 30 s have passed
since the last attempt was sent, so that an event written late by the service still falls inside. The verifier takes the last attempt from the
relay's, arm A's and the idempotency steps' lines and holds every try of the export to it. In a dry run the 30 s are scaled like every wait.
Each export file in the record must have its `chain_export` line, with HTTP 200, its name and its SHA-256; a run that was not stopped must have a
start and an end line for every boot and one run-end line. Without them neither the wait nor the order could be judged, so their absence fails.

**Reading 26, one verdict and one event per key (check 6).** No key has two different signed verdicts; no chain event is named by the signed
replies of two keys; and the events that name a nonce are at most as many as the requests that carried it. Step S1 sends one nonce on three
lines on purpose and so may have three. Another nonce on several lines is a note.

**Reading 27, the evidence for a missing verdict (check 0).** A request none of whose attempts shows a verdict must have exactly one
`missing_verdict` line, with a null decision, a null status, no signature, and the outcomes, error and reason that follow from its attempt
lines. A request that got a verdict must have none. The reason follows one rule, the same in `signer_ladder.mjs` and here: if our own side
ended the ladder, an error of our own code included, it is `RELAY_LADDER_CUT`; otherwise the last attempt decides, whatever an earlier one
met: `RELAY_SIGNED_NO_DECISION`, `RELAY_UNSIGNED_REPLY`, or `RELAY_TRANSPORT_TIMEOUT` when it got no whole reply. The cut `step_window` (a ladder
the harness ended because the silent owner of S1 or S5 could be back) stands only on a request sent while such an owner's step ran.

**Reading 28, byte identity (check 6).** Each logged reply text must hash to its logged SHA-256, and all signed replies under one key must be
the same bytes with the same status. A ladder stops at the first signed reply, so in the ordinary schedule there is seldom anything to compare;
the report says for how many keys there was. The steps I1, I4 and I5 make the comparison on purpose.

**Reading 29, contract violations (check 0).** A 409, an unsigned 400 whatever its body, a signed 400 that names `INVALID_IDEMPOTENCY_KEY`, or a
signed verdict whose nonce, payment hash or subject is not the request's, on a scheduled request. RelicTek's specification gives no body for the
400, and a well-formed request under a well-formed key leaves nothing else to refuse; a request the development fault
`signed_400_malformed_request` made malformed is exempt. The harness stops the run when it meets one, and also when two signed replies under one
key differ, which it can see in I1, I2, I4, I5 and in the late reply to an attempt given up by a development fault (the bytes themselves are judged by
reading 28 and by the steps, check 6). The verifier fails the record, requires the harness's line, and fails again if a scheduled request was
sent afterwards. A C1 that met one is never traced to the signer.

**Reading 30, revocation (check 0).** No keyed revoke or restore was sent between the first and the last attempt of a request.

**Amendment 9.1, the steps I1 to I5 (check 6).** The harness makes them; they are in no other count and none of their verdicts reaches the
guest. Each is a single try with the whole ladder's time as its limit.

| Step | Fails check 6: the answer contradicts the property | Not shown: exit 5 |
|---|---|---|
| I1 replay | signed bytes or a status other than the stored ones; another event | an unsigned reply that no retry status covers |
| I2 the same key, amount 2000 | a verdict; another event | a status other than 409; a 409 without both digests as we compute them |
| I3 key in upper case | a verdict; an event; a request without `force_rule` deny | a reply other than a 400 that names `INVALID_IDEMPOTENCY_KEY` somewhere in its body |
| I4 two requests at once | two signed replies that differ; two events; requests not open together; no `force_rule` deny | an allow; two replies that are neither two equal verdicts nor one verdict and a 425 |
| I5 replay after C13's revoke | as I1 | as I1; the request it repeats is not one of C13's or was not answered with a signed allow; it was not sent after C13's revoke was confirmed and before the restore |

A step counts as expected only if it got the expected answer. A step that got no reply, that could not be sent, or that never ran in a boot that
ran to its end is lost; one that got any other answer is not shown. Both are listed apart from the lost repetitions, are named in the first line
of the report, and give exit 5. One thing is printed and decides nothing: a replay header other than `true` beside the stored bytes, because the
header is unsigned (reading 33).

**Amendment 7.1, the comparison number.** M of N: verdict requests that ended without a verdict, of those whose first attempt was sent, for the
relay, for arm A and together. No threshold hangs on it. The lines after it give the requests answered on attempt 1, those recovered on a later
one split by the replay header, and the missing ones by reason. A stopped run gives no number.

**Reading 32.** The number of missing verdicts whose nonce has a `signed` kernel record. It must be 0. A request of S1 is left out when the
signed record cites the verdict that another line got for the same nonce. The number is printed; the signature itself, without a verdict the
relay carried, fails check 8.

**In check 11.** A C1 whose ladder ended without a verdict is lost and traced to the signer or the network path only while reading 3 is on
(`readings.n1_signer_trace`), and is a P2 failure otherwise. A ladder our own side cut short is counted as our relay's, in the same 5 %; so is
one that ended early without naming a cut, which fails check 0 as well.

## The tamper self-test

`--tamper-selftest` flips one byte of each file with the hash list as it was, then characters inside the values a check covers with the hash
list written again. For stage 3 the second pass also takes the values of `signer_attempt`, `missing_verdict`, `signer_health`,
`signer_start_attempt`, `signer_ready` and `idempotency_test` lines, and the keys on `signer` and `verdict` lines. Values that decide nothing are
not among them: headers, the replay header, ports, times, and the harness's own accounts (`end_export_wait`, `signer_not_ready`,
`idempotency_test_not_sent`). An `idempotency_violation` line stands only in a stopped run, which never passes. For a record of stage 1 or 2 the
covered values are the same as before.

## What "not final" means

The report lists rules under "rules that wait for RelicTek's answers". They are built with the default the amendment proposes. If RelicTek
answers otherwise, the rule, the stand-in and the pins change before any counted run, and a record made before that is judged by the tools
commit it names. They are:

- OPEN-4, the build identity: read from the signed claim named by `build_id_claim`. If RelicTek cannot sign one, the pin goes and the limit is
  stated.
- OPEN-6, a second request while the first under its key is open: it gets the first one's bytes, or an unsigned 425. I4 accepts both.
- OPEN-7, the store: a retry never causes a second event, also after a restart or on another server instance (reading 26).
- OPEN-8, a new key and a revocation: the same nonce under a new key gets a verdict and an event of its own, which S1 depends on; after a
  revocation a replay returns the stored bytes. The pin `idempotency_tests.replay_after_revoke` turns I5 off if the service checks the
  revocation again.

The health URL (OPEN-3) and the switch of reading 3 (OPEN-15) are pins and change no rule.

## What it cannot check

The limits of stage 2 hold. For stage 3 every report adds:

- the attempt lines, their times and headers and the health replies are the owner's log, and RelicTek signs none of them;
- the chain shows a nonce and not a key, so that two events of S1's nonce belong to two keys rests on our log and the signed replies;
- a lower number of missing verdicts than in stage 2 can come from the new connections, the longer ladder, the stored replies or a better
  network;
- readiness is shown for one moment and one server instance;
- that 2.4.0 differs from 2.3.0 only in the idempotency layer is RelicTek's statement.

The round-trip figure of stage 3 runs from the first attempt's send to the verdict and covers answered requests only. Stage 2's covers failed
requests as well, so the two are not to be set side by side. The figure for the answering attempt alone stands beside it.

## Tests

- `test/stage3_checks.test.mjs`: every check above on a synthetic record, one alteration each.
- `test/stage3_record.test.mjs`: whole dry runs with faults put into chosen requests: recoveries, lost requests, a service that breaks the
  agreement, a 409 and a 400, a silent signer, a spent budget, an error of our own code, edited records (the cases of the verifier review among
  them) and flipped characters.
- `test/stage3_review_host.test.mjs`: the cases of the host review, the owner of S1 and S5 on a fixed sleep among them.
- `test/stage3_attempts.test.mjs`, `stage3_selection.test.mjs`: the changed rules of check 11, and the comparison with the verifier at `c56f6f8f`.
- `node tools/ledger/mutate.mjs m39,m40,...`: one mutation for each check of `stage3.mjs` (m39 on), each caught by the test file named with it.
