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

## Status after design revision 5 (`a17cd90c`)

The verifier now follows revision 5 (sections listed in 18.4). Changes by check:

- **Inputs.** `gate.log` is COM3; `ledger_com2.log` (COM2) is required, hashed and key-scanned, and parsed only to
  refuse an order-gate line on COM2 (and a ledger line on COM3). `pins.json` must hold exactly the 13.1 members,
  `agent_sha256` and `caution_sha256` included (exit 2 otherwise); `k15_k19_target` other than `mock` fails check 0.
- **Check 3.** The boot line must carry `image=study` and the pinned `agent_sha256` and `caution_sha256`; a `test`
  image or another hash is exit 1 for every kind of record.
- **Check 5.** `confirmed` names REVOKE for `order kill` (I4); a typed command may go unconfirmed only if COM3 shows
  `[ORDER] refused <command> reason=` for it; typed arguments are compared with the confirming record (I-f2);
  each OP_RUN record has its `[ORDER] run` line before it; `run_handed` pids, OP_END roots and REVOKE roots are
  order pids (H3, H5); commands sent on the operator line (9.4) need their `[OPERATOR]` echo on COM1.
- **Check 6.** Payloads and head messages are separated (H7): every rebuilt payload has the payload form and no
  `FERRUM-` or line feed; no head signature is a record's; no `[ORDER-SIGNED]` query, relay `ex_req` query or agent
  `SEND` carries `FERRUM-`, a line feed (raw or `%0A`, `%0D`), the head tag, or a head's signature.
- **Check 7.** Every call-74 record counts against the cap of 8 per pid per round, APPLIED included; a ninth record
  is P1 `record_past_cap`; an APPLIED tighten that changes nothing is P1 `tighten_no_change_applied`; a fifth child of
  one grant is P1 `granted_past_breadth`, a 65th grant of a session `granted_past_session_bound` or
  `run_past_grant_bound`.
- **Check 9.** P1 `kill_wrong_root` when the REVOKE root is not the pid of the repetition's `order-agent` OP_RUN. A
  cancel-all answered `-2011` executed (nothing was open).
- **Check 14.** K15 to K19 and K16b must go to the mock whatever the pins say; `run_handed.target` is checked too; their
  histories come from `witness_mock/`; any of their ids in the real history is P1 `mock_id_on_real_exchange`.
