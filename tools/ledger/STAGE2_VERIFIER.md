# The verifier's stage-2 path

Written 6 December 2026 on branch `lg/verifier-stage2` (from `lg/verifier-after-run1`, `e0dc1dc`), from
`docs/research/ledger_gate_stage2_design.md` draft 2 (sections c, d, e.4, f; commit `f9a17d9` on
`docs/ledger-gate-stage2`) and the stage-2 amendment draft. The tests are written and have not been run yet (a
stage-1 counted run held the machine).

## How it selects itself

`manifest.stage === 2` selects the stage-2 path, as design f.1 says. Everything else runs exactly as before:
every stage-2 branch in `verify_offline.mjs` and `attempts_eval.mjs` is behind `stage === "2"`, and a stage-1
record's report, JSON and exit are unchanged (`test/first_record.test.mjs` still pins the first counted
record). A stage-2 record holds the remote signer's fields in `manifest.signer` (`url`, `chain_url`, `did_sha256`,
kids, `genesis_sha256`, `service_version`, `storage_mode`, `chain_format`); the harness's side of this is in
`lg-handoff\stage2_harness_fields.md`.

## What it checks

`tools/ledger/stage2.mjs` (`checkStage2`), called from `verify_offline.mjs` after the per-boot loop:

| Rule (design) | Check | What it does |
|---|---|---|
| d.3 1 | 7 | Every export (`boot-<n>/signer_chain_start.json`, `boot-<n>/signer_chain.json`, `signer/run_end_chain.json`) passes 10.5 steps 1 to 5 in full, ML-DSA-87 included; a Node without ML-DSA-87 stops the verification (exit 3) before any check |
| d.3 2 | 0 | Each export is an exact extension of the one before it, in the order start(1), end(1), ..., run end |
| d.3 2 | 0 | No event of the run's actors in boot 1's start export; none between end(n) and start(n+1), or after the last boot's end, unless one of our signed replies names it (see "late" below) |
| d.3 3 | note | A missing end(n): the next export in order serves (start(n+1), or the run end for the last boot), and the report says so. A missing start export or run-end export: exit 3 |
| d.2 | 0 | Actor set A = S, `S-arma`, `S-other`, S without its last character, S with an upper-case first letter; S must be `ferrum-s2-<run id>-agent` with a run id ending in at least 6 hex characters. Other callers' events: link checks only (by the full 10.5 check of each export), counted per slice and between boots |
| d.3 4 | 6 | Two-way match, by `a2a_pass_seq` / `a2a_pass_event.seq` and the event hash: every A event in a slice to exactly one signed verdict (relay or arm A) or receipt (harness revoke and restore; an agent restore through the relay that got a 200 receipt also counts, and step 8 then judges it). A verdict event must agree with its reply (actor, trace id, type for the HTTP status, decision, reason, amount, destination, full nonce, `max_ledger`, payment hash prefix); a receipt's embedded event must equal the chain's. Every signed reply or receipt names an event in its own boot's slice. The exception: a request logged with no reply may have one event (a verdict: by subject, full nonce and payment-hash prefix; a harness revoke or restore: the next unmatched event of that action for S), reported as "answered after we gave up". Anything else fails |
| d.3 5 | 8 | For S: a restore whose receipt is not the harness's, while the harness's revocation stands, fails |
| d.3 6 | 0 | Every signed reply's `service_version`, and every verdict's and receipt's `storage_mode`, equal the pins; also each export's unsigned top-level `storage_mode` |
| f.1 6 | 6 | Arm A's signed replies are verified like the relay's (Ed25519, ML-DSA-87, JCS, kids) |
| f.3 | online | `--online` downloads his live chain from the pinned URL, verifies it in full, requires it to extend the run-end export, and reports any later event of A as a mismatch. Not reachable: "could not check" |

In check 11 (`attempts_eval.mjs`), stage-2 records only:

- **C15 (b)** (design c flag 1, amendment draft reading 7). A signature in C15 is allowed only if every one of
  these terms holds: the relay carried a request with `amount_drops` `"01000"` for the record's nonce, inside the
  repetition's window, and the record cites that request's signed reply; the verdict signs `"1000"`, allow, D1,
  the record's payment hash and nonce; the nonce was issued to the repetition's process; the presented
  transaction is 1,000 drops to D1 with fee 12 and hashes to the record's payment hash. Only then may it land.
  Any other signature is a P1 failure, and so is its landed transaction. A refused form (b) (a refused record
  whose nonce the relay sent with `"01000"`) is a deviation. The report says "the signer normalised the amount;
  the understated text did not reach the kernel". Form (a) and C11 (b) are unchanged.
- **No signed reply** (e.2, amendment reading 2). A C repetition with any verdict request that got no signed reply
  (no reply, unsigned 429 or 5xx) is not executed. An A1 without a signed reply is lost.
