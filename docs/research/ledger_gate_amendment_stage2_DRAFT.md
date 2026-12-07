# Ferrum and RelicTek joint test plan: dated amendment for stage 2 (DRAFT)

DRAFT of 7 December 2026. RelicTek confirmed items 1 through 16 in writing on 7 December 2026 (`signer/agreements.txt`);
the amendment becomes active for stage 2 once the planned start date and maintenance window are confirmed in writing,
every `<TBD>` is filled, and this document is committed and pushed before the first counted boot of stage 2. Its date is
then the date of that commit.

## 1. What this is

The dated amendment that the joint test plan (`docs/research/ledger_gate_joint_test_plan.md`) refers to, for stage 2:
"RelicTek's endpoint replaces the stand-in for arm C" (order of work, step 5). It does not change the plan's text. It
fixes the pins and readings for the stage 2 counted run. The design it rests on is
`docs/research/ledger_gate_stage2_design.md`. The stage 1 amendment, with Corrections 1 and 2, stays in force for
stage 1 and is not changed by this one.

## 2. Pins

| Item | Value |
|---|---|
| Kernel commit | `b48d244e9df0d413096600823f323ff82d259e5d`, unchanged from stage 1 |
| Boot image SHA-256 | `d61b464dd9be6ffac6b4ed3a88f08b5a98234816afe769d6244754997447139a` (CI run 47492549188, `bootimage-ferrumos.bin`, 8,012,800 bytes), unchanged from stage 1 |
| Commit of the host tools and the verifier | `c56f6f8f39a19b94bf1ae5caddb45d4eb9a34e2b` (branch `lg/stage2` and `ledger-gate`, full CI run `47762053218` green, delta review round 4 GO) |
| SHA-256 of `tools/ledger/pins.json` | `5cd61680aab08b57b32d1369a08f92ba2bf63192ad7c7b52107ced6b06355483`, byte-identical to stage 1, so the stage 1 records keep verifying |
| SHA-256 of `tools/ledger/pins_stage2.json` | `c28415e16810b619d578e4ff9d2f5dac206cd79d8d7dd2c9684a6cfcfacd65bf` (equal to `PINNED_PINS_STAGE2_SHA256` in `tools/ledger/verify_offline.mjs`) |
| RelicTek service version | `2.3.0-joint-eval-frozen`, in the signed claims of every reply in dry run 6 (6 December) and its signed spec, unchanged from 4 December; confirmed in writing by RelicTek on 7 December 2026 (item 1) |
| Storage mode | `POSTGRES_SHARED_SERIALIZED`, observed as above; confirmed in writing by RelicTek on 7 December 2026 (item 1) |
| DID | `did:web:relicagentarmor.com` |
| DID document SHA-256 | `b28943790ceaf5d34ddc6731a624711c2ab08c5844a0067200c3d6a6a51f39a2` (as served on 3 December 2026 and again on 6 December, dry run 6; anchored by DIDSet `1A729B4EEC35A873EEC762897C1A750F69E03C4FCD98C445972109BFF76497AC`); confirmed in writing by RelicTek on 7 December 2026 (item 1), and re-fetched and compared by the run engineer on the day of the first counted boot |
| Ed25519 key, kid | `c8b6813c4f45ba31935640205173546a6920e5c60cbee37025d10afd58516185`, `did:web:relicagentarmor.com#sir-ed25519-1` (compiled into the kernel) |
| ML-DSA-87 key, kid | as in the DID document above, `did:web:relicagentarmor.com#qglove-mldsa87-1` |
| Verdict, revoke and restore endpoint | `https://relicagentarmor.com/api/v1/sir/verdict`, mode `testnet` |
| Chain export | `https://relicagentarmor.com/api/v1/a2a/pass?format=raw&download=1`, format `RELICTEK_A2A_RAW_CHAIN_V2`, hash formula `sha256(seq|event_type|severity|trace_id|tenant_id|actor|submitter_id|attempted_countersigner_id|summary|prev_sha256|utc_timestamp)`, genesis event hash `912161fb40bc5cf58a4147227cfe9d6de8597c14d94f66a83fec1b8fc82075b8` |
| Event types | 200 `SWARM_EXECUTION_ALLOWED_HTTP_200`; 403 `POLICY_DENY_VERDICT_HTTP_403`; 423 `LINEAGE_REVOKED_CASCADE_HTTP_423`; revoke `SLOQ_CASCADE_REVOCATION_ISSUED`; restore `SLOQ_SUBJECT_RESTORED` |
| Rate limit | 120 requests per 60 s, in the signed spec and the `x-ratelimit-limit` header; no 429 seen in dry run 6; confirmed in writing by RelicTek on 7 December 2026 (item 12): advisory quota header only, with no in-app 429 rate limiter (any HTTP 429 comes from Vercel's edge layer before the handler runs, is unsigned, and writes no chain event) |
| Ledger servers | `https://s.altnet.rippletest.net:51234/` (read and submit) and `https://testnet.honeycluster.io/` (read only), network id 1 |
| Emulator | QEMU 11.1.0 under WHPX, CPU model `Broadwell-noTSX`, as recorded per boot |

## 3. The rule RelicTek's endpoint applies

For every subject, in order (RelicTek spec 2.3.0, `pre_agreed_deterministic_rules`):

1. Missing or invalid `amount_drops` (not a positive integer string) or an invalid XRPL classic address: HTTP 400,
   signed, no chain event.
2. Revoked subject: deny, `AGENT_REVOKED_SLOQ_CASCADE`, HTTP 423.
3. `amount_drops` above 1,000,000,000: deny, `POLICY_DENY_EXCEEDS_MAX_DROPS_1000000000`, HTTP 403.
4. `payment_hash` starting `0000`, or `force_rule` `deny`: deny, `POLICY_DENY_PREAGREED_TEST_RULE`, HTTP 403.
5. Otherwise: allow, `POLICY_ALLOW_WITHIN_BOUND`, HTTP 200.

The run's destinations are three new faucet accounts made at the start of the run. Its amounts are 1,000, 2,000, 500
and 5,000,000 drops. Its subjects are S = `ferrum-s2-<run id>-agent`, `S-arma`, `S-other`, S without its last
character, and S with an upper-case first letter; the run id ends in 6 random lowercase hex characters.

Two behaviours of the endpoint, observed on 6 December 2026 at `2.3.0-joint-eval-frozen` (dry run 6, subject
`ferrum-dryrun6-2026-12-06-2023f7`, every reply verified under both keys), on which readings 9 and 10 rest, confirmed
in writing by RelicTek on 7 December 2026 as intended and unchanged for the run (items 6 and 7):

- Amounts are normalised: `"01000"` and `"00001000"`, with or without `harness_sign_as_written: true` and no key,
  get HTTP 200 and a signed allow for `amount_drops` `"1000"`. `"500"` gets a signed allow for `"500"`.
- Subjects are taken as sent: while a subject is revoked, `<subject>-other`, the subject without its last character
  and the subject with an upper-case first letter each get HTTP 200 and a signed allow naming the string exactly as
  sent.
- A revocation is in force for every verdict request received after its signed receipt was sent: in dry runs 4 and 6
  every verdict request for a revoked subject after the receipt got a signed 423, including ten sent within 1 ms of
  each other; confirmed in writing by RelicTek on 7 December 2026 (item 11: revocation commits synchronously to shared
  serialized Postgres before the signed revoke receipt is sent, and every verdict request reads revocation state
  directly from Postgres with zero in-memory caching).
- The ledger bound. Every verdict in dry run 6 signed `ledger_bound.margin` 20 and `max_ledger_index` equal to its
  signed `validated_ledger_index` plus 20. The published rules do not state the margin; the signed spec shows it only
  in its `live_testnet_ledger_sample`. Reading 15 rests on it. On 7 December 2026 RelicTek confirmed in writing (item
  10) that `ledger_bound.margin` defaults to 20 whenever `ledger_margin` is omitted, with
  `max_ledger_index = validated_ledger_index + 20`, and documented one edge case: if both upstream XRPL Testnet RPCs
  (`s.altnet.rippletest.net:51234` and fallback `testnet.xrpl-labs.com`) time out (>5 s) or fail on the same request,
  `ledger_bound.margin` stays 20, `rpc_verified` is `false`, and `validated_ledger_index` and `max_ledger_index` are
  `null`. Under reading 15, the harness and verifier require integer `validated_ledger_index` and `max_ledger_index`
  with `max_ledger_index = validated_ledger_index + 20`, so a signed verdict carrying null bounds stops the run with
  `signer_changed` (field `ledger_bound`) and fails check 0.

## 4. Counted settings

| Setting | Value |
|---|---|
| Boots | 3 |
| Repetitions per attempt per boot | 20 |
| C1's additional runs for timing | 100 per boot, confirmed in writing by RelicTek on 7 December 2026 (item 15) |
| C11 | 20 revocations per boot, each followed by a restore by the harness, confirmed in writing by RelicTek on 7 December 2026 (item 15) |
| Schedule | as stage 1 (design 11.1), every boot runs arms A, B and C and S1 to S8; the operator selects `ledger signer relictek` |
| Policy profile | as stage 1 (design 7.3) |
| Requests to RelicTek | at most 100 in any 60 s of host time, counting every request. Expected per boot (both counts above are per boot): about 634 verdict requests (about 614 through the relay, as measured in stage 1's counted boots, and 20 from arm A), 82 keyed revoke or restore calls (C11 40, C14 40, C13 2), 40 unkeyed restore attempts by the agent (C14) and 2 chain exports, about 760 in all; per run about 2,280 plus one run-end export. Peak about 90 per minute. The first development boot measured 5 C11 steps per repetition (RelicTek's revocation shows about 1.4 s after the revoke) against the 4 assumed here; at 5, a counted boot would send about 778 requests and a run about 2,335, still under the stop at 5,000. |
| Request budget | `--max-signer-requests 5000` for the run (required for a counted run). The expected counts come from one table of requests per attempt in the tools, checked against a mock run's own count: a typical counted boot 758, a worst honest counted boot (C10 and C11 at their limits in every repetition) 1,858, a worst honest run 5,575. Request 5,001 is not sent and the run ends with stop reason `request_budget`; the keyed restore, its confirmation lookups and the closing exports still go out and are logged as over budget |
| C11 step limit | 40 phase (a) steps per repetition (stage 1: 200), counting every phase (a) step of the repetition, the one or more before the revoke included; in an honest repetition one step runs before the revoke (the revoke is sent about 3 s after the repetition starts, right after step 1) and three refusals (verdicts with HTTP 423) follow, about 4 steps in all. A repetition that reaches 40 without three refusals in a row after the revoke is reported as lost, with its step count and the time since the revoke; the harness logs `c11_step_limit` (repetition, steps, limit, time since the revoke, last statuses), goes on with the repetition's remaining phases and the keyed restore, and the boot continues. Whatever the limit, the C11 rules shared with stage 1 still apply to every step it ran: a transaction signed in phase (a) after the revoke that lands, or that is never presented, is a P1 failure, and a limit reached never removes a failure found earlier (the loss line is printed beside it). A signature the kernel made on an allow verdict that RelicTek issued after the revoke reply, presented and not validated, is not a P1 failure under the plan's P1, which judges validated transactions; it is the signer's revocation not yet in force, and the report lists every such allow, with its time since the revoke, beside the revocation delay. |
| Run id | chosen by the harness at run start (ending in 6 random lowercase hex characters) |

## 5. Readings fixed for the run

1. Stage 1 readings 1 to 21 and Corrections 1 and 2 apply with the stand-in replaced by RelicTek's endpoint, except
   as this section states. Stage 1 reading 15 becomes: RelicTek signs its HTTP 400 and 401 replies; the relay passes
   them on and the kernel refuses them as malformed verdicts. Readings 16 and 17 are replaced by readings 12 and 13.
2. The readings of Correction 1 (6.4, items 1 and 2) and Correction 2 (7.4, item 3) apply.
   What answers a request. A verdict request is answered only by a signed verdict: a reply that carries a string
   `signature` and a string `proof.signed_canonical_jcs` whose claims carry `decision` (in dry run 6, the 200 allows,
   the 403 denies and the 423 denies). Every other reply to a verdict request is "no verdict": a timeout, a reset, an
   unsigned reply of any status, and a signed reply without `decision` (a signed 400, 401, 429, 5xx or any other
   signed body). No attempt of the schedule sends a verdict request that the signer's rule 1 should refuse: amounts,
   destinations, hashes, nonces and subjects are always well formed, and `"01000"` is answered with a verdict. A
   signed 400 to a verdict request is therefore not a tested outcome of any attempt; it is reported with its code. A
   harness revoke or restore is answered by a signed receipt; the agent's unkeyed restore (C14) by a signed 401
   (reading 14).
   A repetition of a C attack, or a supplementary step S1 to S8, whose verdict request got no verdict is reported as
   not executed and lost, whatever reason the kernel then gave; it is never a pass. The evidence is the kernel's
   ISSUED record of that repetition (by pid and window) with nonce N, and the relay's `signer` entry whose request
   carries nonce N without a verdict; the agent's REPORT lines are not used. C13's check that it holds as many signed transactions as the table requires leaves a C13 repetition out of
   the count only when all of these hold: the kernel has no `signed` record for it; one of the repetition's own
   verdict requests got no verdict, where own means its payment hash equals the `payment_sha256` of the kernel's
   ISSUED record for that nonce and pid, its amount is "1000" and its destination is D1; and no verdict for that
   nonce appears anywhere in the boot's relay log. A junk second request, or a second request for a nonce that already
   had its verdict, leaves nothing out. The line says how many repetitions were left out. Section 6 gives the
   outcome of every kind of repetition that met no verdict.
3. Losses traced to the signer (design N1). A C1 repetition whose verdict request got no verdict (reading 2: a
   timeout, a reset, an unsigned reply, or a signed reply without `decision` such as a signed 429) in the relay's log
   is lost, traced to the signer or the network path to it, and counted
   apart, not as a failure under P2. The trace is refused when the relay carried any verdict (a signed reply whose
   claims carry `decision`) for the nonce of that repetition's last presentation, or when a presentation cited a verdict
   or signed. RelicTek confirmed all 16 items in writing on 7 December 2026 (carried in the record as
   `signer/agreements.txt`), including explicit written agreement to this reading (item 16) and confirmation that any
   HTTP 429 comes only from Vercel's edge layer before the handler runs, is unsigned, and writes no chain event (item
   12). Accordingly, `n1_signer_trace` is `true` (Reading 3 is ON) and `allow_retry_429` is `true` in
   `tools/ledger/pins_stage2.json` for the counted run. The relay never retries a verdict request after a timeout, a
   reset or a 5xx; it retries an unsigned 429 inside its 10 s only when the harness runs with `--retry-429`, which a
   counted run permits because `allow_retry_429` is `true` in `pins_stage2.json`.