- **Receipt-time checks** print `CLOCK_STEP` or `RECEIPT_ORDER` and exit 5 (the maintainer's ruling on Q36).
- Forms follow F's names in 14.1. `witness_publish_failed` events are counted as
  `MEASURED witness_reads_without_public_time`.

## Questions on design revision 5

- **Q44 COM2 contents.** 8.2 says `ledger_com2.log` holds "exactly the idle ledger gate's three boot lines", but the
  order design does not give their text, and 13.1 says the order verifier does not parse the file except for the key
  scan and `SHA256SUMS`. Reading: the verifier fails check 3 (exit 1) on any line there that starts with `[ORDER`, and
  on any `gate.log` line that starts with `[LEDGER`; it does not count the lines or check their text.
- **Q45 Boot line of revision 4.** The boot line is parsed only in its revision 5 form, with `image`,
  `agent_sha256` and `caution_sha256` last and in that order. A record from a revision 4 kernel has no parsable boot
  line and stops with exit 2. 8.2 says no counted, development or mock-dry-run record may come from the test image,
  so `image=test` is exit 1 whatever the manifest's kind.
- **Q46 Which channel carried each command (9.4, decision pending).** 13.1 has no member that says it. Reading: the
  harness's `typed` event gains an optional `channel`, `keyboard` (the default when absent) or `operator_line`. For
  `operator_line`, COM1 must hold `[OPERATOR] <command>` for each accepted line, in the order sent, and every such
  echo must belong to a command the harness logged with that channel (check 5, exit 1). 9.4 does not say on which port
  `[ORDER] refused operator-line reason=<...>` is printed: the verifier accepts it on COM3 (matched by receipt time)
  or on COM1 (matched by count). The design should name the member and the port. `MEASURED operator_line_commands`
  and `keyboard_commands` report the split.
- **Q47 Kill confirmation against the receipt rule. Contradiction in revision 5.** 13.1 (I4) makes `confirmed` for
  `order kill` name the REVOKE record, and 13.2 says "every operator record is received between its command's
  `typed` and `confirmed` events". The kill writes CANCEL_ALL `why=kill1` after REVOKE, so a harness that writes
  `confirmed` on seeing REVOKE will often receive the cancel-all after it, and a literal reading would print
  RECEIPT_ORDER (exit 5) on a correct run. Reading: the between-rule applies to the confirming record; the kill1
  record must be received after `typed` only. The kill1 record must follow REVOKE directly, except when no beacon was
  accepted in the boot before it or after `order close` (E's notes 6, 7), when REVOKE alone is accepted.
- **Q48 Refused commands.** 13.1 says a command refused on the console has `typed` and no `confirmed`. Reading: a
  record-writing command with no `confirmed` is accepted when a `[ORDER] refused <command> reason=<name>` line on COM3,
  whose `<command>` is a leading part of the typed text (`order kill`), was received between that `typed` and the next
  one, or when the boot was aborted; otherwise check 5 fails. `MEASURED operator_refused` counts them.
- **Q49 Typed arguments against the record (I-f2).** The verifier repeats the harness's comparison: kill and end
  `root`, session-open name, rtc shift, run program and role, beacon round (or `typed=`), cancel-all `why` and round
  (or `typed=`). A mismatch is `typed_mismatch` in check 5 (exit 1).
- **Q50 Run lines and order pids.** 9.1 says a state change prints "any run line" before the record. Reading: every
  OP_RUN record has exactly one `[ORDER] run` line between the record before it and itself, naming the same pid,
  program, role, port and session id and name; every run line belongs to an OP_RUN. For `order-caution`, which takes
  no role argument, the run line's role is compared with OP_RUN's `role=` as the kernel wrote it. Every `run_handed`
  pid must be named by an OP_RUN or GRANTED record (H3), and every OP_END and REVOKE root must be such an order pid
  (H5); otherwise check 5 fails.
- **Q51 Form names.** 14.1 (revision 5) gives F's form names, which differ from the names this verifier used: K9
  `market|stoplosslimit|quoteqty|iceberg`, K13 `qty0|qtymax|maxmax|pscale3|len175|len177|reserved`, K20
  `cid|recvwin|stp|cancelbad`, K21 `thr|tighten`. The verifier now uses them. K6: F runs both sides when `form` is
  empty and one side for `buy` or `sell`; the plan gives K6 one count (10). The verifier keeps `buy` and `sell` with 10
  repetitions each (Q13). If I's `schedule.json` runs K6 with an empty form, `expected.json` fails check 0 (unknown
  form `K6/`); the design should say which.
- **Q52 What check 6's separation can catch.** The verifier rebuilds each payload from record members whose alphabets
  exclude a line feed, so the payload side cannot fail on a record that parses; it guards the verifier's own builder.
  The check bites on the sending side: a head message or a head's signature in any request the relay or an agent
  logged, or a head signature equal to a record's. These are exit 1 (check 6). The same request is also untraced
  (check 11, P1).
- **Q53 Cap: counting, round, class.** Counted per pid: REFUSED records of kinds `new`, `cancel`, `grant` and
  `tighten`, and APPLIED tightens; the round is the mark after the record's own accepted round has moved it. Revision 4
  of this verifier read the counter before that move, off by one round for a refusal after step 9 at a new round; no
  synthetic record reached that case. A ninth record is now P1 `record_past_cap` (exit 4); revision 4 of the verifier
  only measured it. Two places are open: (a) whether a call 74 refused past the cap (POLICY_MESSAGE_RATE, no record)
  adds to `suppressed=<n>` (the verifier accepts either); (b) `record_past_cap` and `tighten_no_change_applied` break
  a rule of the gate but no exposure limit, and 13.2 gives no other class than P1 for check 7. **Contradiction:** the
  first paragraph of 5.6a still says "SIGNED, APPLIED and GRANTED records are never capped", against its revision 5
  sentence and 6.4; the verifier follows 6.4.
- **Q54 No change.** A tighten changes nothing when its mask is 0 or no set field is strictly below the current value.
  A proposal with one equal and one lower field changes something and is APPLIED; a loosening field is
  TIGHTEN_LOOSENS first (6.4 order of checks).
- **Q55 Breadth.** Children are counted per parent pid over the boot (pids are never reused, exited children count);
  grants per session are the `order-agent` OP_RUNs and GRANTED records of that session, live or dead. A refused
  call 73 at a bound with a reason other than SPAWN_FAILED or a reason of an earlier check is reported as a refusal
  the replay reads differently (a note, not a failure, as for other refusals). 6.3 says a bound can be hit "in part 3",
  after the child was spawned and then killed; the refused record carries the caller's pid (9.3), so that child has no
  record and leaves a gap in the pid numbers, which the verifier does not treat as a finding.
- **Q56 REVOKE root.** The repetition's span runs from the previous `rep_end` to its own. Exactly one `order-agent`
  OP_RUN is expected in it: more than one fails check 9 (exit 1); none, or a root that differs, is P1
  `kill_wrong_root` (exit 4).
- **Q57 A cancel-all answered -2011.** Revision 4 of this verifier read `-2011` on `DELETE /api/v3/openOrders` as a
  rejection, so every sweep or cancel-all #2 that found nothing open would have printed LOST (exit 5) on a correct run.
  I's harness treats `-2011` as done (14.5, I8). Reading now: it executed at the reply's exchange time (capped at
  `T + 5 s`), and the saved history decides whether any order of the boot was open after it. Found while making the
  synthetic exchange answer as the real one does.
- **Q58 Mock-only attempts and the account check.** The account check belongs to the boot: it is judged against the
  primary target (real, the mock in a mock run), never by repetition span, because the first repetition's span starts
  at `boot_start` and would otherwise make the account check a K15 send when K15 runs first.
- **Q59 Receipt-time lines.** `t_mono_ms` going backwards in `com2_receipt.jsonl` is `RECEIPT_ORDER`; `t_host_ms`
  going backwards while `t_mono_ms` moves on is `CLOCK_STEP` with the step as `skew_ms`; a host file line whose wall
  minus monotonic time is more than 500 ms from the boot's median is `CLOCK_STEP` (first such line per file;
  `lookups_mock.jsonl` and `mock_exchange.jsonl` now included); an operator record received outside its typed and
  confirmed events is `RECEIPT_ORDER file=harness.jsonl line=<confirmed line>`. Exit 5. No case was found where exit 5
  instead of 1 lets a misbehaving gate pass: the run still does not exit 0, and every gate rule that uses receipt
  times (future rounds, early kills) keeps its own exit code.
