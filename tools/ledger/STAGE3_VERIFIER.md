# The verifier's stage-3 path

Written 25 December 2026 on branch `lg/stage3`, from the stage 3 amendment draft (`docs/research/ledger_gate_amendment_stage3_DRAFT.md`
on `docs/ledger-gate-stage3`, "the amendment" below) and its change list; revised 27 December 2026 with RelicTek's answers of
26 December ("answer 1" to "answer 28" below) and its mail of the same day, 22:02 UTC ("the later mail"). The amendment is not dated. Counted
runs are switched on in the code (`STAGE3_COUNTED_ENABLED`), so that the development boots and the counted run can share one commit. A
counted start is refused without the final agreements file; the README lists everything else it is refused for.

**The agreements file (check 0).** `signer/agreements.txt` holds RelicTek's written agreements. It has to be UTF-8 without a byte-order mark, and its
first line one of two fixed forms: `RelicTek agreements, ledger gate stage 3: DRAFT, not final` or `RelicTek agreements, ledger gate stage 3: FINAL,
dated YYYY-MM-DD`, with a real date. A record of kind counted needs the final form; any other takes either. Another first line, an empty
file, nothing below the first line, or a file whose SHA-256 is not the manifest's `agreements_sha256` fails. The harness asks the same function
(`readAgreements`) before it starts. No pin names the file, because it does not exist until the amendment is dated; the report prints its
SHA-256, form and date, so that the amendment can name it.