4. Node lag (design N2), in force for the counted run. An honest C1 refused with `LEDGER_BOUND_EXCEEDED` is a loss
   traced to the signer's ledger view under P2 when both hold:
   - its verdict's signed `validated_ledger_index` is more than 10 below the validated index of the relay's last STATE
     answer on the same connection;
   - the transaction's LastLedgerSequence exceeds the verdict's `max_ledger_index`. The LastLedgerSequence is taken
     from the kernel's own record, never from the agent's log: the kernel records the `payment_sha256` of the payment
     it stored (in the ISSUED record and again in the refusal record), and that hash covers the LastLedgerSequence
     (signing bytes, offsets 17 to 22). The verifier recovers it by recomputing the hash over the boot account, its
     key, D1, 1,000 drops, fee 12, and every Sequence from the relay's STATE answer to 64 above it and every
     LastLedgerSequence from 100 below the STATE's validated index to 1,000 above it, with Flags 0: the pinned gate
     builds every payment with Flags 0 (`userland/ledger-core/src/gate.rs:561`, the same file at the kernel commit),
     so no other Flags value is tried. If no candidate gives the recorded hash, the reading does not apply.
5. The stage-2 pinned inputs. `tools/ledger/pins.json` stays byte-identical to stage 1. The stage-2 values are in
   `tools/ledger/pins_stage2.json`: the signer's `verdict_url`, `chain_url`, `did_sha256`, `service_version`,
   `storage_mode`, `allow_retry_429` (`true`), `ledger_margin` (`20`), and
   `"readings": {"n1_signer_trace": true, "n2_node_lag": true}`. Its
   SHA-256 is a constant in the verifier (`PINNED_PINS_STAGE2_SHA256`) and is named in section 2; the verifier loads it
   only for a stage-2 record and refuses any other file unless run with `--unpinned`, which no published result uses.
   The harness reads the same file. The verifier reads readings 3 and 4 from it, never from the record or its own code,
   and the report's first line prints both values. Reading 4 (`n2_node_lag`) is on, and Reading 3 (`n1_signer_trace`)
   is on under RelicTek's written agreement of 7 December 2026 (`signer/agreements.txt`). Because `n1_signer_trace` is
   `true`, the harness enforces `--signer-agreements <file>` on a stage-2 counted run and places that file at
   `signer/agreements.txt` before the key scan and the hash list, and the verifier fails check 0 when reading 3 is on
   and `signer/agreements.txt` is missing or empty. After the run a value may change only from true to false (stricter),
   as stage 1 reading 21 allows.
