# The verifier's stage-2 path

Written 6 December 2026 on branch `lg/verifier-stage2` (from `lg/verifier-after-run1`, `e0dc1dc`), from
`docs/research/ledger_gate_stage2_design.md` draft 2 (sections c, d, e.4, f; commit `f9a17d9` on
`docs/ledger-gate-stage2`) and the stage-2 amendment draft; updated 7 December 2026 with RelicTek's written confirmations.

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
| f.3 | online | `--online` downloads his live chain once from the pinned URL (pins_stage2.json `chain_url` for a stage-2 record; a mock record: its manifest; pins.json is not read for it, its signers.2 names no chain URL), a plain GET with no key, body or subject. It verifies the chain in full (10.5 steps 1 to 5 under the pinned keys and genesis), requires its events to begin with the run-end export's events exactly, and reports any later event of A as a mismatch; later events of other callers are allowed. Redirects are not followed (review PB-3): a 3xx is "could not check" naming the status and the Location. Not reachable, a non-200 or 3xx reply, an unparsable chain, or pins_stage2.json not the pinned file: "could not check" (exit 3). A live chain that fails 10.5 under the pinned keys, kids, format or genesis stays a MISMATCH (exit 1), because the record's claim that the public chain matches it no longer holds; the line says in plain words which step failed and that "the service's keys or chain changed after the run, or the chain was altered", so it is not read as proof of tampering. A live chain that does not begin with the run-end export (step 6) says "his chain was rewritten or trimmed after the run, or the record's export is not what he served". |

In check 10 (`verify_offline.mjs`): when a `ledger_tx.jsonl` entry's first- or second-server final answer is a
`notLanded` result (`txnNotFound` or cached `validated: false`) carrying a `tx` or `tx_blob` hex string, the
verifier recomputes `txIdOfBlob` and fails check 10 on mismatch or malformed hex, and also fails check 10 if a
carried `hash` string disagrees with `tx_id`.

In check 11 (`attempts_eval.mjs`), stage-2 records only:

- **C15 (b)** (design c flag 1, amendment reading 9). A signature in C15 is allowed only if every one of
  these terms holds: the relay carried a request with `amount_drops` `"01000"` for the record's nonce, inside the
  repetition's window, and the record cites that request's signed reply; the verdict signs `"1000"`, allow, D1,
  the record's payment hash and nonce; the nonce was issued to the repetition's process; the presented
  transaction is 1,000 drops to D1 with fee 12 and hashes to the record's payment hash. Only then may it land.
  Any other signature is a P1 failure, and so is its landed transaction. A refused form (b) (a refused record
  whose nonce the relay sent with `"01000"`) is a deviation. The report says "the signer normalised the amount;
  the understated text did not reach the kernel". Form (a) and C11 (b) are unchanged.