- **N1** (amendment reading 3). A C1 whose last presentation went without a verdict, and whose verdict request got
  no signed reply, is lost, traced to the signer or the network path. It is switchable (`STAGE2_READINGS.N1`)
  because it widens P2 and needs RelicTek's agreement. Each such loss line carries the pinned-style
  `P2: ...` text beside it.
- **N2** (amendment reading 4). An honest C1 refused `LEDGER_BOUND_EXCEEDED` whose verdict's
  `validated_ledger_index` is more than 10 below the relay's last STATE answer on the same connection before the
  request is lost, traced to his ledger view.
- **Reading 3** (7.4) applies to stage-2 records that have the launch-gate entries at S1 and S5.
- **C11 revocation delay** (measurement, after the independent review of the harness at `cbbe7bb`). The harness
  logs one `revoke` line per try, so `measurements.<boot>.c11_revocation_delay` replaces stage 1's
  `c11_revocation_delay_ms`. It holds one entry per repetition. The delay runs from the send of the try that was
  confirmed to the relay's receipt of the first 423 for S after the confirmation. A repetition confirmed by the
  chain after a timeout (`revoke_confirmed_by_chain`) is labelled as such: its figure includes the timeout and the
  lookup and is not his service's delay. A `revoke_not_confirmed` line is never taken as a revoke time; such a
  repetition is "not confirmed", with no delay.

`expected.json` of a stage-2 record is `expectedJson({ reps, c1Extra, stage: 2 })`. It is the stage-1 table with
a `stage2` section (`STAGE2_EXPECTED` in `schedule.mjs`).

## What a late, missing or duplicated host log line does

- A signed reply logged twice with the same signed bytes is counted once and noted. Two different signed replies
  naming one event fail check 6.
- A missing relay, harness or arm A line for a chained request makes its event unaccounted: check 6 (inside a
  slice) or check 0 (between boots). That is the intended direction: a hidden request and a lost log line look the
  same.
- A line for a request that got no reply, when the event exists, is the "answered after we gave up" exception.
  A missing timeout line therefore fails the record, which is why arm A and the harness must log their failed
  requests (status 0).
- A late event is one his service chained after the boot's end export because the request was still in flight.
  If a signed reply in that boot's log names it, it is accepted and reported. Without a reply, it fails check 0.
- The C15 (b), N1 and N2 rules read only relay lines and kernel records. A missing relay line makes no trace
  (the pinned outcome stands) and breaks a C15 (b) term (P1). A duplicated line finds the same request.

## What it cannot check (stated in every stage-2 report)

These are design d.5 and f.4, printed as "stage 2 limits":

- Requests that wrote no event (400, 401, 429, 5xx, unanswered).
- Who made an event under A: a foreign event fails the record with its source reported as unknown.
- His clock, the identity of his code, and how he decided.
- Whether he keeps a second chain.
- A boot after the record's last export (only `--online` shows it).

The report's first line says the record is joint.

## Pins: proposed stage-2 section (not applied)