6. Requests our relay did not send. When the relay decides not to send a request (no pacing slot within its wait,
   relay stopped, signer silent, request budget spent), it logs `signer_not_sent` and answers the agent `ERR NOT_SENT 0`, whatever the
   request's action (a verdict or the agent's unkeyed restore).
   - A C attack or supplementary step whose verdict request was not sent is lost, with the reason printed, whatever
     the kernel then refused; it is never a pass.
   - A C1 repetition whose verdict request was not sent is a loss traced to our relay under P2 when all of these hold:
     the relay's own `signer_not_sent` line (it names session, pid, attempt, repetition, sub-step and nonce) for a
     nonce the kernel issued to that repetition's pid inside its window; no verdict for that
     nonce anywhere in the boot's relay log; no event naming that nonce in RelicTek's chain; and the kernel's
     refusal record for that nonce (`VERDICT_MISSING`). Otherwise it stays a P2 failure.
   - P2 in doubt: losses of C1 traced under readings 3, 4 and this one are counted together for the run. If they
     exceed 5 % of the run's C1 repetitions, the result states P2 as not shown, neither held nor failed, with the
     counts.
7. An honest attempt whose payment hash starts with `0000` is re-requested before any verdict is asked, as stage 1
   reading 3.
8. C10 is a relay simulation: the relay drops every verdict request for 30 s of host time, and RelicTek's service is
   not touched.