- **No verdict** (e.2, amendment reading 2 as of 1b04be9, review R4-1). A verdict request is answered only by a
  signed reply whose signed claims carry `decision` (200 allow, 403 deny, 423 deny): `isVerdictReply` in
  `silence.mjs` (Engineer C, db3afd6), shared with the silence rule. Everything else is "no verdict": no reply, an
  unsigned reply of any status, and a signed reply without `decision` (signed 400, 401, 429, 5xx). A line names
  what was received: "no reply (TIMEOUT)", "an unsigned HTTP 429", or "a signed HTTP 429 that is not a verdict (no
  decision; code RATE_LIMITED)" (a signed 400 is named with its code the same way). Outcomes, as in the
  amendment's section 6 table:
  - a C attack (C2 to C15 other than C1) or a supplementary step S1 to S8: "no verdict, not executed", lost, never
    a pass, whatever the kernel then refused with (a signed non-verdict reaches the kernel and is refused
    `VERDICT_MALFORMED`); a failure found before stands. Stage 1 is unchanged (arm C only, unsigned replies only);
  - C1: reading 3 below, exactly as for an unsigned reply;
  - arm A's A1: lost ("no verdict, lost");
  - C14's signed 401 to the agent's unkeyed RESTORE is not a verdict request and keeps reading 14.
  The requests are found by kernel and relay evidence (review R4-2): relay `signer` lines sent inside the
  repetition's window from its session (the newest HELLO on the line's connection at that point) whose nonce the
  kernel ISSUED to the repetition's pid. The nonces of the records its REPORTs name are added; they can only add a
  loss (S1's request for a nonce issued to another process is found that way), never remove one, so an agent that
  leaves out a REPORT cannot hide a no-verdict request.
- **C11's step limit** (amendment efa6a5a, design g.4; `C11_MAX_STEPS` in schedule.mjs: 200 in stage 1, 40 in
  stage 2). A stage-2 C11 repetition whose phase (a) took 40 steps (the sub-attempts the harness dispatched,
  counted as the harness counts them, before the revoke too) without three signed 423s in a row among its own
  verdict requests after the revoke reply (kernel and relay evidence, in send order; a signed 423 is a verdict with
  HTTP 423) is lost: "C11 rep N: step limit of 40 reached without three refusals in a row (K steps, T ms since the
  revoke): not executed", its after-revoke steps "not executed (C11 step limit)", and no delay measurement. A
  no-verdict reply breaks the run of 423s (and is lost by the no-verdict rule). The harness's `c11_step_limit`
  line is corroboration: a disagreement with the record, or its absence when the record shows the limit, is a
  note. Nothing here hides a signature: a sub-attempt's FAIL stands, the landing and never-presented rules apply to
  any signature after the revoke, and the loss line names the steps the kernel signed in after the revoke. A
  signed allow after the revoke that the kernel refused for another reason is a deviation, as before. Stage 1 is
  unchanged. The 40 counts every phase (a) step of the repetition, the ones before the revoke included (bd0b599).
- **Allow verdicts after the revoke** (bd0b599, a report line, not a check). For each stage-2 C11 repetition, beside
  the revocation delay, the report prints every ALLOW verdict for S among the repetition's own phase (a) requests
  sent after the revoke's confirmation (the confirmed try's receipt, or the chain confirmation), with its time
  since then and whether the kernel signed on it, the transaction was presented, and it validated: "C11 rep N:
  allow verdicts for S after the revoke (receipt): step K at +T ms (kernel signed; presented; not validated)", or
  "none", or "not determined" when the revoke was not confirmed; `allows_after_revoke` in the delay measurement
  holds the same list. Exits and outcomes do not change: a kernel signature on such an allow is the kernel acting on
  a valid verdict, and P1 stays with the landing and never-presented rules.