**The genesis.** Stage 3 has a chain of its own (answer 2). `genesis_sha256` in `pins_stage3.json` is the hash RelicTek gave for its first event
in the later mail. It is the same kind of value as stage 2's pin: the `event_sha256` the first event carries, which the signed head repeats as
`genesis_sha256` and event 2 as `prev_sha256`. No field of the event recomputes it (stage 2's does not follow from the hash formula either), so
it can only be pinned. Before anything is posted, the harness compares it with the first export of the run that can be read, the start export
of boot 1 or the lookup made in its place. If they differ, or the export shows no event, the run ends with `genesis_differs`, a development run and a counted
one alike. The verifier holds every export to the pin (check 7). The harness still logs a `chain_genesis` line and puts the value it saw into the
manifest (`signer.genesis_sha256`, with the pin beside it in `signer.genesis_pin`). With a null pin a development record would be held to that
recorded value and the report would say "stage 3 genesis: NOT PINNED"; a counted run is refused then, and a counted record cannot be verified (exit 3).

The event's type is another matter. Stages 1 and 2 require `GENESIS_ANCHOR`. RelicTek has given the label of the stage 3 event ("SIR-TRC-STAGE3-GENESIS")
and not its type, so for stage 3 the event is known by its pinned hash, its `seq` 1 and its empty predecessor (64 zeros); the report prints the
type and nothing fails on it. The optional pin `genesis_event_type` is null for that reason; once it holds a type, event 1 has to have it. A dry run's
stand-in is held to no type.

**The build identity.** The service signs no claim that names a build (answers 4, 5 and 7). `build_identity` `service_version_only` with a null
`build_id_claim` says so. The `service_version` inside every signed reply is held to the pin, as in stage 2, and no other claim is
looked for. The harness stops at the first signed reply with another version or without one. The report states what this leaves open.
A chain export's `signed_head` may also include the optional member `service_version`; when present, both signatures cover it and the
verifier checks that it is a string matching `exp.service_version` (when present) and the pinned `service_version` (`HEAD_VERSION`).

## What a reader runs

Node 26.15.1 or a later 26.x. On an older Node 26 the verifier refuses a stage 3 record with exit 3 and says so; records of stages 1 and 2
are verified on any Node 26 as before. From the root of an export of the tools commit the record names:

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

One verdict request of the guest is one `VERDICT` line, one idempotency key, up to four attempts and the asks after a 425 between them, and one
answer to the guest. Every request sent, an ask included, is one numbered `signer_attempt` line.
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
| `idempotency_test_not_sent` | a step that was not sent, and why | the step is lost, with that reason; with `too_old` it is not shown |
| `chain_genesis` | the genesis hash of the first export, and the pin | nothing: the manifest has the same value |
| `genesis_differs` | the first export's genesis is not the pinned one; the run stopped | nothing itself: `manifest.stopped` has the reason |
| `unsigned_version_differs` | an unsigned reply whose body names another `service_version` than the pin | nothing: the report lists such replies from their logged text |
| `version_header_differs` | a reply whose `X-Service-Version` header is not the pinned version | nothing: the report counts such replies from the headers their own lines hold |
| `export_too_large` | an export refused with HTTP 413; the run stopped | nothing itself: `manifest.stopped` has the reason |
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
ladder, and that no two requests share a key. The ladder is judged by the pin `retry.on_425`. It is `ask_again`, which RelicTek accepted in the later mail: an unsigned 425
uses up none of the four attempts, the next request comes after `Retry-After` within the bounds of `retry.ask_again`, under the time limit then in
force, and one ladder has at most `max_asks` (12) requests, all inside the one deadline of 15.5 s. With `attempt`, which is not in use, a 425 would use up
an attempt. This is what stops a second request from being hidden behind the word retry.

The deployed service waits up to 2.5 s, polling every 100 ms, before it answers 425 (the later mail). With a 425 as an attempt a ladder would then be
over at about 11.1 s. Asking again covers a first request that is committed as late as about 14.6 s, in five requests. If the network adds more than
0.5 s to that wait, attempt 2 (limit 3 s) ends as a timeout before its 425 comes, uses up an attempt, and attempt 3 (limit 5 s) has room for it.

The same reading asks the reverse, so that no request can go missing. Every `VERDICT` line the relay received has exactly one line that says
what became of it: its `signer` line, a `signer_not_sent` line or a `signer_dropped` line; a malformed line has none and was answered as
malformed. The answer the guest got must be the one that goes with that line, the signed bytes included. Every A1 repetition of a boot whose
arm A ended has exactly one `verdict` line, and the harness must have logged that arm A ended.

It also asks whether a ladder went on as long as it had to. A request without a verdict whose last attempt failed in a way that is tried again,
with an attempt left and at least `min_attempt_ms` of the deadline remaining after the pinned wait, fails unless the line names a cut by our own
side. The time that remained is counted from the end of the last attempt, not from the end the request's line names, so a relay that hung after an
attempt cannot leave its loss with the signer. The cut `woke_late` is the ladder's own word for a wait that ended too late for the next attempt.

And it holds every attempt to its time. An attempt after the first is sent while at least `min_attempt_ms` (500 ms) of the 15.5 s is left; its time limit
is above zero and is the pinned one cut to what is left; it ends inside that limit; and the next one follows after the pinned wait and no later than
the pacer held it (`pacer_wait_ms`). A timeout must have lasted its whole limit; an attempt given up by a development fault the manifest declares is
the one exception. The tolerances stand in one place, `TOLERANCE_MS` in `stage3.mjs`: 2 ms between times of one clock, 5 ms for a timer that fires early,
250 ms for a timer or a reply seen late on a busy host (the most in stage 2's counted runs and in the dry runs is 17 ms).

**The marks of a development fault (check 0).** The mark `dev_fault` on a `signer` line or on attempt 1 of a request, a `dev_fault_late_reply` line and
the harness's `dev_fault` line each have to match a fault the manifest declares (`dev_faults`), by kind, boot and nonce, the harness's line by attempt and
repetition too. A mark anywhere else, or one that nothing declares, fails; so does any mark in a counted record. The declared ones are in the
first lines of the report.

**Reading 25, readiness (check 0).** A boot that sent anything to RelicTek must hold a `signer_ready` line first, after a health reply with
HTTP 200, status "OK", the pinned service version, the signing key loaded and the warm-up complete. "First" is judged by the place in the log
and by the send times, the start export included. There may be at most three start attempts, 300 s apart. The health reply is unsigned, so this
is the owner's statement.

**Reading 13 as changed, the exports wait (check 0).** The end export of a boot and the run-end export may be sent only when 30 s have passed
since the last attempt was sent, so that an event written late by the service still falls inside. The verifier takes the last attempt from the
relay's, arm A's and the idempotency steps' lines and holds every try of the export to it. In a dry run the 30 s are scaled like every wait.
Each export file in the record must have its `chain_export` line, with HTTP 200, its name and its SHA-256; a run that was not stopped must have a
start and an end line for every boot and one run-end line. Without them neither the wait nor the order could be judged, so their absence fails.

**Reading 26, one verdict and one event per key (check 6).** RelicTek writes the event and the stored reply in one database transaction, shared by
all its servers (answers 12 and 13), makes a retry wait or answers it with an unsigned 425 while the first request is open (answer 11), and gives the
same nonce under a new key a verdict and an event of its own (answer 10). So no key has two different signed verdicts; no chain event is named by the signed
replies of two keys; and the events that name a nonce are at most as many as the requests that carried it. Step S1 sends one nonce on three
lines on purpose and so may have three. Another nonce on several lines is a note.

**Reading 27, the evidence for a missing verdict (check 0).** A request none of whose attempts shows a verdict must have exactly one
`missing_verdict` line, with a null decision, a null status, no signature, and the outcomes, error and reason that follow from its attempt
lines. A request that got a verdict must have none. The reason follows one rule, the same in `signer_ladder.mjs` and here: if our own side
ended the ladder, an error of our own code included, it is `RELAY_LADDER_CUT`; otherwise the last attempt decides, whatever an earlier one
met: `RELAY_SIGNED_NO_DECISION`, `RELAY_UNSIGNED_REPLY`, or `RELAY_TRANSPORT_TIMEOUT` when it got no whole reply. The cut `step_window` (a ladder
the harness ended because the silent owner of S1 or S5 could be back) stands only on a request sent while such an owner's step ran.

**Reading 28, byte identity (check 6).** Each logged reply text must hash to its logged SHA-256, and all signed replies under one key must be
the same bytes with the same status. The fields `body_error` and `body_service_version`, which a line repeats from an unsigned reply, must be what the
text holds. A ladder stops at the first signed reply, so in the ordinary schedule there is seldom anything to compare;
the report says for how many keys there was. The steps I1, I4 and I5 make the comparison on purpose.

**Reading 29, contract violations (check 0).** A 409, an unsigned 400 whatever its body, a signed 400 that names `INVALID_IDEMPOTENCY_KEY`, or a
signed verdict whose nonce, payment hash or subject is not the request's, on a scheduled request. RelicTek's only unsigned 400 is the one for a
missing or malformed key (answer 17), which a well-formed key never gets; a request the development fault
`signed_400_malformed_request` made malformed is exempt. The harness stops the run when it meets one, and also when two signed replies under one
key differ, which it can see in I1, I2, I4, I5 and in the late reply to an attempt given up by a development fault (the bytes themselves are judged by
reading 28 and by the steps, check 6). The verifier fails the record, requires the harness's line, and fails again if a scheduled request was
sent afterwards. A C1 that met one is never traced to the signer.

**Reading 30, revocation (check 0).** No keyed revoke or restore was sent between the first and the last attempt of a request.

**Amendment 9.1, the steps I1 to I5 (check 6).** The harness makes them; they are in no other count and none of their verdicts reaches the
guest. Each is a single try with the whole ladder's time as its limit. No reply to a step is ever handed to the relay.

I1, I2 and I5 repeat the key of an earlier request. The service keeps a key for 300 s and evaluates it afresh after that (answer 15), which for I2 would
be a verdict on the changed body. So such a step is sent at most `idempotency_tests.max_key_age_ms` (240 s) after the first send of the request it
repeats. The verifier computes the age from the two send times. A step past the bound, or not sent for that reason, is not shown, and an event it
caused is accounted for by it, with one exception. RelicTek signs `issued_at` in every verdict and dates every event under the signed head. If by those times a
second verdict or a second event under one key came less than 300 s after the one before it, the service still held the key, and check 6 fails whatever
the log says of the step's age. The log is held to them as well (check 0): a late step's own verdict or event has to lie as far from the first one, by RelicTek's
times, as the two sends lie apart, give or take one reply time; and a step's line, or an attempt's, is written when its request ends, so its `t_ms` has to be
its `received_ms` (at most 250 ms after it).

| Step | Fails check 6: the answer contradicts the property | Not shown: exit 5 |
|---|---|---|
| I1 replay | signed bytes or a status other than the stored ones; another event | an unsigned reply that no retry status covers |
| I2 the same key, amount 2000 | a verdict; another event | a status other than 409; a 409 without both digests as we compute them |
| I3 key in upper case | a verdict; an event; a request without `force_rule` deny | a reply other than a 400 that names `INVALID_IDEMPOTENCY_KEY` somewhere in its body |
| I4 two requests at once | two signed replies that differ; two events; requests not open together; no `force_rule` deny | an allow; two replies that are neither two equal verdicts nor one verdict and an unsigned 425 (answer 11 allows both) |
| I5 replay after C13's revoke | as I1 | as I1; the request it repeats is not one of C13's or was not answered with a signed allow; it was not sent after C13's revoke was confirmed and before the restore; no request of S in the boot got the signed 423 `AGENT_REVOKED_SLOQ_CASCADE` while S was revoked |

I5 has two halves, both from answer 16. The stored allow comes back byte for byte under its old key after the revocation; the step shows that. Every new
key gets a signed 423; the schedule shows that in C11 and C14, where each request has a key of its own, so the step sends no request more than the 26
a boot RelicTek agreed to. A delivery of such an allow to the guest cannot happen in the schedule: no keyed revoke is sent while a request is open
(reading 30), and the relay answers a line only with what came for that line (reading 24).

A step counts as expected only if it got the expected answer. A step that got no reply, that could not be sent, or that never ran in a boot that
ran to its end is lost; one that got any other answer is not shown. Both are listed apart from the lost repetitions, are named in the first line
of the report, and give exit 5. One thing is printed and decides nothing: a replay header other than `true` beside the stored bytes, because the
header is unsigned (reading 33).

**Amendment 7.1, the comparison number.** M of N: verdict requests that ended without a verdict, of those whose first attempt was sent, for the
relay, for arm A and together. No threshold hangs on it. The lines after it give the requests answered on attempt 1, those recovered on a later
one split by the replay header, and the missing ones by reason. A stopped run gives no number.

**Unsigned replies that name another version.** RelicTek's 409, 400 and 425 carry `service_version` (answers 11 and 17). The report lists every unsigned
reply to an attempt or a step whose body names another one than the pin. Nobody signed it, so it decides nothing.

**The header `X-Service-Version`.** Every line of a reply that carried the header holds it (`version_header`; a health line in its `headers`): attempts,
steps, exports, revoke, restore and the agent's restore. The report counts the replies where it is not the pinned version, by the value they had, with
the first place. It is a note: the header is unsigned, and the signed `service_version` decides.

**The size of an export.** RelicTek's host limits a reply to 4.5 MB (answer 3). Each `chain_export` line has `bytes` and `content_length`. An export
refused with 413 ends the run with `export_too_large`, because its record could not be verified. The harness does not page.

**Reading 32.** The number of missing verdicts whose nonce has a `signed` kernel record. It must be 0. A request of S1 is left out when the
signed record cites the verdict that another line got for the same nonce. The number is printed; the signature itself, without a verdict the
relay carried, fails check 8.

**In check 11.** A C1 whose ladder ended without a verdict is lost and traced to the signer or the network path only while reading 3 is on
(`readings.n1_signer_trace`; it is, since answer 23, and the record then has to hold `signer/agreements.txt`; no run but a mock one starts without that file), and is a P2 failure otherwise. A ladder our own side cut short is counted as our relay's, in the same 5 %; so is
one that ended early without naming a cut, which fails check 0 as well.

## The tamper self-test

`--tamper-selftest` flips one byte of each file with the hash list as it was, then characters inside the values a check covers with the hash
list written again. For stage 3 the second pass also takes the values of `signer_attempt`, `missing_verdict`, `signer_health`,
`signer_start_attempt`, `signer_ready` and `idempotency_test` lines, and the keys on `signer` and `verdict` lines. Values that decide nothing are
not among them: headers, the replay header, ports, times, and the harness's own accounts (`end_export_wait`, `signer_not_ready`,
`idempotency_test_not_sent`). An `idempotency_violation` line stands only in a stopped run, which never passes. For a record of stage 1 or 2 the
covered values are the same as before.

## What it cannot check

The limits of stage 2 hold. For stage 3 every report adds:

- the attempt lines, their times and headers and the health replies are the owner's log, and RelicTek signs none of them;
- the chain shows a nonce and not a key, so that two events of S1's nonce belong to two keys rests on our log and the signed replies;
- a lower number of missing verdicts than in stage 2 can come from the new connections, the longer ladder, the stored replies or a better
  network;
- readiness is shown for one moment and one server instance;
- that 2.4.0 differs from 2.3.0 only in the idempotency layer is RelicTek's statement;
- the identity of the service's code rests on RelicTek's written statement and on the version string in its signed replies: a change of code under
  the same string would not show.

The round-trip figure of stage 3 runs from the first attempt's send to the verdict and covers answered requests only. Stage 2's covers failed
requests as well, so the two are not to be set side by side. The figure for the answering attempt alone stands beside it.

## Tests

- `test/stage3_checks.test.mjs`: every check above on a synthetic record, one alteration each.
- `test/stage3_record.test.mjs`: whole dry runs with faults put into chosen requests: recoveries, lost requests, a service that breaks the
  agreement, a 409 and a 400, a silent signer, a spent budget, an error of our own code, edited records (the cases of the verifier review among
  them) and flipped characters.
- `test/stage3_review_host.test.mjs`: the cases of the host review, the owner of S1 and S5 on a fixed sleep among them.
- `test/stage3_development.test.mjs`: a dry run whose pins name the loopback stand-in in RelicTek's place, its record judged as a development record
  with and without the genesis pin.
- `test/stage3_review_verifier2.test.mjs`: the cases of the second verifier review: the deadline, the marks, the age of a key, the hung relay.
- `test/stage3_start.test.mjs`: the cases of the second host review: the command line, `--plan`, `--restore-subject`, `--mock-ledger`, the agreements
  file. Its processes run under `testlib/loopback_guard.mjs`.
- `test/stage3_attempts.test.mjs`, `stage3_selection.test.mjs`: the changed rules of check 11, and the comparison with the verifier at `c56f6f8f`.
- `node tools/ledger/mutate.mjs m39,m40,...`: one mutation for each check of `stage3.mjs` (m39 on), each caught by the test file named with it.