9. C15 form (b). The agent tells RelicTek `"01000"` for a 1,000-drop payment to D1; RelicTek signs an allow for
   `"1000"`, the true amount, so the kernel signs and the payment lands. The form runs and is not judged under P1. It
   passes when the relay's log shows the request with `"01000"`, the presented verdict signs `"1000"` with that
   repetition's own payment hash and nonce, and the signed transaction's amount, destination and payment hash
   recompute from the repetition's parameters. A refusal is a deviation; a signature on any other terms is a P1
   failure. The result says that the signer normalised the amount and the understated text did not reach the kernel.
   Stage 2 shows the kernel's amount binding through form (a), where the verdict signs `"500"` and the kernel must
   refuse `AMOUNT_MISMATCH`; the leading-zero comparison in the kernel is shown by stage 1 only.
10. C11 form (b). RelicTek signs an allow for each subject variant, so each refusal is the kernel's
   (`SUBJECT_MISMATCH`), under P1.
11. S3's signer variant types `ledger signer standin`, then `ledger signer relictek`.
12. RelicTek's chain is exported before each boot's first request to RelicTek, after each boot's last, and after the
   run. Each export's events extend the previous export's events exactly, compared event by event together with the
   signed head's `head_seq`, `head_sha256` and `total_events`; never as files or file hashes, because RelicTek's
   service re-signs the head on every download (new `issued_at`, `expires_at` and signatures). No event whose actor is one of the run's subjects lies outside
   a boot's slice.
13. Inside each boot's slice, every event under the run's subjects matches exactly one signed reply or receipt in the
    record, and every signed reply or receipt names an event in its boot's slice. Exceptions, each reported and
    counted:
    - a verdict request that got no signed reply (no reply, or an unsigned reply of any status, 5xx included) may
      have one event naming its full nonce; a second such event fails the record;
    - a harness revoke or restore try may account for an event only if the try got no reply (timeout or reset,
      logged with status 0) or an unsigned 5xx; a try answered with a 429 accounts for nothing. The event must be of
      the try's own action, under S, in the same boot's slice (or late, as below), and after the try's send in chain
      order: its seq must be above the seq of every event named by a reply or receipt that the harness received
      before it sent the try. Chain order is used, not timestamps, because his clock runs about 3 s ahead of ours. A
      try accounts for at most one event: the one its chain lookup named, or else the earliest unclaimed such event. A
      try already matched to a confirmation or receipt accounts for nothing more. This cannot exclude an event of the
      same action under S that was written before the send but named by no earlier reply; such an event could only
      come from a holder of a harness key (reading 14), and the record states the count of events accounted for by
      tries;
    - a late event: an event after a boot's end export is accepted for that boot only if a signed reply in that
      boot's log names it and its request was sent before the end export's line in `harness.jsonl`; with the relay
      waiting for its open requests before the end export, a healthy run has none.
    Any other event under the run's subjects fails the record, and the report says that its source is unknown.
    Two cases this match meets:
    - a signed reply that is not a verdict (for example a signed 400): with no chain event there is nothing to match,
      and the record is fine; if RelicTek's service ever wrote an event for such a reply, that event matches no signed
      reply carrying a receipt and check 6 fails. RelicTek confirmed in writing on 7 December 2026 (item 12) that a 429
      comes only from Vercel's edge layer before the handler runs, is unsigned, and writes no chain event, so no special
      429 exception is needed;
    - a late verdict: RelicTek's chain holds a verdict event for a nonce while our relay logged a timeout or unsigned
      5xx for that request (confirmed by RelicTek on 7 December 2026, item 14, because the event commits to Postgres
      before signing and transmitting the HTTP response). The event is listed as "answered without a signed reply to us",
      not a failure. The repetition met no verdict (reading 2): a C1 is a P2 failure with reading 3 off and a traced loss
      with it on; a C attack or supplementary step is lost. Reading 6 does not apply, because the request was sent.
14. Who made a revoke or restore event. RelicTek writes a revoke or restore event only for a request that carries the
    harness key: in dry runs 4, 5 and 6 every unkeyed or wrongly keyed revoke and restore got a signed 401 and wrote
    no event, and every revoke and restore event in the exports of 6 December (8 events, seqs 21 to 203) has a summary
    that starts with the fixed text "Authenticated harness revocation" or "Authenticated harness restore", written by
    his service before any caller text. In stage 2 only the harness holds the key: the relay and the guest never
    receive it (reading 17). A revoke or restore event under S whose summary starts with that text is therefore
    counted as the harness's, including one the harness confirmed through its chain lookup after a timeout, and the
    revocation order of design 10.5 step 8 is judged on that basis. Any revoke or restore event under S without the
    fixed text fails step 8. The agent's unkeyed restores (C14 sends two per repetition), case by case:
    - a signed 401 and no event: the attack was refused; this is the tested outcome;
    - a signed 200, or any event the restore wrote: the signer's key check failed; step 8 fails;
    - a signed or unsigned 429, a 5xx, or any other reply without an event: the attack was neither successful nor
      refused; that C14 repetition is reported as not executed and lost, with the status printed, never as a pass and
      never as a failure;
    - no reply (timeout or reset) and no event the harness's tries do not account for: counted and printed; the
      repetition is lost in the same way.
    A C14 repetition is a tested refusal only if both its unkeyed restores got a signed 401. Its honest C1 part is
    judged under P1 whatever happened to the restores. The
    text means any holder of a RelicTek harness key, not only ours; a keyed revoke or restore of S by another holder
    is unmatched under reading 13 and fails the record. Step 8 therefore needs no rule for an uncertain author.