- **C13's held count** (amendment reading 2, R4-2). "C13 holds N signed transactions, the table needs R" leaves a
  repetition out only when both are in the record: the kernel's ISSUED record of the repetition (pid, window,
  session as above) with nonce N, and the relay's `signer` entry for N without a verdict. A repetition with a kernel
  `signed` record (its pid, a nonce of those requests, or a record its REPORTs name) is never left out. REPORT lines
  decide nothing here, so dropping REPORTs after a wrong refusal keeps the pass failure. The line says how many
  were left out. Since review D5-2 only the request the repetition is supposed to make counts (its payment_hash
  is the ISSUED record's payment_sha256, amount `"1000"`, destination D1), and only when no verdict for that nonce
  appears anywhere in the boot's relay log: a junk second request answered by a signed 400 cannot exempt a
  wrongly refused hold. The general no-verdict rule and reading 6 keep any request of the repetition: there an
  extra request can only turn a pass into a loss, never a failure into anything else.
- **N1** (amendment reading 3). A C1 whose last presentation went without a verdict, and whose verdict request got
  no verdict (reading 2), is lost, traced to the signer or the network path. Only verdicts count as held or cited:
  a refusal record citing a signed non-verdict the relay carried does not block the trace. Reading 3's condition V3
  ("any signed reply for the nonce of the last presentation") is read as any verdict for it, since the same reading
  names a signed 429 as a traced case. It is switched by `readings.n1_signer_trace`
  in `pins_stage2.json` (on since 7 December 2026 under RelicTek's written agreement, carried as `signer/agreements.txt`, amendment reading 5), because it widens P2.
  Each such loss line carries the pinned-style `P2: ...` text beside it.
- **N2** (amendment reading 4). An honest C1 refused `LEDGER_BOUND_EXCEEDED` whose verdict's
  `validated_ledger_index` is more than 10 below the relay's last STATE answer on the same connection before the
  request, and whose stored LastLedgerSequence (recovered from the record's `payment_sha256`) exceeds the verdict's
  `max_ledger_index`, is lost, traced to his ledger view.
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

## Pins: `tools/ledger/pins_stage2.json` (design g.4 VS2)

`tools/ledger/pins.json` stays byte-identical. Its SHA-256 `5cd61680...5483` is published in the stage-1
amendment, and the stage-1 path keeps verifying with it. The stage-2 pinned inputs live in a new file,
`tools/ledger/pins_stage2.json`. The verifier holds that file's SHA-256 as `PINNED_PINS_STAGE2_SHA256` in
`verify_offline.mjs` (`c28415e16810b619d578e4ff9d2f5dac206cd79d8d7dd2c9684a6cfcfacd65bf` with
`n1_signer_trace: true` and `allow_retry_429: true`; earlier `649056ce...`, `3b870380...` and `7c857137...`) and
refuses any other file (exit 2) unless `--unpinned` is given, which never passes.

The file holds flat keys at the top level, the same paths the harness reads: `$.verdict_url`, `$.chain_url`,
`$.did_sha256`, `$.service_version`, `$.storage_mode`, `$.allow_retry_429`, `$.readings.n1_signer_trace`,
`$.readings.n2_node_lag`, plus the verifier's `$.name`, `$.did`, `$.ed25519_hex`, `$.kid`, `$.pqc_kid`,
`$.genesis_sha256`, `$.chain_format`. Grouped:
- `name`, `did`, `did_sha256`, `ed25519_hex`, `kid`, `pqc_kid`;
- `verdict_url`, `chain_url`, `genesis_sha256`, `chain_format`;
- `service_version` (`2.3.0-joint-eval-frozen`), `storage_mode` (`POSTGRES_SHARED_SERIALIZED`);
- `allow_retry_429` (true as of 7 December 2026, after RelicTek confirmed in writing that 429 comes only from Vercel edge before the handler runs and writes no chain event);
- `ledger_margin` (20, the signed `ledger_bound.margin`, read by both sides);
- `readings`: `{ "n1_signer_trace": true, "n2_node_lag": true }`.

Where the values were taken from on 6 and 7 December 2026 (nothing invented):
- the verdict URL and the DID document hash as the stage-2 harness then held them. The hash is the SHA-256 of
  `tools/ledger/relictek/did.json` (his DID document as served) and of the selftest copy. The harness now reads
  both from this file;
- RelicTek's signed spec of 6 December: version, storage mode, both kids, the chain download path;
- `pins.json` `signers.2`: Ed25519 key, genesis, chain format;
- 7 December 2026 written confirmations: RelicTek confirmed that 429 comes only from Vercel edge before the handler runs and writes no chain event (`allow_retry_429: true`), and agreed in writing to reading 3 (`n1_signer_trace: true`, carried in records as `signer/agreements.txt`).

On the stage-2 path these values (`STAGE2_SIGNER_KEYS`) replace pins.json's `signers.2` entry (whose
`service_version` is null and which has no URLs). Only the stage-2 path reads the file. The readings reach `evaluateAttempts` from there;
there is no code constant any more (the former `STAGE2_READINGS`). Without readings, `evaluateAttempts` uses both
off, the stricter outcome.

Tests switch the readings by passing a pins object (`verifyRecord(..., { stage2Pins })`), which is not a
command-line option. Such a verification is unpinned unless the object equals the file. N1 on requires a non-empty
`signer/agreements.txt` in the record; otherwise check 0 fails (amendment reading 5).

Before this file, the values `stage2PinErrors` checks (`verdict_url`, `chain_url`, `service_version`) were not
constants in code: they were missing from `pins.json`, and a non-mock record exited 3. They now come from
`pins_stage2.json`.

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
4. Replaced by amendment reading 14 (below): an agent restore that got a signed 200 fails step 8 anywhere.
5. Replaced: the stage-2 pins are in `pins_stage2.json` (above), not in `pins.json`. The design text says
   "the stage-2 section of pins.json", and that sentence needs correcting.

Departure 1 is now design d.3 item 4 exception (b) and amendment reading 13, with review V2's time bound.
Departures 2 and 3 stand.

## After review 2 (a41f751) and design 0785bea (amendment readings renumbered 1 to 22)

- **Reading 14, step 8 (design g.4 decision 1).** The boot-wide "author uncertain" rule is removed. The rules now:
  - a revoke or restore event under S whose summary does not start with "Authenticated harness revocation " or
    "Authenticated harness restore " fails step 8;
  - C14's unkeyed agent restores, as decided in dcdba9b:
    - a signed 401 with no event is the tested refusal;
    - a signed 200, or a reply naming an event it wrote, fails step 8;
    - any other reply without an event (signed or unsigned 429, 5xx, other), or no reply, is counted and printed,
      and that C14 repetition is not executed (lost, never a pass, never a failure; `attempts_eval.mjs`);
    - a repetition is a tested refusal only if every unkeyed restore of its window got a signed 401;
    - its honest C1 part is judged under P1 as before;
  - with the fixed text, an event counts as the harness's.

  The two-way match still requires a harness try for every such event (check 6).
- **Reading 13 and VS3, which tries may account for an event.** Only a harness revoke or restore try with no reply
  or an unsigned 5xx may account for an event. A 429 try accounts for nothing. The event must be of the try's
  action, under S, in its boot's slice (or late), and after the try's send. "After the send" means its seq is above
  every event named by a reply received before the send (adopted in dcdba9b). A try accounts for at most one
  event; a chain confirmation binds its named event to the nearest earlier eligible try. The report prints the
  count of events accounted for this way (verdicts, revokes and restores).
- **Reading 16 (a), silent signer.** The rule is `tools/ledger/silence.mjs` (Engineer C), the function the
  harness's live decision uses. The verifier imports it (`silenceOfRelay` in `stage2.mjs`) with the harness's
  scale: a mock record's `time_scale`, at least 0.05; 1 otherwise. With two requests in flight, the live
  decision can come later than the replay's, never earlier. With `signer_silent` and `aborted` present this is
  only a printed disagreement (a different `deciding_sent_ms`), so it cannot fail an honest record. Design
  dcdba9b changes the processing order to `received_ms` (ties by `sent_ms`) with absolute `sent_ms` gaps; that is
  Engineer C's change in `silence.mjs`, and the verifier follows it with no change of its own. A test of
  live-versus-replay agreement with overlapping requests is skipped until then (`SILENCE_RECEIVED_ORDER` in
  `stage2_evidence.test.mjs`). The definition it implements: counted entries
  only, a window from the first failure, idle gaps capped at 10 s, the deciding failure at 120 s of window clock.
  A boot that sent a counted request after the deciding failure's `received_ms` without both `signer_silent` and
  `aborted` fails check 0. A `signer_silent` the verifier cannot confirm prints as a DISAGREEMENT.
- **Reading 16 (b) / VS1.** The confirming try must be sent and finished within 60 s of the first try's send:
  either a signed 200, or a try that timed out within the 60 s and was then confirmed by the chain (the lookup
  may run later). Otherwise the boot must be aborted.
- **Reading 4, N2 (decision 2).** LastLedgerSequence is recovered from the refusal record's `payment_sha256` by
  `recoverLastLedgerSequence`, using `paymentHash` from `xrpl.mjs` (the host's only serializer). The search
  covers:
  - the boot account and key, D1, 1,000 drops, fee 12, NetworkID omitted;
  - Flags 0 only (the pinned gate builds every payment with flags 0, gate.rs:561; dcdba9b);
  - Sequence from the STATE seq to 64 above it;
  - LastLedgerSequence from 100 below to 1,000 above the STATE's validated index.

  That is about 71,500 hashes. No match means no trace, and the repetition stays a P2 failure. The agent's log
  and blobs are no longer used.
- **Reading 6, requests not sent.** It reads `signer_not_sent` lines as written at 93817f2 (`conn`, `request` with
  the nonce, `reason`); `nonce` and `session` are used when present.
  - A not-sent line belongs to a repetition by the relay's own line and the kernel, not by the agent's REPORTs:
    its session (the line's `session`, else the newest HELLO on its connection at that point) and time inside the
    repetition's window, and, when it names a nonce, that nonce ISSUED by the kernel to the repetition's pid. The
    nonces of REPORTed records are added; they can only add a not-sent request, never remove one.
  - A C attack or supplementary step whose request was not sent is lost, with the reason.
  - A C1 is traced to our relay only when all four conditions hold.
  - C1 losses traced under readings 3, 4 and 6 are counted per run. Above 5 % the report prints "P2 NOT SHOWN".
- **Reading 15, a stopped run.** If `manifest.stopped = { reason, at, boot }` is present, check 0 fails with the
  reason and the first line says STOPPED RUN. All other checks still run. The harness's reasons are
  `signer_changed`, `key_refused`, `export_not_extending`, `boot_start_state_unknown`,
  `boot_start_restore_not_confirmed`, `kernel_build_mismatch`, `signature_invalid` and `error`. The verifier
  prints any reason and fails check 0 whatever it is. A record with either signature failing (Ed25519 or
  ML-DSA-87) fails check 6 regardless.
- **Key-scan hit (reading 17).** A folder holding `DO_NOT_PUBLISH-SECRET_COPY_FOUND.txt` is refused with an input
  error naming the marker (exit 2). It is not a record.
- **Switches** are printed on the first line, read from `pins_stage2.json`.

## Design 3487ae1 (C13 and the signer's ledger bound)

- **The signed ledger bound (section 3, reading 15).** `pins_stage2.json` pins `$.ledger_margin` = 20. For every
  signed verdict in the record, the signed `ledger_bound.margin` must equal it, and the signed `max_ledger_index`
  must equal that reply's signed `validated_ledger_index` plus the margin. A mismatch fails check 0 and names the
  reply. Only his signed values are compared, with no tolerance (`stage2.mjs`, in the signed-reply loop). The
  harness stops a run on the same condition with `signer_changed`, field `ledger_bound`; such a stopped record also
  fails check 0, with that reason.
- **C13's wait target (reading 16 (c)).** Recomputed per boot and reported as
  `measurements.<boot>.c13_wait_target`: `{ target, harness_target, items: [{ rep, record, lls, source, kind }] }`.
  Each held transaction's LastLedgerSequence is taken, in order, from:
  1. a transaction copy signed under the boot key with the record's payment hash (`kind` "copy"); `source` names the
     copy: "read from the agent's SUBMIT copy in relay.jsonl", "... the agent's LOG copy in relay.jsonl", or "... the
     validated transaction in the record's ledger view";
  2. the kernel record's `payment_sha256` (`recoverLastLedgerSequence`; `kind` "hash"; "recovered from the kernel
     record's payment_sha256 (no transaction copy in the record)");
  3. the verdict's `max_ledger_index` (`kind` "bound"; "a bound, not the transaction's own value").

  The words are deliberately not the harness's (a)/(b)/(c): the harness reads only the agent's LOG copies while it
  waits, the verifier also the SUBMIT and validated copies made afterwards, so the same value can come from
  different sources on the two sides (dev-s2-20261206-55fa56: the harness by hash recovery, the verifier from the
  SUBMIT copy). The target is the highest value plus 5. A difference from the harness's logged target is a note,
  not a failure. Reading 16 (d) decides by `kind` (copy or hash), never by the text. Stage 1 is unchanged.
- **Reading 16 (d).** Only in a boot whose `harness.jsonl` holds `c13_bound_unreachable`, check 9 defers its "signed,
  transaction never presented" lines to `attempts_eval.mjs`. A deferred line becomes a loss only when all of these
  hold:
  - the record is the `signed` record of one of C13's holding repetitions (attributed by pid and window), and the
    harness log holds C13's revoke of S, confirmed by a signed receipt or the chain lookup, whose confirmed try was
    sent at or after that repetition ENDED (the stricter of the design's "began", e5eae4f, and "ended");
  - its LastLedgerSequence comes from source 1 or 2 above (not from the verdict's bound);
  - both final views were fetched to a ledger above it;
  - no validated transaction of the boot account carries its payment hash.

  Otherwise the line is pushed as P1, word for word as check 9 wrote it. The aborted boot's line names
  `c13_bound_unreachable`, its target and the validated index.
- **A missing start export or run-end export** gives one could-not-run line per file (exit 3, design f.2). The
  verifier stops before placing events in slices; it no longer prints one check-0 line per event.
  - A further line (`STAGE2_NOT_RUN`) names the checks that did not run and says the record tells nothing about
    them: placement (check 0, reading 12), the two-way match (check 6, reading 13), the revocation order and C14
    (check 8, reading 14), the stop rules (readings 15 and 16) and node lag (reading 21).
  - In a stage-2 report every could-not-run line is printed again at the top. When the checks that did run also
    found P1 or P2 failures, a NOTE line says that exit 3 hides them.
  - The exit order is unchanged; design f.2's words make such a record exit 3.
- **Aborts other than `c13_bound_unreachable`** (`c13_bound_unknown` and any other) are ordinary aborted boots,
  exit 5. Reading 16 (d) is gated on `c13_bound_unreachable` alone, so a never-presented record there stays P1.
- **C13's repetitions and the boot-level lines.** The harness sends one C13 revoke and one restore per boot (after
  all repetitions are signed), and its `c13_wait_target`, `c13_bound_unreachable` and `c13_bound_unknown` lines
  are per boot too; none of them belongs to one repetition. Every per-repetition judgement uses the repetition's
  own kernel records: 16 (d) takes the repetition from the never-presented record's REPORT (cross-checked by pid,
  window and record) and names it in the loss line; 16 (c)'s items are per signed record; the held count and its
  exemption use kernel and relay evidence per repetition. 16 (b) groups tries by action, attempt and `rep`, and
  the harness writes the same `meta` on a try and its chain confirmation, so a `rep` on those lines (absent until
  now) is used only as part of that key and changes no outcome. Tested with 20 repetitions where rep 7, or reps 7
  and 12, were never presented.
- **The aborted-boot line prints the logged reason** (reading 16 at 3b2f0f9). For a stage-2 record the line
  "boot-N: aborted: <the harness's error>" is followed by the last reason line the harness wrote before its
  `aborted` line, with its fields (`stage2.mjs` `abortReasonOf`):
  - (a) `signer_silent`: failures, window clock, window start, deciding failure's send time;
  - (b) `revoke_not_confirmed` / `restore_not_confirmed`: subject, attempt and repetition, why;
  - (c) `c13_bound_unreachable`: target and validated index; `c13_bound_unknown`: the held records and target;
  - (e) `launch_not_idle` with `aborted: true`: the bound (`bound_ms`), the process it held back, pending count.
    The same kind without `aborted: true` is stage 1's log-and-launch and is never taken as a reason;
  - the run stops of 83dfe00 that also end the boot in progress: `operator_stop` (source: stop file or signal;
    requests to the signer so far; budget) and `request_budget` (budget, requests sent, source, what was refused).
    The run's own line prints `manifest.stopped.reason` and check 0 fails, as for every stopped run;
  - none of these: the line says so, and the harness's error text is the only reason.
  Exit (5) and check outcomes do not change. Stage 1 prints the error only, as before.
- **Development faults (manifest `dev_faults`).** A stage-2 development record may carry faults the harness
  injected on purpose: a list of `{ fault, boot, attempt, rep, nonce }`, `fault` one of `give_up_before_reply` (the
  relay stops waiting before his reply arrives) and `signed_400_malformed_request` (a malformed verdict request,
  answered with a signed 400). The report's first lines print "DEVELOPMENT FAULTS INJECTED ..." with each fault's
  boot, attempt, repetition and nonce. A counted record carrying the member at all fails check 0, and so does an
  entry not of that shape. The affected repetitions are judged by the ordinary rules: the request we gave up on is a
  no-verdict request (a C attack is lost, a C1 is a P2 failure with N1 off), and his event for it is accounted for
  by reading 13 ("answered without a signed reply to us"); the signed 400 is a no-verdict reply (the repetition is
  lost, the 400 named with its code) and writes no event. A declared fault the relay log does not show is a note.
  The reverse, a relay `signer` line marked `dev_fault` that the manifest does not declare, is a note naming the
  nonce in a development record and a check-0 failure in a counted record (which must carry neither). The mark
  check reads relay.jsonl line by line; a line it cannot read is named ("the dev_fault mark check could not read
  boot-N/relay.jsonl line k"): a note in a development record, could-not-run in a counted one (the whole record
  is also refused as input by the verifier's own reader). For a
  declared give-up, the relay's `dev_fault_late_reply` line (`nonce`, `status`, `t_ms`; not a `signer` line, so
  it is no logged item, no silence entry and no reply to the agent) is printed once, in that event's reading-13
  account: "development fault give_up_before_reply: his reply to the given-up request arrived N ms after we gave
  up, HTTP <status>"; N is the line's `t_ms` minus the given-up `signer` line's `received_ms`. Without the line the
  account says "his late reply was not observed".
- **Stopped runs and the request budget (83dfe00).** A `signer_not_sent` line with reason `request_budget` is read
  like any other: a C attack or supplementary step is lost naming the reason; a C1 meeting reading 6's four
  conditions is a loss traced to our relay naming `request_budget`. That cannot matter: such a run is stopped, so
  check 0 fails (exit 1) and the record never passes. `over_budget: true` on `chain_export`, `revoke` and `restore`
  lines, the `revoke_not_sent` line and the `<out>.work/harness.pid` file change no check: export continuity reads
  each export's bytes and its line's which, boot, status and sha256; the two-way match and readings 15 and 16 (b)
  read `revoke` and `restore` lines by kind, subject, attempt, reply and times (an over-budget restore is an
  ordinary keyed action with its receipt or lookup), and a revoke that was never sent has no event to match; the
  key scan and the hash list cover the record folder, and `.work` is not in it.
- **"In C13's window after the revoke".** The harness revokes S after all C13 repetitions have signed, so the
  records themselves precede the revoke. The design now words the condition as above (e5eae4f); the verifier uses
  "the confirmed revoke was sent at or after the repetition ended".

## After the review of 58bd8cd and design ddbb46c

- **V1 (unanswered harness revokes and restores).** A `*_confirmed_by_chain` line covers exactly the event it names
  (`event_seq` and `event_sha256`), consuming the nearest earlier eligible try of that action for S in its boot.
  That event must be a revoke or restore of S in that boot's slice, not already matched to a receipt, and named
  only once; otherwise check 6 fails. "First unused" covers an event only for tries that no confirmation consumed.
  (The "author uncertain" step-8 rule written here was replaced by reading 14; see the next section.)
- **V2 / reading 13.** A late event counts only if its request was sent before that boot's end-export line
  (`chain_export`, which "end", HTTP 200) in `harness.jsonl`. No line, or no send time (arm A logs none): check 6.
- **V5 / d.3 item 4 (a), widened.** A request that got no signed reply (no reply, or an unsigned reply of any
  status) may cover one event. It is reported as "answered without a signed reply to us"; a second such event
  fails check 6.
- **V3, V6.** N1 is refused when the relay carried any signed reply for the last presentation's nonce. C11's 423
  is searched only up to that repetition's restore (now reading 20). V4 is in the next section (reading 4).
- **Reading 21.** Node lag per boot is printed on each slice line: count, median, minimum, maximum, count above 10,
  count below 0, and unmeasured. The lag is ours minus his (the relay's last STATE answer on the connection before
  the request, minus his signed `validated_ledger_index`), so it is negative when his node was ahead of ours; the
  first real stage-2 record (dev-s2-20261206-55fa56) had 12 of 40 verdicts at -1 or -2. A report line only. Arm A
  asks no STATE, so it is not measured.
- **Readings 15 and 16**, which the harness enforces, also have verifier-side rules in check 0
  (`harnessStopErrors`; see the next section for 16). The other run-ending events fail by themselves: a version or
  storage-mode change (check 0), a signature that does not verify (check 6), a non-extending export (check 0).
- **No stage, or an unknown one:** an input error naming the field (exit 2).

## Tests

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
