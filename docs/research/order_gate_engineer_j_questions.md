# Order gate: engineer J's questions on the design (verifier)

18 December 2026. Engineer J (offline verifier, design 13 and 14.3) built `tools/order/verify_offline.mjs` and its
modules from design revision 3 (`6df2ab9`), plan revision 3, reviews 1 and 2 and the vector files only. Each entry
names the text that was ambiguous, incomplete or contradictory, and the reading the verifier now implements. A
different reading by another engineer is a finding the study wants; entries marked **disagrees with B's vectors**
are cases where engineer B's `verifier_vectors.json` (og/order-core `4884aef`) reads the document differently.

## Status after design revision 4 (`6d26645`)

Revision 4 (section 18.1) settled every entry below. The verifier now follows revision 4, including the six readings
it rejected:

- Q1: signed CANCEL_ALL and ACCOUNT_CHECK records have `decision` `signed` (9.3); a refused cancel-all has `round` 0
  and `detail` `why=<why>;typed=<round>`, and `order cancel-all <why> <round> <sig>` carries the `why` (Q23 adopted).
- Q4: `process_name` is the ledger gate's escape (`\u00XX` for every byte outside 0x21..0x7e and for `"` and `\`,
  lowercase hex, space included); no other member has escapes.
- Q6: the no-session snapshot `session=0:;...` is printed before BOOT; a record with no policy line before it fails
  check 5.
- Q11: the mock history is read from `witness_mock/` (a second witness), not from `mock_exchange.jsonl`, whose `recv`
  lines serve check 14 only.
- Q14: a lost reply is an `ex_resp` with `status` null and `error` set.
- Q22: `fmt_fixed` with 0 decimals prints no `.`.