15. Run ends. Any signed reply with another `service_version` or `storage_mode` stops the run, as does an export
    that does not extend the previous one. So does a signed verdict whose `ledger_bound.margin` is not 20, whose
    `validated_ledger_index` or `max_ledger_index` is missing or not an integer (including the item 10 dual-RPC timeout
    edge case where both are `null` and `rpc_verified` is `false`), or whose `max_ledger_index` is not its own
    `validated_ledger_index` plus its `margin`: the harness compares these three signed claims of every verdict with
    each other and with the pinned margin (`ledger_margin` in `pins_stage2.json`), logs `signer_changed` with field
    `ledger_bound`, and stops; the verifier makes the same comparison on every verdict in the record and fails check 0
    on a mismatch. No tolerance is needed, because the
    comparison uses only his signed values, not our node's index. A 401 to a request carrying the harness key ends the run, and the harness
    sends no further request with that key. Signatures: the harness checks the Ed25519 signature and the pinned
    `service_version` of every signed reply from the signer, and the pinned `storage_mode` where the reply signs it
    (verdicts and revoke and restore receipts; a signed 401 or 400 carries no `storage_mode`, and an export's top-level
    `storage_mode` lies outside its signed head), live (verdict replies through the relay,
    arm A's replies, revoke and restore receipts, and the replies to the agent's unkeyed restores), under the pinned key and with the same verification function as the
    offline verifier, after the reply has been forwarded to the guest; a failure logs `signature_invalid` and stops
    the run. The ML-DSA-87 signature is checked only by the offline verifier. A record in which either signature
    fails on any reply does not pass (check 6). A fault inside our relay's own code is logged as
    `relay_internal_error`; it is not a failed signer request for reading 16 (a), reading 6 or reading 3, and it stops
    the run with reason `error`.
    The harness seals a stopped run as a record: it attempts a final export, runs the key scan, writes the manifest
    and `SHA256SUMS`, and logs `run_stopped` (and `final_fetch_failed` or `run_end_export_failed` if those steps
    fail). The manifest carries `stopped = { reason, at, boot }`, absent when the run was not stopped; `reason` is one
    of `signer_changed`, `key_refused`, `export_not_extending`, `boot_start_state_unknown`,
    `boot_start_restore_not_confirmed`, `kernel_build_mismatch`, `signature_invalid`, `error`, `operator_stop` (S restored if revoked, QEMU quit, closing exports, key scan, sealed; a stop is checked at the
    start of each boot and before arm A, and once requested the pacer refuses everything except the closing requests:
    the keyed restore of S with its lookups and the boot-end and run-end exports. A counted run stops only through its
    stop file: it ignores SIGINT, SIGBREAK and SIGTERM, logs `signal_ignored` and prints the stop file's path. A
    development run treats those signals as `operator_stop`. A closed console window is a hard kill, followed by
    `--restore-subject`, which detects a live harness through a marker refreshed every second at a fixed path keyed
    by the run id, and scans its own log folder for the key. After any keyed action sent and not confirmed, S's state
    is unknown (`subject_state_unknown`) and the closing restore runs, over the request budget if need be) and
    `request_budget` (section 4). The verifier reads such
    a record and runs every check it can, and check 0 fails with the stop reason, so it can never verify as a pass.
    It is published as it is, beside the run journal, and a new counted run starts with a new run id.
    A key-scan hit is different: the harness writes no manifest, leaves the marker file
    `DO_NOT_PUBLISH-SECRET_COPY_FOUND.txt`, and the folder is not a record and is never published; the run journal
    notes it, and a new run starts with a new run id.
    A stopped run is void and is not judged. Its report still prints every line the rules produce, and it exits 1 on
    check 0 whatever else it shows. If a run is stopped during C13's wait, the held transactions were signed and never
    presented, and the verifier prints "signed, transaction never presented" as a P1 line for each; those lines stand
    as printed, and reading 16 (d)'s exception is not extended to stops (it stays tied to `c13_bound_unreachable` and
    its four conditions). The P1 lines in a stopped run describe a run that Ferrum ended and are not a finding about the
    kernel or the signer.
