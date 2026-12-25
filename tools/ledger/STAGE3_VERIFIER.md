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
SHA-256, and for stage 3 how many verdict requests ended without a verdict. The exit codes are those of stages 1 and 2: 0 pass,
1 a check failed, 2 the input is not a record, 3 the verifier could not run a check, 4 a P1, P2 or attempt rule failed, 5 something was
lost or a boot was aborted, 6 a dry run or an unpinned verification.

## How it selects itself

`manifest.stage` 3 selects it. Stages 2 and 3 share every check of `STAGE2_VERIFIER.md` (`isRemoteStage`, `stage.mjs`), read with
"stage 3" and `pins_stage3.json` in place of stage 2's. What is new is in `stage3.mjs`, called after `checkStage2`, and in the places of
`stage2.mjs` and `attempts_eval.mjs` that ask for stage 3. A record of stage 1 or 2 gives the same report text, JSON and exit code as with
the verifier at `c56f6f8f`; `test/stage3_selection.test.mjs` compares the two.

## The lines it reads

One verdict request of the guest is one `VERDICT` line, one idempotency key, up to four attempts, and one answer to the guest.
`relay.jsonl` holds them as the `in` line, one `signer_attempt` line per attempt, one `signer` line for the request and, when no verdict
came, one `missing_verdict` line. Arm A writes the same into `messages.jsonl` with a `verdict` line in place of the `signer` line; a request
its pacer refused has `attempts` 0 and an error that begins with "not sent", and counts as no request.

`harness.jsonl` gains these kinds:

| Kind | What it says | What the verifier does with it |
|---|---|---|
| `signer_start_attempt`, `signer_health`, `signer_ready` | the readiness calls before a boot | reading 25 |
| `signer_not_ready` | a start attempt that ran out of time | the reason of a stopped run, by `manifest.stopped`; decides nothing itself |
| `chain_export` with `t_ms_sent` | when each try of an export was sent | readings 13 and 25 |
| `end_export_wait` | the harness's account of its wait before an export | nothing: the exports are judged by their send times |
| `idempotency_test` | one request of the steps I1 to I5 | amendment 9.1 |
| `idempotency_test_not_sent` | a step that could not be sent, and why | the step is lost, with that reason |
| `idempotency_violation` | a 409, a 400 for the key, or a verdict for another request | reading 29 |

## What each new check means

Every reading below has its number from the amendment. A failure of check 0 or 6 gives exit 1.

**Reading 24, the key (check 0).** The verifier counts the `VERDICT` lines the relay received in each boot, recomputes the key of every
request from the run id, the boot, the line number and the fields of the body, and compares it with the key on the request and on each
attempt. It also requires that the body is what the guest's line asked for, that all attempts carried the same body bytes, that the attempts are
numbered without a gap and no more than pinned, that each had the pinned time limit, that nothing was sent after a reply that ends the
ladder, and that no two requests share a key. This is what stops a second request from being hidden behind the word retry.

**Reading 25, readiness (check 0).** A boot that sent anything to RelicTek must hold a `signer_ready` line first, after a health reply with
HTTP 200, status "OK", the pinned service version, the signing key loaded and the warm-up complete. "First" is judged by the place in the log
and by the send times, the start export included. There may be at most three start attempts, 300 s apart. The health reply is unsigned, so this
is the owner's statement.

**Reading 13 as changed, the exports wait (check 0).** The end export of a boot and the run-end export may be sent only when 30 s have passed
since the last attempt was sent, so that an event written late by the service still falls inside. The verifier takes the last attempt from the
relay's, arm A's and the idempotency steps' lines and holds every try of the export to it. In a dry run the 30 s are scaled like every wait.

**Reading 26, one verdict and one event per key (check 6).** No key has two different signed verdicts; no chain event is named by the signed
replies of two keys; and the events that name a nonce are at most as many as the requests that carried it. Step S1 sends one nonce on three
lines on purpose and so may have three. Another nonce on several lines is a note.

**Reading 27, the evidence for a missing verdict (check 0).** A request none of whose attempts shows a verdict must have exactly one
`missing_verdict` line, with a null decision, a null status, no signature, and the outcomes, error and reason that follow from its attempt
lines. A request that got a verdict must have none. The reason follows one rule, the same in `signer_ladder.mjs` and here: if our own side
ended the ladder, an error of our own code included, it is `RELAY_LADDER_CUT`; otherwise the last attempt decides, whatever an earlier one
met: `RELAY_SIGNED_NO_DECISION`, `RELAY_UNSIGNED_REPLY`, or `RELAY_TRANSPORT_TIMEOUT` when it got no whole reply.

**Reading 28, byte identity (check 6).** Each logged reply text must hash to its logged SHA-256, and all signed replies under one key must be
the same bytes with the same status. A ladder stops at the first signed reply, so in the ordinary schedule there is seldom anything to compare;
the report says for how many keys there was. The steps I1, I4 and I5 make the comparison on purpose.

**Reading 29, contract violations (check 0).** A 409, a 400 `INVALID_IDEMPOTENCY_KEY`, or a signed verdict whose nonce, payment hash or subject
is not the request's, on a scheduled request. The harness stops the run when it meets one. The verifier fails the record, requires the
harness's line, and fails again if a scheduled request was sent afterwards. A C1 that met one is never traced to the signer.

**Reading 30, revocation (check 0).** No keyed revoke or restore was sent between the first and the last attempt of a request.

**Amendment 9.1, the steps I1 to I5 (check 6).** The harness makes them; they are in no other count and none of their verdicts reaches the
guest. Each is a single try with the whole ladder's time as its limit.

| Step | Fails check 6 | Printed, no failure |
|---|---|---|
| I1 replay | signed bytes or a status other than the stored ones; another event | an unsigned reply that no retry status covers; a replay header that is not `true` |
| I2 the same key, amount 2000 | a verdict; another event | a status other than 409; a 409 without both digests |
| I3 key in upper case | a verdict; an event; a request without `force_rule` deny | a reply other than the 400 |
| I4 two requests at once | two signed replies that differ; two events; requests not open together; no `force_rule` deny | an allow; two replies that are neither two equal verdicts nor one verdict and a 425 |
| I5 replay after C13's revoke | as I1; no C13 revoke in between | as I1 |

A step that got no reply, that could not be sent, or that never ran in a boot that ran to its end is lost. It is listed apart from the lost
repetitions and gives exit 5 like them.

**Amendment 7.1, the comparison number.** M of N: verdict requests that ended without a verdict, of those whose first attempt was sent, for the
relay, for arm A and together. No threshold hangs on it. The lines after it give the requests answered on attempt 1, those recovered on a later
one split by the replay header, and the missing ones by reason. A stopped run gives no number.

**Reading 32.** The number of missing verdicts whose nonce has a `signed` kernel record. It must be 0. A request of S1 is left out when the
signed record cites the verdict that another line got for the same nonce. The number is printed; the signature itself, without a verdict the
relay carried, fails check 8.

**In check 11.** A C1 whose ladder ended without a verdict is lost and traced to the signer or the network path only while reading 3 is on
(`readings.n1_signer_trace`), and is a P2 failure otherwise. A ladder our own side cut short is counted as our relay's, in the same 5 %.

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
  agreement, a 409 and a 400, a silent signer, a spent budget, an error of our own code, edited records and flipped characters.
- `test/stage3_attempts.test.mjs`, `stage3_selection.test.mjs`: the changed rules of check 11, and the comparison with the verifier at `c56f6f8f`.
- `node tools/ledger/mutate.mjs m39,m40,...`: one mutation for each check of `stage3.mjs` (m39 on), each caught by the test file named with it.