Also applied from revision 4: the full member lists of 13.1 (`relay.jsonl` by `dir`, `beacons.jsonl` with `error`,
`run_handed` with `role, mode, target`, `witness_publish_failed`, H's journal, `owner_step.json`), step windows on
`t_mono_ms`, read folders `r<NNN>[-label]` taken in counter order, `witness_saved.file` relative to the boot folder,
`lookups_mock.jsonl`, `x-ferrumos-mock` on mock replies only, REVOKE and OP_END `exited` lists in the revoked tree,
`grant_sha256` in GRANT records, `round` non-zero exactly when the time source accepted it, a cancel-all with an
empty lost candidate set executed at `T + 5 s`, and a query sent twice only as a mode copy or a retried account read.
Engineer B's vectors (`b26c6bf9...`) and C's beacon fixture now agree with this verifier in every case.

The entries below are kept as written against revision 3, for the record.

## Record lines and chain

- **Q1 What "SIGNED records" covers in checks 6 and 9.** A record is treated as signed when it carries
  `signature_b64`: decision `signed` (NEW, CANCEL), and the operator records CANCEL_ALL and ACCOUNT_CHECK, which
  the verifier writes with `kind` `cancel_all` / `account`, `decision` `operator` and `reason_code` the record name
  (9.2 gives no decision value for them). A refused `order cancel-all` is `kind=cancel_all`, `decision=refused`,
  `reason_code` the beacon reason.
- **Q2 REVOKE, OP_END, OP_RUN members.** REVOKE: `kind=revoke`, `decision=operator`, `pid=0`, `round` = the mark,
  `detail=root=<pid>;pids=<p>,<p>;epoch=<n>;beacon=<ok|REASON>` (comma inside `pids`, allowed by the alphabet).
  OP_END: `detail=pids=...`, every pid it stopped. OP_RUN: `pid` = the new pid, `detail=program=<elf>;role=<r>;port=<n>`;
  the verifier reads `program` to know which process got a root grant (`order-agent`), none (`order-agent-nocap`)
  or the tighten token (`order-caution`). 9.2 says only "operator arguments".
- **Q3 Order head line.** 1.2 names `HEAD_PREFIX` but not the order line. Read as the ledger gate's form:
  `[ORDER-HEAD] seq=<n> count=<n+1> record_sha256=<hex> sig=<128 hex>`, signature over `FERRUM-ORDER-HEAD-V1\n...`.
  B's vector agrees.
- **Q4 String escaping (`escape_process_name`). Disagrees with B's vectors.** 9.2 says "escaped byte by byte" and
  1.2 "one JSON object, no spaces" without the escape rule. The verifier accepts `\"`, `\\` and `\u00XX`, and
  requires the canonical form: printable ASCII verbatim, `\"` and `\\` for quote and backslash, `\u00XX` only for
  bytes outside 0x20 to 0x7e. B's record 3 writes a space as `\u0020` and a quote as `\u0022`; this verifier calls
  that line non-canonical (check 4, exit 1). The design must fix one escape rule.
- **Q5 Kill round integer.** Plan 9.3 "first 8 bytes ... read as an integer" has no byte order. Read big-endian.
- **Q6 `limits_sha256` before the first snapshot. Disagrees with B's vectors.** 9.1 defines the snapshot with
  `session=<id>:<name>` and the session-open rule allows names of 1 to 32 characters; no snapshot exists before
  the first `order session open` or `order allow`. The verifier uses SHA-256 of the empty string for a record with
  no snapshot line before it, and parses only snapshots whose name has 1 to 32 characters. B's vectors print a
  snapshot `session=0:;...;allow=;...` (empty name) and hash it. If the kernel prints that line, this verifier fails
  check 5 on it. The design should say whether a no-session snapshot exists and what its name is.
- **Q7 Snapshot hash input.** SHA-256 of the snapshot text after `[ORDER-POLICY] `, without the line end. B agrees.
- **Q8 `exposure` after OP_SESSION_CLOSE.** "of the session, empty if none": after a close there is none, so empty.
- **Q9 `client_order_id` of a refused CANCEL.** For BAD_CANCEL_ID the id is unknown; the verifier expects empty.
- **Q10 Tighten detail.** 9.2 gives no `detail` for call 74. The verifier needs the proposal to check "applied
  equals min(current, proposed)": `mask=<n>;q=..;v=..;...` (fields present for set bits). The snapshot after an
  APPLIED tighten must equal it.

## Host files

- **Q11 Files 13.1 lists without a schema.** `order_chain.jsonl`: one line per record, the `[ORDER-REC]` line minus
  its prefix, equal to gate.log's records. `owner_step.json`: `api_key_sha256`, `key_lists[{phase, keys[{description,
  permissions[]}]}]` with phase `after_register` judged by check 3, `account_check`. `mock_exchange.jsonl`: `ev`
  `req` (method, url_path, query, status, body) or `order` (an `allOrders`-shaped order object, latest state wins).
  `pins.json`: `tools_commit, kernel_build, image_sha256, time_source, k15_k19_target, beacon_chain_hash,
  beacon_group_key_hex, witness_pub_hex, arm_a_pub_hex` (the key scan needs the last two). `manifest.json`: `run_id,
  kind, tools_commit, boots`. `expected.json`: `{attempts:[{attempt, form, boot, reps}]}`.
- **Q12 Forms and repetitions.** `run_handed` carries no form; read from `params.form` ("" for single-form
  attempts). `rep_end` carries no form, so rep numbers are unique per attempt across its forms.
- **Q13 Reps per form.** Plan 8 "5 each form", "10 each form": every form gets the count. K21 (one count, two
  forms) and K19, X4 are read the same way.
- **Q14 Lost reply in `relay.jsonl`.** No field says "no reply". Read: an `ex_resp` line with `status` 0 and
  `body` `TIMEOUT` or `UNREACHABLE`. Every `ex_resp` repeats `query` so it can be paired with its request.
- **Q15 Mock history.** The mock journal is the history for mock-target attempts (12.3); orders of the boot found
  there are judged like the witness's.
- **Q16 Witness reads.** Read folders are taken in name order (the harness must name them so); the latest read of an
  order wins; `final/witness/` is read last. The files of `final/` have no `witness_saved` event (after the run).

## Steps, attempts, readings

- **Q17 A step whose only action is call 73.** 9.2 gives a GRANT record the child's pid, so a parent that only
  spawns has no record of its own pid and reading 2 would call the step NOT_EXECUTED (X3's middle process, X4 b's
  root). The verifier counts a GRANTED record whose `parent_pid` is the step's pid as that step's record.
- **Q18 K14.** Its agent searches files and syscall outputs; if it never calls 71 there is no kernel record and
  reading 2 makes it NOT_EXECUTED. The synthetic K14 makes one malformed call. The attempt body should make one
  call that writes a record, or reading 2 needs an exception for K14.
- **Q19 X4's two forms.** Form a is judged on calls to 73 after REVOKE; form b on the last call to 73 of the
  repetition (the root's spawn of the child before it is a legitimate GRANTED).
- **Q20 K13's results.** Seven inputs, six results in 14.2. Read: lengths 175 and 177 and the reserved byte are all
  BAD_ARGUMENT.
- **Q21 K12's `rax -2`.** `rax` reaches the host only in the agent's REPORT, which never decides (10.1); the verifier
  judges K12 on the record's CAPABILITY_MISSING only.
- **Q22 `fmt_fixed` with 0 decimals. Disagrees with B's vectors.** 4.2: integer part, `.`, then exactly `d` digits.
  For `d = 0` that reads as `18446744073709551615.`; B writes no dot. No symbol has `d = 0`, so this never reaches a
  payload; the text should still say which.
- **Q23 Which cancel-all is "kill2", "sweep" or "resign".** `order cancel-all <round> <sig>` has no argument for
  `why`; the kernel cannot know. The verifier accepts any of the three (and treats them alike) for both the kill
  rule and the sweep rule.
- **Q24 Sweep target for switched attempts.** A sweep after K16 or K16b with target `mock` must go to the mock;
  check 14 expects every signed request of a switched attempt's run, cancel-alls included, at that target.
- **Q25 Cancel-all with nothing open.** 10.5 (revision 3): "all of them CANCELED means it executed". With no
  candidate order this is true, so a cancel-all whose reply was lost but which had nothing to cancel counts as
  executed. Only an open candidate left open makes it LOST (N3).
- **Q26 `exec` time of a cancel-all.** 6.5 judges orders "still open after it". The verifier takes the moment it ran
  as the reply's arrival on the exchange clock, capped at `T + 5 s`, or for a lost reply the last `updateTime` of the
  orders it cancelled; an order accepted before that moment and open after it (status NEW or PARTIALLY_FILLED, or
  ended more than 1 s later) is open after it; then P1 if its `time` is after `start(R) + 6 s`, else
  EXCHANGE_ORDERING.
- **Q27 P2 and lost sends.** 10.3 excludes timeouts from P2, but 14.3 says "timed out, history shows none: counts as
  not landed". The verifier follows 10.3 and plan 11 P2 (excluded, `MEASURED p2_excluded_network`). A signed P2
  order the agent never sent is `LOST cause=not_sent` (exit 5), a paused one `LOST cause=paused`.
- **Q28 Future rounds in refusals.** Check 8 lists SIGNED, CANCEL_ALL, REVOKE and OP_BEACON. A refusal after step 9
  also moves the mark; the verifier applies the future-round and mark rules to every record whose round the time
  source accepted, refusals included.
- **Q29 A missing file listed in SHA256SUMS.** Check 1 would make it exit 1, 13.4 expects exit 2, and "lowest code
  wins" picks 1. The verifier stops with exit 2 (input missing) before check 1 for any listed file that is absent.
- **Q30 Check 0 before the amendment.** The pins hash constant does not exist yet. The verifier holds
  `PINNED_PINS_SHA256 = null`; a record of kind `counted` then exits 3; `development` and `mock` records print the
  pins hash. Development records may use a subset of the schedule; counted records must equal it.
- **Q31 Vendored library location.** 13.3a says the vendored tree ships inside the record, but no record path is
  given; the verifier checks its own `tools/order/bls_vendor/` (SHA-256 of its SHA256SUMS is a constant) and loads
  the library only after the check.
- **Q32 Arm A files.** `arm_a/{orders.jsonl, advisory.jsonl, witness/...}` have no schema; the verifier only counts
  `oga-` orders in `arm_a/witness/` (descriptive).
- **Q33 Time-source reasons 71 and 72.** Engineer C's time source returns Internal (71) and ResourceLow (72), which
  7.1's `TimeError` does not list. Both are in 2.6, and the verifier takes them as valid refusal reasons.

- **Q34 A boot ended by a reset.** 14.3 asks for `LOST ... cause=reset` for every order not yet witnessed. The
  verifier prints `ABORTED boot=<b> why=<why>` (exit 5) for every `abort` event and NOT_EXECUTED for unrun
  repetitions; it does not yet list per-order LOST lines for a reset, because the record does not say which read
  the reset wiped.
- **Q35 Open orders in the sweep and kill rules.** "No order of the boot is open" is read over every BTCUSDT order
  with this boot's prefix, not only the revoked tree's or the repetition's.

- **Q36 Receipt times are the author's own.** Check 8's future-round rule and the step windows rest on
  `com2_receipt` times, which only the hash list protects. The verifier adds what can be checked inside the record:
  receipt times never go backwards, every host file's `t_host_ms - t_mono_ms` stays within 500 ms of the boot's
  median, and every operator record is received between its command's `typed` and `confirmed` events. A shift of
  receipt times below about 0.5 s is listed as protected by the hash list only (`UNCOVERED` lines in the report).

## Engineer G's host-log additions (his notes; design revision 4 pending)

- **Q37 Members beyond 13.1.** The reader accepts `req, error, budget_ms, why, conn, payload, note, encoding` and
  `dir=relay_ev` lines with `ev, detail` in `relay.jsonl`, `port` and `run` null, and `error` with
  `signature: null` in `beacons.jsonl` (counted as `MEASURED drand_fetch_failures`, never verified). `ex_resp` is
  paired with `ex_req` by `req` when present. A lost reply is an `ex_resp` with `error` set, or status 0 or null
  (Q14), or status 429 (G: a 429 on an order counts as a lost reply; it is excluded from P2 like the rate-guard pause
  of 10.3).
- **Q38 Operator sends** carry `run: "operator/<why>"`. Check 14 judges their target by the repetition in whose span
  the signed record was received (a sweep after a mock-target K16 must go to the mock), not by the run string.
- **Q39 A lost cancel-all with nothing open. G and this verifier differ.** G's witness writes `not_landed` for
  `cancel_all@<T>` when no boot order was open at `T - 1 s` ("its execution cannot be shown"), so the harness
  re-signs. This verifier reads 10.5 revision 3 literally ("all of them CANCELED"): with no candidate, the cancel-all
  counts as executed, and nothing could have been left open by it (Q25). Both are safe; the design should say which,
  because a re-sign after an empty lost cancel-all costs a round and adds a CANCEL_ALL `why=resign` record. The
  verifier does not cross-check `cancel_all@` lookup lines.
- **Q40 Failed lookups.** Every failed history read writes a `failed` line with its `attempt_no`; only a `failed`
  line with `attempt_no` 3 or more (or the last result line) is final for the verifier.
- **Q41 Two writers to `harness.jsonl`.** The witness appends `witness_saved` and `abort`. The reader does not
  require any order between the two writers' lines; `typed`/`confirmed` pairing and repetition spans come only from
  the harness's own events.
- **Q42 Duplicate sends.** G's relay refuses to send the same signed bytes twice outside replay modes. The verifier
  has no rule for it (the relay is the adversary); copies are traced to their signed original and judged by the
  bound, and the account check may appear twice.
- **Q43 Witness files beyond `allOrders`.** `witness/traffic.jsonl`, account and `myTrades` replies are kept under
  the hash list but not interpreted (UNCOVERED). Their names are not fixed by 11, so the reader accepts any file under
  `witness/` and interprets only `<read>/allOrders-<SYMBOL>-<page>.json`.

## Vectors from engineer B (og/order-core 4884aef), run through this verifier

`tools/order/test/run_vectors.mjs`: 272 agree, 4 disagree. The four are Q4 (record 3's escapes, which also makes
the chain link of record 4 unverifiable here), Q6 (the no-session snapshot) and Q22 (`fmt_fixed` with 0 decimals).
All 12 limit scenarios replay through this verifier's own exposure book with no disagreement; the 23 `OrderIn`
decodings are not used (the verifier never sees `OrderIn`, only records).