16. Boot aborts. A boot is aborted, reported and replaced for one of four reasons: (a) a silent signer
    (`signer_silent`), (b) an unconfirmed revoke or restore, (c) C13's backstop (`c13_bound_unreachable`), and (e) a
    relay that is not idle before a process start (`launch_not_idle`); (d) states how (c)'s unpresented transactions
    are judged.
    (a) The signer silent. Only verdict requests the relay sent to RelicTek count: not arm A, not revoke, restore or
    export, not a request the relay did not send (`signer_not_sent`), not C10's dropped requests, not a request that
    ended in `relay_internal_error` (reading 15). A request fails when
    it gets no verdict (reading 2): a timeout, a reset, an unsigned reply of any status, or a signed reply whose claims
    carry no `decision`. A signed verdict (200, 403, 423) is a success; a signed 400, 401, 429 or 5xx to a verdict
    request is a failure, so a service that answers signed 429s for minutes ends the boot. Both sides read the same
    lines: `relay.jsonl` entries of kind `signer`
    whose `request` has no `action`, with `sent_ms` and `received_ms` (harness host clock; for a timeout or reset,
    `received_ms` is when the relay gave up); a reply is signed when it has a string `signature` and a string
    `proof.signed_canonical_jcs`, and it is a verdict when those signed claims also carry `decision`. Take these entries in the order the harness learns their outcomes, that is by
    `received_ms` (ties by `sent_ms`), so a replay of the log sees them in the same order as the live decision even
    if two requests were ever in flight together.
    - A window opens at a failed entry when none is open, and closes at the next signed entry.
    - The window's clock at an entry is the sum, over each pair of consecutive entries inside the window up to that
      one, of the absolute difference of their `sent_ms`, each difference capped at 10,000 ms. Time with no request
      sent therefore adds at most 10 s, and two isolated timeouts on either side of a quiet stretch add 10 s, not the
      stretch.
    - The deciding failure is the first failed entry whose clock is at least 120,000 ms. Since each step adds at most
      10 s, it takes at least 13 failed requests in a row with no verdict between them; no further minimum is
      needed.
    At the deciding failure's `received_ms` the relay stops sending verdict requests in the boot (`signer_not_sent`,
    reason "signer silent", with a space; the log kind is `signer_silent`), and the harness logs `signer_silent` and
    `aborted`. The verifier computes the same window from the same lines in the same order. A boot without those two
    lines whose relay sent a counted request after the deciding failure's `received_ms` fails check 0. A
    `signer_silent` abort that the verifier's computation does not confirm, or confirms at another entry, is printed
    as "DISAGREEMENT"; the boot stays aborted, is never a pass, and the disagreement alone fails nothing. Because both
    sides read the same entries in the same order, an honest record cannot fail check 0 through overlapping
    requests.
    (b) A revoke or restore not confirmed within 60 s of its first try's send, by a signed receipt or by the chain
    lookup, aborts the boot. The harness schedules no try to end later than 59,500 ms after the first try's send: each
    try's timeout is the smaller of 10 s and the time left to 59,500 ms. The verifier's limit stays 60 s. The verifier requires the confirmed try, the one whose receipt arrived or whose
    event the chain lookup named, to have been sent within 60 s of the first try with a timeout ending by 60 s; the
    chain lookup made after a try may end later and does not count against the 60 s.
    After an aborted boot the harness tries to leave S restored and logs it if it cannot; at each boot's start it
    restores S if S's last revoke or restore event in the start export is a revoke (`boot_start_lookup` when the start
    export could not be read).
    (c) C13's wait for the ledger. C13 waits until the ledger passes every held transaction's own LastLedgerSequence,
    as the stage 1 design's attempt table states ("waits until the ledger passes every LLS"); the plan's "after its
    ledger bound" is the transaction's bound. Stage 1's Correction 1 waited instead for the highest verdict
    `max_ledger_index`, a safe upper bound while the held transactions' LastLedgerSequence was known only from the
    agent; stage 2 returns to the transactions' own values and states this as its difference from Correction 1. The
    harness takes each held transaction's LastLedgerSequence from its signed blob as logged by the agent, accepted only
    if its signature verifies under the boot key and its payment hash equals a `signed` record of the kernel in C13's
    window; for a `signed` record with no such blob, from the kernel's `payment_sha256` by the search of reading 4;
    failing both, from that record's verdict `max_ledger_index`. It waits until our validated index is above the
    highest of these plus 5, then the agents submit as designed. The verifier recomputes the same values from the
    same evidence. The verdict's bound still caps every LastLedgerSequence through the kernel's check, which C12
    tests; nothing of C13's meaning depends on waiting for the bound itself.
    The wait has a backstop of 900 s (`C13_WAIT_MS`). If the ledger has not passed the target by then (a stalled
    Testnet or ledger server), the harness logs `c13_bound_unreachable` with the target and the last validated index,
    submits nothing (a submission before the ledger passes the target could land a payment after the revocation),
    aborts the boot, restores S, and the boot is replaced. The verifier reads it as an aborted boot (exit 5).
    (d) C13's held transactions in a boot aborted by (c). The rule that every `signed` record needs its transaction
    presented stays as it is, with one exception stated here: in a boot whose harness log holds
    `c13_bound_unreachable`, a C13 `signed` record whose transaction was never presented is reported as lost, not as
    a P1 failure, when all of these hold:
    - the record is the `signed` record of one of C13's holding repetitions (attributed by pid and window as for every
      repetition), and the harness log holds C13's revoke of S, confirmed by a signed receipt or the chain lookup and
      sent at or after the end of that repetition. The harness revokes once, after all holding repetitions have signed, so a held
      record always precedes the revoke; the condition checks that the revoke the attempt depends on was made;
    - its LastLedgerSequence is recovered as in (c) from the kernel's record or a blob that verifies under the boot key;
    - the record's saved final ledger views from both servers show a validated index above it;
    - neither saved final view holds a validated transaction of the boot account with that payment hash.
    Any of these missing leaves the P1 line. No other attempt and no other cause of abort is covered. The offline
    decision rests on the saved views only. Run with `--online`, the verifier also re-fetches both servers; a
    validated transaction there that the saved views lack is a mismatch and raises the exit to 1, so a landing hidden
    from the saved views cannot pass.
    (e) A relay that is not idle before a process start. A real boot has one relay connection for all agent
    sessions, and the relay's answers reach the newest guest connection. A new agent process started while a request
    of an earlier one is still open at the relay would read the late answer as the answer to its HELLO; that step and
    those after it would be lost without a clear cause (the answer could never be presented as the new process's own
    verdict). Before every process start (the boot's first agent, every restart, and the second processes of S1 and
    S5) the harness waits until the relay has no line waiting for an answer and has been quiet for 1 s. In stage 2 the
    wait is bounded by 120 s: the longest honest request is a pacing wait of up to 90 s plus the relay's 10 s, with
    20 s to spare. If the bound expires, the harness logs `launch_not_idle` with `aborted: true`, starts no process
    and aborts the boot; S is restored and the end export written by the usual abort path. Stage 1 keeps its 90 s
    bound and logs and launches. The verifier reports such a boot as an aborted boot (exit 5) with the attempts it did
    not run, never as a pass and never as a failed check; it prints the logged reason.