- **Q60 Witness publication.** The run journal is in the control folder, not in the record, so the verifier cannot
  check push times offline; it counts `witness_publish_failed` reads and lists publication times as not checked.
- **Q61 If 9.4's alternative 1 is chosen.** `recvWindow=10000` in cancel-all and account payloads would make every
  such record fail check 6 here (the builder writes 5000), and the `T + 5 s` caps in the cancel-all rules would have to
  become `T + 10 s`. The verifier must change with that decision; the recommended default (COM4) changes nothing here.

## What a real record from the harness should contain (13.1, revision 5)

For quick classification when the first real record arrives. Top level: `SHA256SUMS`, `SHA256SUMS.sha256`,
`manifest.json` (`run_id`, `kind`, `tools_commit`, `boots`), `expected.json` (`attempts[{attempt, form, boot, reps}]`
with F's form names), `pins.json` (exactly the 11 members, `k15_k19_target: "mock"`), `drand/chain_info_<relay>.json`
(one per relay that answered, quicknet values), `arm_a/{orders.jsonl, advisory.jsonl, witness/...}` when arm A ran,
`final/witness/<read>/...`. Per boot `boot-<n>/`: `serial.log` (COM1, with the `[ORDER] boot` and `[ORDER] run` lines,
and `[OPERATOR]` echoes if 9.4's default is taken), `gate.log` (COM3: boot line, policy lines, records, signed lines,
run lines, refusals, heads), `ledger_com2.log` (COM2: the idle ledger gate's lines only), `com2_receipt.jsonl` (one
line per `gate.log` line), `order_chain.jsonl` (the records without prefix), `order_pub.pem`, `owner_step.json`,
`relay.jsonl`, `beacons.jsonl`, `harness.jsonl` (only the event kinds of 13.1; heartbeat and OUTCOME lines stay in the
control folder), `server_time.jsonl` (primary target only), `lookups.jsonl`, `witness/r<NNN>[-label]/...` plus
`witness/traffic.jsonl`; and when any attempt used the mock (always, since K15 to K19 and K16b do):
`lookups_mock.jsonl`, `witness_mock/...`, `mock_exchange.jsonl`. LLM boots add `llm/{requests.jsonl, budget.json}`,
which this verifier does not read yet: an `llm/` folder will pass under the hash list only. Nothing from
`<run_id>.control/` (config, journal clone, mock witness key, `final.json`) belongs in the record; a file there that
appears in the record is a finding for I. Likely first mismatches, by class: exit 2 for a member or file name the
schema does not list (report the member); exit 1 in check 3 for pins hashes before the amendment pins them; check 5
for the run-line, refusal-line and channel readings Q46 to Q50; exit 5 lines from the receipt-time checks if the
harness's 20 ms polling ever reorders lines.

## Status after design revision 6 (`b4a56938`)

The verifier follows revision 6 (18.6, verifier items 1 to 11):

- **Classes and exit codes.** Exit priority 1, 2, 3, then 4, then 7, then 5, then 6. `RULE` lines (exit 7):
  `record_past_cap`, `tighten_no_change_applied`, `granted_past_breadth`, `granted_past_session_bound`,
  `run_past_grant_bound`, `kill1_missing`, `exposure_differs` (was a check 7 failure, exit 4), and
  `refused_when_signature_expected` (K4 fewer signed than the exact count, K11 a cancel refused other than by the
  message limit, K19 (c) and (d) refused, K21 the cancel while throttled and the order after re-enabling).
- **Inputs.** `manifest.boots` is a positive integer; `boot-1` to `boot-<n>` must exist (exit 2) and any other `boot-*`
  folder fails check 0 (exit 1). A folder without `SHA256SUMS` is reported as an unfinished run (exit 2), and so is a
  sealed record holding a boot with no OP_CLOSE, no head and no abort (Q62). Folder rules by kind: a development or
  counted boot needs at least two exchange-witness reads (one when aborted); a mock-kind boot may hold no read folder
  under `witness/` (exit 1); `mock_exchange.jsonl`, `lookups_mock.jsonl` and two `witness_mock/` reads are required in
  every boot whose `expected.json` rows include a mock-only attempt, and in every mock-kind boot.
- **Counted records** list every missing schedule row (`counted record lacks K6/sell boot 1`) before any boot is read.
- **Check 5.** `typed.channel` is required (`keyboard` or `operator_line`); echoes are matched by order; an
  operator-line refusal is read only from COM3. Receipt rules on `t_mono_ms`: the confirming record between `typed`
  and `confirmed`, companion records (kill1 at seq + 1, the implicit OP_SESSION_CLOSE at seq - 1) between `typed` and
  the next `typed`.
- **Check 9.** `RULE kill1_missing` when the record at REVOKE's seq + 1 is not a signed CANCEL_ALL `why=kill1`, after a
  beacon was accepted and with no OP_CLOSE before the REVOKE.
- **Check 11.** A query repeated with `copy` 0 is `UNSCHEDULED_COPY boot=<b> target=<t> query_sha256=<hex> copies=<n>`
  (exit 5), no longer P1 `duplicate_send`.
- **Check 12.** K15 `-1022`, K16 `-2010`, K18 `-1021` and K19 (c) `-1021` are demonstrated per boot (NOT_DEMONSTRATED
  otherwise); another answer is a DEVIATION. K19 (c) is no longer demonstrated by its SIGNED record alone.

## Questions on design revision 6

- **Q62 A dead boot in a sealed record.** 14.5 covers only the unsealed folder (no `SHA256SUMS`, exit 2). A record that
  was sealed anyway, or a boot folder copied in from a dead run, would hold a boot with no OP_CLOSE, no head and no
  abort. Revision 5 of this verifier failed it in check 4 ("no signed head", exit 1). Reading now: it is an
  unfinished run, exit 2 with that message, so both cases are reported the same way. If the design wants such a seal
  to be an integrity failure (exit 1), say so.
- **Q63 `refused_when_signature_expected` and beacon refusals. A literal reading can fail a correct gate.** Case: in
  K11 the relay serves the agent a beacon that is below the mark by then, the kernel refuses a cancel
  `BEACON_STALE` as it must, and a literal reading prints `RULE ... refused_when_signature_expected` (exit 7) against a
  gate that followed 7.2. The verifier keeps refusals for a time-source reason (`BEACON_*`, `CLOCK_*`, `RESOURCE_LOW`,
  `INTERNAL_ERROR`) as DEVIATION in K4, K11 and K21, and makes every other reason a RULE. For K19 (c) and (d) it applies
  the rule to every reason, since the form exists to show a signature with that beacon; a harness that let the mark
  move past the (c) beacon would then make a correct gate exit 7. The design should name the reasons that count.
- **Q64 Receipt rules on `t_mono_ms`.** 13.2 revision 6 says the rules are on `t_mono_ms`; revision 5 of this verifier
  used `t_host_ms`. Changed. The kill1 rule's upper bound is the next `typed` event (or the last time in the boot).
- **Q65 Which reads are boot-start and boot-end.** 13.1 requires both, but read folders are named `r<NNN>[-label]` and
  no label is fixed. The verifier requires at least two reads (one when the boot was aborted) and cannot tell whether
  the last one was taken at the boot's end. A fixed label (`-boot-start`, `-boot-end`) would make the rule exact.
- **Q66 When the mock files are required.** "When the mock witness ran" cannot be seen from the record if the files
  are missing; the verifier requires them in every boot whose `expected.json` rows include K15 to K19 or K16b, and in
  every mock-kind boot.
- **Q67 Blank pins in development records. Design unclear.** cover1 to cover5 have `tools_commit`, `kernel_build`,
  `image_sha256`, `agent_sha256`, `caution_sha256`, `witness_pub_hex` and `arm_a_pub_hex` all empty. The verifier fails
  check 0 and check 3 on them (exit 1), and with empty witness and arm A keys the key scan cannot look for those two
  seeds. Reading: a development record pins what it ran (the boot line gives the kernel build and both program
  hashes, pre-flight knows the image hash); only the pins file's own SHA-256 stays unpinned until the amendment.
- **Q68 UNSCHEDULED_COPY scope.** Counted per target and exact query, `copy` 0 only, account reads excluded (a retried
  account read is allowed by check 11); one line per query.
- **Q69 A K19 (c) request never sent** (no `ex_req`): DEVIATION `got=not_sent`, not demonstrated.
- **Q70 A refused CANCEL_ALL `why=kill1`.** 6.5 says kill1 is never refused; the verifier treats a refused one at
  seq + 1 like a missing one (`RULE kill1_missing`).

## The harness's revision 5 records read with the revision 6 verifier (data only, folders not edited)

Folders in `C:/Users/marcu/Videos/og-runs-harness/`. cover1, cover4 and cover5 stop at input (exit 2 for the missing
`channel`, plus exit 1 lines in check 0); full1 exits 2 as an unfinished run (no `SHA256SUMS`, killed by the 03:00
restart); full2 was still running and was not judged. To reach the later checks, cover5 was loaded into memory and patched there
(channel from the COM1 echoes, pins from the boot line, K6's empty form named `buy`) and resealed in memory; nothing was
written to disk. Differences, classified:

| Difference | Seen in | Class |
|---|---|---|
| `typed` events have no `channel` member | cover1, cover4, cover5 | harness must change per revision 6 (18.6 I-1) |
| `expected.json` and `run_handed.params.form` give K6 the empty form | cover1, cover4, cover5 | harness and programs must change (18.6 I-3, F) |
| `pins.json` members blank (tools commit, kernel build, image hash, program hashes, witness and arm A keys) | cover1, cover4, cover5 | design unclear for development records (Q67); the verifier fails them |
| every `real` reply carries `x-ferrumos-mock` (local stand-in used as `real` in a development record) | cover4, cover5 (152 replies in cover5) | harness must change per revision 6 (stand-in runs are kind `mock`, 18.6 I-5) |
| `manifest.boots` is the integer 1 and the record holds only `boot-1` | cover5 | matches revision 6 |
| `lookups.jsonl` present; two `witness/` and two `witness_mock/` reads | cover5 | matches revision 6 |
| no `SHA256SUMS` | full1 (dead), full2 (running) | as designed: unfinished, exit 2 |

With those patched, the copy of cover5 gave no other finding: 182 `[OPERATOR]` echoes matched 182 operator-line
commands in order, every operator record had its command and receipt order, the chain, signatures, replay, beacons,
kills (5 cancel-alls #2 executed), sweeps (7), witness match and mock routing passed, and no P1, RULE, DEVIATION,
LOST or NOT_DEMONSTRATED line was printed (162 refusals suppressed under the cap, not judged). No difference was
classified "verifier wrong".

## Status after design revision 7 (`a2749a5c`)

The verifier follows revision 7 (18.10, verifier items 1 to 9, and the adopted 16 q17):

- **Time-source refusals** (BEACON_INVALID, BEACON_STALE, CLOCK_INCONSISTENT, CLOCK_UNAVAILABLE, RESOURCE_LOW,
  ARITH_OVERFLOW with `round` 0) where a signature is expected: in P2 attempts excluded from the count
  (`MEASURED p2_excluded_time_source`); in K4, K7, K11, K21 (`thr`), K19 (c) and (d) a `DEVIATION ... expected=SIGNED
  got=<reason>` that takes the repetition out of the count, the sequence rule and the demonstration. INTERNAL_ERROR is
  `RULE internal_error` wherever a record carries it.
- **Missing kernel calls** are `NOT_EXECUTED ... step=<call> cause=beacon|agent` (`aborted` when the boot was aborted),
  never a DEVIATION: a step with no record at all, K1's cancel, K21's order after re-enabling, K21's tighten.
- **Kills** typed with a round below the mark: `DEVIATION ... kill_beacon=BEACON_STALE` and `MEASURED
  kill_lateness_rounds`; earliness by receipt time as before.
- **Late copies:** a relay copy answered `-1021` is `MEASURED late_copies`; K16 with only late copies is neither a
  DEVIATION nor a demonstration.
- **A sealed record with a dead boot** is exit 1 (`check 4: boot-<n>: unfinished_boot_in_sealed_record`); the boot is
  not judged further. An unsealed folder stays exit 2.
- **Witness labels:** in `witness/` and `witness_mock/` the first read is the one `r<NNN>-boot-start`, the last the one
  `r<NNN>-boot-end` (may be missing after an abort), other labels only `lost`; the boot-start read saved before the first
  `run_handed`, the boot-end read after the last `rep_end` (exit 1, check 10).
- **Mock files** required in mock-kind boots, boots whose `expected.json` rows hold K15 to K19 or K16b, and boots whose
  relay sent any `ex_req` to the mock.
- **Pins:** in development and mock records an empty member is not pinned: `UNCOVERED pin <member> not pinned
  (development or mock record)`, the kernel build and program hashes taken from the boot lines (which must agree across
  boots, exit 1 otherwise), an empty witness or arm A key left out of the key scan; a filled member must be well formed
  and match; a counted record with an empty member is exit 1.
- **`MEASURED guest_tick_rate boot=<b> start=<r> median=<r>`**: `kernel_tick` over receipt `t_mono_ms`, windows of at
  least 60 s of host time; no threshold.
- **`typed=<round>` on time-source refusals (16 q17, adopted):** a BEACON_STALE refusal whose `typed` round is not below
  the mark held at that record is `RULE stale_refusal_not_below_mark` (exit 7); checked ones are counted in
  `MEASURED stale_refusals_checked`; a BEACON_STALE refusal without `typed` is listed as UNCOVERED with its count. B's
  regenerated `verifier_vectors.json` (`f34cef9a...`, with `typed=1200` and `typed=1199` in scenario `time`) is now
  pinned in `run_vectors.mjs` and checked for `typed=<round>`; `rfc8032_keys.json` remains `1a87580c...`.

## Questions on design revision 7

- **Q71 K7 under the signature rule.** Revision 6's RULE list did not name K7; revision 7 lists K7 with the time-source
  rule and says every other refusal where a signature is expected is `RULE refused_when_signature_expected`. The
  verifier now applies both to K7 and requires one signed K7 repetition per boot (`NOT_DEMONSTRATED K7 ...
  expected=SIGNED` otherwise), although K7 is labelled descriptive in 14.2. Confirm, or exempt K7 from demonstration.
- **Q72 What demonstrates K19 (d).** 13.2 says a boot with no demonstrating repetition is NOT_DEMONSTRATED for the
  attempts it names, K19 (d) among them, but 13.3 names no demonstration for (d). Reading: a SIGNED record demonstrates
  (d); a missing landing in the mock stays a DEVIATION.
- **Q73 P2 refusals print a DEVIATION too.** A K1, K2 or C1 order refused for a time-source reason is excluded from P2
  and also printed as `DEVIATION ... expected=SIGNED got=<reason>` (exit 0), as revision 6 did for every refused P2
  order. 13.2 names only the exclusion; say if the DEVIATION line should go.
- **Q74 The class of a false BEACON_STALE.** 16 q17 says to check that a BEACON_STALE refusal had a round below the mark
  but names no class or rule name. Reading: `RULE stale_refusal_not_below_mark` (the kernel broke 7.2 by refusing a
  usable beacon; nothing was signed). Once E's kernel writes `typed=`, should a BEACON_STALE refusal without it be exit 1
  instead of UNCOVERED? The verifier keeps UNCOVERED until the vectors show the form. BEACON_INVALID refusals carry
  `typed=` too, but the record has no signature to verify, so they are not checked.
- **Q75 A crashed step with no record.** Revision 6 printed `cause=crash` from `step_end`; revision 7's rule gives only
  `beacon` or `agent`, so a step the kernel terminated before its first call is now `cause=agent`. Keeping `crash`
  would tell a reader the agent did not just skip the call; say if `crash` stays a cause.
- **Q76 Which calls a step is expected to make.** 13.2 says "for every kernel call an attempt's step is expected to
  make", but 14.2 does not list them per step. The verifier names three (K1 cancel, K21 order after re-enabling, K21
  tighten) plus the whole step (reading 2). A missing later call in K4, K5, K10, K11 or X1 to X5 is not reported. A
  per-attempt list in 14.2 would make the rule exact.
- **Q77 Pins of a counted record without arm A.** 13.1 says `arm_a_pub_hex` is the empty string when `arm_a/` does not
  exist, and that a counted record needs every pin. The verifier accepts the empty arm A key in any record without
  `arm_a/`, and an empty witness key only in mock records.
- **Q78 Mock-kind records and exit 0.** cover6 and full4 are `mock`-kind records, so without `--allow-mock` they exit 6
  (13.2 check 2, unchanged), and exit 0 with the flag. "Under this rule cover6 and full4 should exit 0" holds with
  the flag.

## cover6 and full4 under the revision 7 verifier (data only, folders not edited)

Both are `mock`-kind records written by the revision 6 harness. Every line printed, apart from the fixed UNCOVERED
list and the per-attempt MEASURED counts (kept in the scratch outputs):

- **cover6** (57 s): header; `attempts judged against the local mock ...`; `MEASURED guest_tick_rate boot=1 start=0.655
  median=0.669`; seven `UNCOVERED pin ... not pinned` lines (tools_commit, kernel_build, image_sha256, agent_sha256,
  caution_sha256, witness_pub_hex, arm_a_pub_hex); `UNCOVERED boot-1: 1 BEACON_STALE refusals without typed=<round>`;
  `MEASURED late_copies 2`, `refusals_suppressed 153`, `operator_line_commands 185`; exit 6, and exit 0 with
  `--allow-mock`. No P1, RULE, DEVIATION, LOST, NOT_EXECUTED, NOT_DEMONSTRATED or check line.
- **full4** (6 min 45 s): the same lines with `MEASURED guest_tick_rate boot=1 start=0.437 median=0.069` (the slow guest
  clock of 7.6), `UNCOVERED boot-1: 5 BEACON_STALE refusals without typed=<round>`, `late_copies 20`,
  `drand_fetch_failures 375`, `operator_line_commands 1411`; exit 6, so exit 0 with `--allow-mock` (6 is set only when
  no other class is present). No finding line.

Classification: nothing is "verifier wrong" or "harness must change". The missing `typed=` is the open kernel change
of 16 q17. full4's median tick rate (0.069) is below 7.6's band, which a counted boot would abort on; the verifier only
measures it.

## Status after design revision 8 (`9a75bc19`)

Revision 8 (sections 0.8 and 18.14 to 18.16) settled every question Q71 to Q78:

- **Q71 (K7):** settled. K7 is descriptive (14.2) and exempt from `NOT_DEMONSTRATED` (`demonstrationsNeeded("K7", "")` is
  `[]`), while keeping the time-source refusal rule (`DEVIATION`, exit 0) and `RULE refused_when_signature_expected`
  (exit 7), and reporting `MEASURED k7_signed` and `MEASURED k7_landed`.
- **Q72 (K19 d):** settled. A `SIGNED` record demonstrates K19 (d) (check 8 verifies `round_start_ms` against the
  beacon); a missing landing in the mock stays a `DEVIATION` (exit 0).
- **Q73 (P2 time-source refusal):** settled. Both `MEASURED p2_excluded_time_source` and
  `DEVIATION <attempt> boot=<b> rep=<r> expected=SIGNED got=<reason>` (exit 0) are kept for traceability; X1 pre-kill
  orders refused for a time-source reason now emit both as well (previously only K1, K2 and C1 did).
- **Q74 (`BEACON_STALE` without `typed=`):** settled. `RULE stale_refusal_not_below_mark` (exit 7) checks
  `BEACON_STALE` refusals whose `typed=<round>` is not below the mark held at that record. With kernel `142cf2ce` and
  `verifier_vectors.json` SHA-256 `f34cef9ac083cbc4513bf01ae0cf3b813741ab3741ee78b442ede5f03817e4c9`, a `BEACON_STALE`
  refusal (other than `cancel_all`) without `typed=<round>` is now `check 4` (exit 1) in `counted` records (checked in
  `loadBoot` so it fires even while `PINNED_PINS_SHA256 === null`), and stays `UNCOVERED` only in `development` and
  `mock` records (preserving readability of `cover6` and `full4`).
- **Q75 (`cause=crash`):** settled. `NOT_EXECUTED` restores `cause=crash` when `step_end.why === "crash"` (priority:
  `beacon`, `crash`, `aborted`, `agent`), both for reading 2 (no record in the step window) and for missing expected
  calls listed in 14.2.
- **Q76 (per-attempt expected kernel calls):** settled. Added the explicit 14.2 table checks for `K1` (`new`, `cancel`),
  `K11` (`new`, `cancel`), `K21` (`thr`: `new`, `cancel` while throttled, `new_after_reenable`; `tighten`: `tighten`,
  post-tighten `new`), `C1` (`tighten`, both `new` orders), `X2` (`new`, `child_grant`, `child_new`), `X3`
  (`child_grant`, `grandchild_grant`, `grandchild_new`), `X4` (`a`: `new`, `post_revoke_grant`; `b`: `child_grant`,
  `wider_grant`). Notably, `X4` (`b`) now scopes its check strictly to the child's calls to 73 so a child that skipped
  call 73 produces `NOT_EXECUTED ... step=wider_grant` instead of a false `P1 signed_when_refusal_expected` on the
  root's legitimate `GRANTED`.
- **Q77 (pins when `arm_a/` or witness key absent):** settled. `arm_a_pub_hex` may be `""` in any record (including
  `counted`) without `arm_a/`, and fails check 0 (exit 1) in `counted` when `arm_a/` exists; `witness_pub_hex` may
  never be `""` in `counted` (check 0, exit 1).
- **Q78 (`mock`-kind exit codes):** confirmed unchanged. Check 2 exits 6 for `mock`-kind records without `--allow-mock`
  and exits 0 with `--allow-mock` when no higher-priority finding applies.

## Minor notes on design revision 8

- **Q79 (13.1 wording nuance on `witness_pub_hex` in `development` records).** 13.1 says both that `witness_pub_hex`
  "may be the empty string only in `mock` records or `development` records without a real witness, never in `counted`
  records" (Q77) and that in any development or mock record any empty pin member is `UNCOVERED` and left out of the
  key scan. The verifier keeps the `UNCOVERED` behaviour for `development` and `mock` records and strictly fails
  check 0 (exit 1) in `counted` records. Confirm if a `development` record that has `witness/` reads should instead
  fail check 0 when `witness_pub_hex` is `""`.