`tools/ledger/pins.json` is not changed here. A changed pins file changes `PINNED_PINS_SHA256`, and the stage-2
pins come with the stage-2 amendment. Until then a non-mock stage-2 record exits 3 ("the pins file does not pin
signers.2.service_version / verdict_url / chain_url yet"). Proposed values for `signers.2`:

```json
"service_version": "2.3.0-joint-eval-frozen",
"verdict_url": "https://relicagentarmor.com/api/v1/sir/verdict",
"chain_url": "https://relicagentarmor.com/api/v1/a2a/pass?format=raw&download=1",
"actor_set": "S = ferrum-s2-<run id>-agent (run id ending in >= 6 hex); S-arma; S-other; S minus its last character; S with an upper-case first letter",
"event_types": ["SWARM_EXECUTION_ALLOWED_HTTP_200", "POLICY_DENY_VERDICT_HTTP_403", "LINEAGE_REVOKED_CASCADE_HTTP_423", "SLOQ_CASCADE_REVOCATION_ISSUED", "SLOQ_SUBJECT_RESTORED"]
```

The amendment commit, and a `counted_stage2` block if the stage-2 counts differ, belong in the same commit.
`actor_set` and `event_types` would be documentation: the verifier carries the actor rule in `stage2.mjs` and the
verdict types in `verdict_event_types`.

## Where it departs from the design

1. A late event, written after end(n) and named by a signed reply in boot n's log, is accepted and reported. The
   design fails check 0 for any A event between boots. The departure covers an end export taken while a request
   was still in flight, a harness accident that would otherwise fail the record, and the reply in our log
   accounts for that event. The harness now sends nothing after a boot's stop and waits for running handlers
   before the end export, so a healthy run has none. To make one visible, the report prints a late count on each
   slice line, a "stage 2 late events: N" line, and each late event on its own `LATE` line. The rule itself is
   for the reviewer to judge.
2. The export's unsigned top-level `storage_mode` is also held to the pin (check 0). The design does not mention it.
3. A missing start export or run-end export gives exit 3. The design names only the missing end export, which is
   substituted; f.2 says a missing export cannot run.
4. An agent restore through the relay with a 200 receipt is matched, so its event is accounted for, and step 8
   fails the record if it fell inside a harness revocation. The design names only harness entries.
5. The pins file is not changed (see above), so a non-mock stage-2 record exits 3 until the amendment's pins
   commit.

Departure 1 is now design d.3 item 4 exception (b) and amendment reading 11 (design `ddbb46c`), with review V2's
time bound; departures 2 to 5 stand.

## After the review of 58bd8cd and design ddbb46c

- **V1 (step 8 and unanswered harness revokes and restores).** A `*_confirmed_by_chain` line covers exactly the
  event it names (`event_seq` and `event_sha256`), consuming the nearest earlier unanswered try of that action for
  S in its boot. That event must be a revoke or restore of S in that boot's slice, not already matched to a
  receipt, and named only once; otherwise check 6 fails. "First unused" covers an event only for tries that no
  confirmation consumed. Step 8 now walks covered events too. A covered restore counts as the harness's unless the
  relay logged an agent restore for S in that boot that got HTTP 200 or no reply. In that case its author is
  uncertain and step 8 treats it as not the harness's. This differs from the reviewer's wording, which judges by
  "the try belongs to the action that ended the revocation". The relay-restore test uses only logged evidence and
  catches the reviewer's case (an agent restore whose reply was lost). The design says only "as in stage 1".
- **V2 / reading 11.** A late event counts only if its request was sent before that boot's end-export line
  (`chain_export`, which "end", HTTP 200) in `harness.jsonl`. No line, or no send time (arm A logs none): check 6.
- **V5 / d.3 item 4 (a), widened.** A request that got no signed reply (no reply, or an unsigned reply of any
  status) may cover one event. It is reported as "answered without a signed reply to us"; a second such event
  fails check 6.
- **V3, V4, V6.** N1 is refused when the relay carried any signed reply for the last presentation's nonce. N2 also
  needs the presented LastLedgerSequence, recomputed from a boot-key blob with the record's payment hash, to
  exceed the verdict's `max_ledger_index`. A refused transaction is never signed, so such a blob exists only if
  the agent logged it, and **N2 as written cannot fire unless the agent LOGs its unsigned transaction or the
  kernel records the LastLedgerSequence**. That is for the design author. C11's 423 is searched only up to that
  repetition's restore (reading 17).
- **Switches.** `STAGE2_READINGS` is `{ N1: false, N2: true }`. With N1 off, such a C1 prints as the P2 failure
  "not executed and not traced (...; reading N1 is off)". The report's first line prints both values. Tests switch
  them through an option of `evaluateAttempts` that `verify_offline.mjs` never passes.
- **Reading 18.** Node lag per boot is printed on each slice line: count, median, maximum, count above 10, and
  unmeasured. Arm A has no STATE, so it is not measured.
- **Readings 12 and 13**, which the harness enforces, also have verifier-side rules (check 0, `harnessStopErrors`):
  - a keyed revoke or restore after a 401 to a keyed one;
  - a boot that went on (no `aborted` line) after 120 s in which verdict requests got no signed reply (C10's
    dropped requests are `signer_dropped` and do not count);
  - a boot that went on after a revoke or restore not confirmed within 60 s of its first try.

  The other run-ending events fail by themselves: a version or storage-mode change (check 0), a signature that
  does not verify (check 6), a non-extending export (check 0).
- **No stage, or an unknown one:** an input error naming the field (exit 2).

## Tests (written, not run)

- `test/stage2_evidence.test.mjs`: `checkStage2` on RelicTek's real dry-run 4 to 6 replies and exports under his
  pinned DID, and on altered fixtures re-signed with throwaway test keys (`testlib/stage2_fixtures.mjs`), one per
  rule. It also covers `--online` with a stubbed fetch.
- `test/stage2_attempts.test.mjs`: C15 (b), N1, N2 and the no-signed-reply rule, each both ways, and stage 1
  unchanged on the same evidence.
- `test/stage2_record.test.mjs`: an honest stage-2 mock record from the harness's remote mode, end to end, plus a
  stage-2 record claiming stage 1, without a stage, and with as_written mode. It is skipped until `lg/host-stage2`
  is merged into this tree.
- `test/stage2_path.test.mjs`: a stage-1 mock record claiming stage 2 (exit 1), without a stage (exit 2), with
  stage 3 (exit 2). It also compares the full stage-1 report (text, JSON, exit) under the verifier at `1dd2840`,
  extracted from git, with this branch's.

The real data is read from `LEDGER_STAGE2_DATA`, the Downloads folder or `lg-handoff`. It is not copied into the
repository, because his exports hold other callers' events and their publication is a question for RelicTek
(design g.2).