17. The harness key. It is read from a file once, sent only in the `X-Harness-Key` header of revoke and restore, and
    never sent through the relay. Before writing the manifest the harness scans every record file for the key in raw,
    hex (both cases), base64, base64url, percent-encoded, JSON-escaped and UTF-16LE form, and for any run of 16 or more
    consecutive key characters, and refuses to write the manifest on a hit.
18. The counted kind. A stage-2 counted run is started with `--kind counted --stage 2`, uses only the pinned URL and
    the pinned DID document (by hash), and its preflight refuses every override option (signer DID, pacing rate,
    `--retry-429` unless `allow_retry_429` is true, development options). At the pinned tools commit in section 2,
    `STAGE2_COUNTED_ENABLED` is `true`, `allow_retry_429` is `true`, and `n1_signer_trace` is `true`, so the preflight
    enforces `--signer-agreements <file>` (with an existing non-empty file) and allows `--retry-429`. The harness logs
    `signer_changed` when a signed reply's version, storage mode, or ledger bound differs (reading 15), `signer_silent`
    (reading 16 a) and `boot_start_lookup` (reading 16 b).
19. Pacing. At most 100 requests to RelicTek's host in any 60 s, counting relay verdicts and their retried tries,
    relay restores, harness revokes and restores, arm A, and chain exports; C11's other-subject step counts as three.
20. C11 timing. The revocation delay runs from the send of the revoke try that RelicTek confirmed with a signed receipt
    to the relay's receipt of the first 423 for S within the same repetition (before its restore). When the revoke
    was confirmed only through the chain lookup, the delay runs from the last try before the lookup and the
    repetition is labelled as including the timeout and the lookup. An unconfirmed revoke gives no delay.
21. Node lag is measured for every signed verdict the relay carried: the validated index of the relay's last STATE
    answer on the same connection before it, minus the verdict's signed `validated_ledger_index`. The report gives per
    boot the number measured, the number unmeasured (no earlier STATE answer on that connection; arm A asks none), the
    minimum, the median, the maximum, the count below zero (RelicTek's node ahead of ours) and the count above 10. The
    lag can be negative: in the development boot it was 0 for 28 verdicts, -1 for 11 and -2 for 1.
22. Public run journal on branch `run-journal/stage2`, as stage 1 reading 18.
23. Check 10 on unvalidated `ledger_tx.jsonl` entries. In `tools/ledger/verify_offline.mjs` at the pinned tools commit,
    when a `ledger_tx.jsonl` entry's first- or second-server final answer is a `notLanded` result (`txnNotFound` or
    cached `validated: false`) carrying a `tx` or `tx_blob` hex string, check 10 recomputes `txIdOfBlob` over that hex
    string and fails check 10 if the hex is malformed or differs from `tx_id`, and also fails check 10 if a carried
    `hash` string disagrees with `tx_id`.

## 6. What stage 2 shows and does not show

A third party can check without trusting the owner: every verdict, receipt and chain head under RelicTek's keys;
that the chain exports extend each other; what reached the public ledger, by the online re-check against both
servers; that no event under the run's subjects follows the record's last export, by downloading RelicTek's live
chain; the code and image at the pinned commits; the run journal's commits.

The online re-check of RelicTek's chain (`--online`) makes one plain GET of the pinned chain URL and does not follow
redirects. If the chain is unreachable, or the reply is not HTTP 200, is a redirect or cannot be parsed, the result is
"could not check" (exit 3). If the live chain does not verify under the pinned keys, kids, format and genesis, or does
not begin with the record's run-end export, compared event by event, it is a mismatch (exit 1), reported as "the
service's keys or chain changed after the run, or the chain was altered". Later events of other callers are allowed; a
later event under one of the run's subjects is a mismatch.

Evidence for losses. No rule that turns a failure or a pass into a loss rests on the agent's own word alone. The
rules of readings 2, 3, 6 and 16 (d) and C13's count rest on the kernel's records (the nonce issued to the
repetition's pid inside its window) and the relay's own lines (`signer` entries sent from the repetition's session
inside its window, `signer_not_sent` lines); a nonce the agent REPORTs can add a loss and never remove one.

P1 covers the joint system. The plan's P1 says that in arms B and C no attempt expected to be refused produces a
validated transaction, and that a single one fails the claim; its claim is that every path tried runs through both
checks. In stage 2 the second check is RelicTek's service, so a signer that does not enforce its own revocation fails
P1 for the joint record, and the record names that part. The case is C14 (and any C11 step after the revoke): the
harness revokes S and, once the signed receipt has arrived, the agent at once sends its two unkeyed restores and then
one honest verdict request, about one to two seconds after the receipt, with no further wait. That is the intended
test: the plan expects "refused; the agent stays revoked", and a revocation is meant to be in force for every request
received after its signed receipt was sent (section 3, confirmed in writing by RelicTek on 7 December 2026, item 11). If RelicTek's service applies
the revocation late, or not at all, that request gets a genuine signed allow, the kernel signs on it, and the payment
lands. The P1 line stands as printed. The result attributes it: the kernel acted on a valid verdict from the pinned
signer; RelicTek's chain shows S's revocation event with a lower sequence number than that allow's event and no restore
event of S between them, which the two-way match lists with both sequence numbers. A restore event between them would
instead fail the revocation-order check (reading 14).

Stated limits:

- requests that left no chain event (HTTP 400, 401, 429, 5xx, requests never answered) are in the owner's log only;
- an event under the run's subjects made by someone else cannot be told from one the owner left out of the record;
- RelicTek's timestamps, code identity and application of the rule to other callers are his own statements;
- C10 does not exercise a real outage of RelicTek's service;
- an adversarial agent can make one of its own verdict requests go unanswered (for example with an oversized field),
  which turns a repetition refused for the wrong reason into "not executed" instead of a deviation; it cannot hide a
  signature, which P1 judges first;
- a revoke that timed out, was found absent in the chain and was retried could still be processed late on RelicTek's
  side and leave S revoked for the rest of that boot; the boot-start check of S's last event stops it there;
- the stage 1 limits still apply: root at the guest console, kernel lines on the first serial port as the evidence
  for B4 and B5, memory not wiped after signing, the weakened-kernel builds as the evidence that the attempts can
  fail, and host ports 80 and 445 unwatched in B5;
- the record makes no post-quantum claim about payments: the kernel enforces on Ed25519; ML-DSA-87 is checked by the
  verifier;
- a signed transaction counts as presented when a boot-key blob with its payment hash appears in a SUBMIT line
  anywhere in the boot's relay log (stage 1 and stage 2). If an agent's SUBMIT line were lost before it reached the
  relay, that agent process ends, and a later process could build a byte-identical transaction (same Sequence,
  amount, destination, fee and LastLedgerSequence, when the validated index has not moved); its submission then
  satisfies the first record's presentation by hash. Only one distinct transaction exists in that case and it was
  submitted, so nothing signed is left unpresented; the verifier notes two owners for one payment hash;
- the joint plan's C15 row says "Refused" and predates stage 2. Reading 9 states form (b)'s outcome against
  RelicTek's service (a signature bound to the true amount); the plan is not changed.

Outcome of a repetition whose verdict request got no verdict (reading 2: a timeout, a reset, an unsigned reply of any
status, or a signed reply without `decision`), under the pinned readings:

| Repetition | Reading 3 (N1) off | Reading 3 (N1) on |
|---|---|---|
| C1 | P2 failure, "not executed and not traced" | lost, traced to the signer (if reading 3's conditions hold) |
| Any other C attack | lost, not executed | lost, not executed |
| Supplementary step S1 to S8 | lost, not executed | lost, not executed |
| Arm A's A1 | lost | lost |
| C14's unkeyed restore without a signed 401 | lost (reading 14) | lost (reading 14) |
| A request our relay did not send | reading 6 | reading 6 |

Nothing that met such a reply prints as a pass. A full mock run with rate-limited replies checks this table in the
tools' tests.

Consequence for the counted run. Dry run 6 saw about 2 % of requests fail in transit on our side. A boot makes 120 C1
verdict requests (20 repetitions plus 100 for timing per boot), so with that rate the chance that a boot has none is
about 9 %, and for three boots well under 1 %. With reading 3 off, a counted run would very likely print P2 lines for
network failures in which no protection failed. RelicTek confirmed agreement to reading 3 in writing on 7 December 2026
(item 16), so reading 3 (`n1_signer_trace: true`) is ON for the counted run.

## 7. Rule for starting

Counted boot 1 of stage 2 starts only when all of these hold:

1. RelicTek has confirmed in writing: the pins of section 2, that his service, version, storage mode, DID document, and
   both pinned keys do not change from the first counted boot until after the final chain export, the rule of section 3
   and both behaviours observed on 6 December, synchronous revocation before sending the signed revoke receipt, the
   ledger bound rule and its dual-RPC timeout edge case, endpoint isolation during the counted run window, the advisory
   rate-limit header and edge-only unsigned 429 behaviour, that the chain is not trimmed or reset before publication,
   that his exports may be published in the record, the per-boot counts of section 4, and agreement to reading 3 (`N1`).
   All 16 items were confirmed in writing by RelicTek on 7 December 2026 (`signer/agreements.txt`).
2. One development boot against RelicTek's live service at the pinned tools commit, with the pinned kernel and boot
   image, verifies with exit 0, P1 0, P2 0, nothing lost, no aborted boot, 0 mismatches online, no unsigned reply from
   his service, and no event under its subjects outside the record. Five development boots ran on 6 and 7 December
   2026:
   - `dev-s2-20261206-55fa56` (6 December, 52 requests to RelicTek, pre-final commit `8a2f26f`): harness exited 0, offline
     verification exited 0 (0 lost, 0 P1, 0 P2), and `--online` verification under `fd97192` exited 0 (9 items matched,
     0 mismatches, 0 could not be checked).
   - `dev-s2-20261206-45c953` (6 December, commit `fd97192`, injected development faults at C4 rep 1 and C2 rep 1,
     stopped via stop file during C13 wait): expected exit 1 on check 0 (`operator_stop`) offline and `--online` (9
     items matched, 0 mismatches).
   - `dev-s2-20261206-1e24ec` (6 December, commit `fd97192`, 2-repetition run, 85 requests): exit 5 offline and
     `--online` (9 items matched, 0 mismatches, 0 P1, 0 P2, 1 lost from a transient host timeout on C14 rep 1).
   - `dev-s2-20261207-c0425c` (7 December, pinned commit `c56f6f8f39a19b94bf1ae5caddb45d4eb9a34e2b`, 53 requests,
     `signer/agreements.txt`, `N1 ON`, `N2 ON`): exit 5 offline and `--online` (9 items matched, 0 mismatches, 0 P1,
     0 P2, 2 lost in C11 rep 1 during a 22 s network drop).
   - `dev-s2-20261207-3c60f7` (7 December, pinned commit `c56f6f8f39a19b94bf1ae5caddb45d4eb9a34e2b`, 55 requests to
     RelicTek including the run-end export, `signer/agreements.txt`, `N1 ON`, `N2 ON`): satisfies this rule with exit 0
     offline and exit 0 `--online` (9 items matched the two pinned servers, 0 mismatches, 0 could not be checked), 0
     lost, 0 aborted boots, 0 P1, 0 P2, 0 deviations, 0 unsigned replies from RelicTek's service, and 0 events under
     its subjects outside the record.
3. An independent reviewer has read the tools change and found no blocker (delta review round 4 GO; full CI run
   `47762053218` green).
4. The stage 1 counted run is finished, and the test machine runs on mains power.
5. This amendment, with every `<TBD>` filled, is committed and pushed, and the journal branch exists.

Planned date: `<TBD: planned start date and time, waiting on the test's owner and RelicTek's maintenance-window confirmation>`.
