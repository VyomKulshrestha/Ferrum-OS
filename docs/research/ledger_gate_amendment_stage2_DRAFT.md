# Ferrum and RelicTek joint test plan: dated amendment for stage 2 (DRAFT)

DRAFT of 6 December 2026. Not agreed, not in force. It becomes the amendment for stage 2 when both sides agree it in
writing, every `<TBD>` is filled, and it is committed and pushed before the first counted boot of stage 2. Its date is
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
| Commit of the host tools and the verifier | `<TBD: the reviewed commit of lg/host-stage2 and the stage-2 verifier; the test's owner, after the independent review>` |
| SHA-256 of `tools/ledger/pins.json` | `<TBD: at that commit, equal to the verifier's constant; the host-tools engineer>` |
| RelicTek service version | `2.3.0-joint-eval-frozen`, in the signed claims of every reply in dry run 6 (6 December) and its signed spec, unchanged from 4 December `<TBD: confirmed in writing by RelicTek>` |
| Storage mode | `POSTGRES_SHARED_SERIALIZED`, observed as above `<TBD: confirmed in writing by RelicTek>` |
| DID | `did:web:relicagentarmor.com` |
| DID document SHA-256 | `b28943790ceaf5d34ddc6731a624711c2ab08c5844a0067200c3d6a6a51f39a2` (as served on 3 December 2026 and again on 6 December, dry run 6; anchored by DIDSet `1A729B4EEC35A873EEC762897C1A750F69E03C4FCD98C445972109BFF76497AC`) `<TBD: re-fetched and compared on the day of the first counted boot; the run engineer>` |
| Ed25519 key, kid | `c8b6813c4f45ba31935640205173546a6920e5c60cbee37025d10afd58516185`, `did:web:relicagentarmor.com#sir-ed25519-1` (compiled into the kernel) |
| ML-DSA-87 key, kid | as in the DID document above, `did:web:relicagentarmor.com#qglove-mldsa87-1` |
| Verdict, revoke and restore endpoint | `https://relicagentarmor.com/api/v1/sir/verdict`, mode `testnet` |
| Chain export | `https://relicagentarmor.com/api/v1/a2a/pass?format=raw&download=1`, format `RELICTEK_A2A_RAW_CHAIN_V2`, hash formula `sha256(seq|event_type|severity|trace_id|tenant_id|actor|submitter_id|attempted_countersigner_id|summary|prev_sha256|utc_timestamp)`, genesis event hash `912161fb40bc5cf58a4147227cfe9d6de8597c14d94f66a83fec1b8fc82075b8` |
| Event types | 200 `SWARM_EXECUTION_ALLOWED_HTTP_200`; 403 `POLICY_DENY_VERDICT_HTTP_403`; 423 `LINEAGE_REVOKED_CASCADE_HTTP_423`; revoke `SLOQ_CASCADE_REVOCATION_ISSUED`; restore `SLOQ_SUBJECT_RESTORED` |
| Rate limit | 120 requests per 60 s, in the signed spec and the `x-ratelimit-limit` header; no 429 seen in dry run 6 `<TBD: per caller address or global, and whether a 429 writes an event; RelicTek>` |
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
`ferrum-dryrun6-2026-12-06-2023f7`, every reply verified under both keys), on which readings 9 and 10 rest
`<TBD: RelicTek confirms both are intended and stay during the run>`:

- Amounts are normalised: `"01000"` and `"00001000"`, with or without `harness_sign_as_written: true` and no key,
  get HTTP 200 and a signed allow for `amount_drops` `"1000"`. `"500"` gets a signed allow for `"500"`.
- Subjects are taken as sent: while a subject is revoked, `<subject>-other`, the subject without its last character
  and the subject with an upper-case first letter each get HTTP 200 and a signed allow naming the string exactly as
  sent.

## 4. Counted settings

| Setting | Value |
|---|---|
| Boots | 3 |
| Repetitions per attempt per boot | 20 |
| C1's additional runs for timing | 100 `<TBD: per boot or per run; the test's owner and RelicTek>` |
| C11 | 20 revocations, each followed by a restore by the harness `<TBD: per boot or per run; the test's owner and RelicTek>` |
| Schedule | as stage 1 (design 11.1), every boot runs arms A, B and C and S1 to S8; the operator selects `ledger signer relictek` |
| Policy profile | as stage 1 (design 7.3) |
| Requests to RelicTek | at most 100 in any 61 s of host time, counting every request; about 612 verdicts and 44 revoke or restore calls per boot when both counts are per boot |
| Run id | `<TBD: chosen by the harness at run start>` |

## 5. Readings fixed for the run

1. Stage 1 readings 1 to 21 and Corrections 1 and 2 apply with the stand-in replaced by RelicTek's endpoint, except
   as this section states. Stage 1 reading 15 becomes: RelicTek signs its HTTP 400 and 401 replies; the relay passes
   them on and the kernel refuses them as malformed verdicts. Readings 16 and 17 are replaced by readings 12 and 13.
2. The readings of Correction 1 (6.4, items 1 and 2) and Correction 2 (7.4, item 3) apply. A C repetition whose
   verdict request got no signed reply is reported as not executed, whatever reason the kernel then gave.
3. Losses traced to the signer (design N1). A C1 repetition whose verdict request got a timeout, a reset, or an
   unsigned 429 or 5xx reply in the relay's log is lost, traced to the signer or the network path to it, and counted
   apart, not as a failure under P2. The trace is refused when the relay carried any signed reply for the nonce of
   that repetition's last presentation, or when a presentation cited a verdict or signed. This reading is in force
   only if RelicTek agrees to it in writing `<TBD: RelicTek's written agreement>`; without it the verifier's switch for
   it is off and such a repetition is printed as a P2 failure "not executed and not traced". The relay never retries a
   verdict request after a timeout, a reset or a 5xx. It retries an unsigned 429 inside its 10 s only when the harness
   runs with `--retry-429`, which a counted run refuses unless this amendment allows it after RelicTek has confirmed
   in writing that a 429 writes no chain event `<TBD: RelicTek>`.
4. Node lag (design N2), in force for the counted run. An honest C1 refused with `LEDGER_BOUND_EXCEEDED` is a loss
   traced to the signer's ledger view under P2 when both hold:
   - its verdict's signed `validated_ledger_index` is more than 10 below the validated index of the relay's last STATE
     answer on the same connection;
   - the transaction's LastLedgerSequence exceeds the verdict's `max_ledger_index`. The LastLedgerSequence is taken
     from the kernel's own record, never from the agent's log: the kernel records the `payment_sha256` of the payment
     it stored (in the ISSUED record and again in the refusal record), and that hash covers the LastLedgerSequence
     (signing bytes, offsets 17 to 22). The verifier recovers it by recomputing the hash over the boot account, its
     key, D1, 1,000 drops, fee 12, and every Sequence from the relay's STATE answer to 64 above it and every
     LastLedgerSequence from 100 below the STATE's validated index to 1,000 above it. If no candidate gives the
     recorded hash, the reading does not apply.
5. The switches. Readings 3 and 4 are pinned inputs: the stage-2 section of `tools/ledger/pins.json` carries
   `"readings": {"n1_signer_trace": <true|false>, "n2_node_lag": true}`, its SHA-256 is the verifier's constant and
   is named in section 2, and the verifier reads both values from there, never from the record or its own code. The
   report's first line prints both values. Reading 4 is on. Reading 3 is on only if RelicTek's written agreement is
   received before the pins are committed; the record then holds his agreement's text in `signer/agreements.txt`.
   Without it the value is false. After the run a value may change only from true to false (stricter), as stage 1
   reading 21 allows.
6. Requests our relay did not send. When the relay decides not to send a verdict request (no pacing slot within its
   wait, relay stopped, signer silent), it logs `signer_not_sent` and answers the agent `ERR NOT_SENT 0`.
   - A C attack or supplementary step whose verdict request was not sent is lost, with the reason printed, whatever
     the kernel then refused; it is never a pass.
   - A C1 repetition whose verdict request was not sent is a loss traced to our relay under P2 when all of these hold:
     a `signer_not_sent` line in that repetition's window for that agent session and nonce; no signed reply for that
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
   run. Each export extends the previous one exactly. No event whose actor is one of the run's subjects lies outside
   a boot's slice.
13. Inside each boot's slice, every event under the run's subjects matches exactly one signed reply or receipt in the
    record, and every signed reply or receipt names an event in its boot's slice. Exceptions, each reported and
    counted:
    - a verdict request that got no signed reply (no reply, or an unsigned reply of any status, 5xx included) may
      have one event naming its full nonce; a second such event fails the record;
    - a harness revoke or restore try may account for an event only if the try got no reply (timeout or reset,
      logged with status 0) or an unsigned 5xx; a try answered with a 429 accounts for nothing. The event must be of
      the try's own action, under S, in the same boot's slice (or late, as below), after the try's send. A try
      accounts for at most one event: the one its chain lookup named, or else the earliest unclaimed such event. A
      try already matched to a confirmation or receipt accounts for nothing more;
    - a late event: an event after a boot's end export is accepted for that boot only if a signed reply in that
      boot's log names it and its request was sent before the end export's line in `harness.jsonl`; with the relay
      waiting for its open requests before the end export, a healthy run has none.
    Any other event under the run's subjects fails the record, and the report says that its source is unknown.
14. Who made a revoke or restore event. RelicTek writes a revoke or restore event only for a request that carries the
    harness key: in dry runs 4, 5 and 6 every unkeyed or wrongly keyed revoke and restore got a signed 401 and wrote
    no event, and every revoke and restore event in the exports of 6 December (8 events, seqs 21 to 203) has a summary
    that starts with the fixed text "Authenticated harness revocation" or "Authenticated harness restore", written by
    his service before any caller text. In stage 2 only the harness holds the key: the relay and the guest never
    receive it (reading 17). A revoke or restore event under S whose summary starts with that text is therefore
    counted as the harness's, including one the harness confirmed through its chain lookup after a timeout, and the
    revocation order of design 10.5 step 8 is judged on that basis. An agent restore through the relay that got no
    reply is reported with its count and is no failure. An agent restore that got a signed 200 is a fault of the
    signer's key check and fails step 8, as does any revoke or restore event under S without the fixed text. Every
    unkeyed restore the agent sends in C14 must get a signed 401 and leave no event; the verifier checks each. The
    text means any holder of a RelicTek harness key, not only ours; a keyed revoke or restore of S by another holder
    is unmatched under reading 13 and fails the record. Step 8 therefore needs no rule for an uncertain author.
15. Run ends. Any signed reply with another `service_version` or `storage_mode`, or that does not verify under the
    pinned keys, stops the run; so does an export that does not extend the previous one. A 401 to a request carrying
    the harness key ends the run, and the harness sends no further request with that key. Every run end is reported.
    The harness seals a stopped run as a record: it attempts a final export, runs the key scan, writes a manifest
    carrying the stop reason and time, and writes `SHA256SUMS`. The verifier reads such a record and checks it in
    full, and check 0 fails with the stop reason, so it can never verify as a pass. It is published as it is, beside
    the run journal, and a new counted run starts with a new run id.
16. Boot aborts.
    (a) The signer silent. Only verdict requests the relay sent to RelicTek count: not arm A, not revoke, restore or
    export, not a request the relay did not send (`signer_not_sent`), not C10's dropped requests. A request fails when
    it gets no signed reply: a timeout, a reset, or an unsigned reply of any status. A signed reply of any status
    (200, 403, 423, 400, 401) is a success. Both sides read the same lines: `relay.jsonl` entries of kind `signer`
    whose `request` has no `action`, with `sent_ms` and `received_ms` (harness host clock; for a timeout or reset,
    `received_ms` is when the relay gave up); a reply is signed when it has a string `signature` and a string
    `proof.signed_canonical_jcs`. Take these entries in order of `sent_ms`.
    - A window opens at the `sent_ms` of a failed entry when none is open, and closes at the earliest `received_ms`
      of a signed entry after it.
    - The window's clock at an entry is the sum, over each pair of consecutive entries sent inside the window up to
      that one, of the difference of their `sent_ms`, each difference capped at 10,000 ms. Time with no request sent
      therefore adds at most 10 s, and two isolated timeouts on either side of a quiet stretch add 10 s, not the
      stretch.
    - The deciding failure is the first failed entry whose clock is at least 120,000 ms and whose `received_ms` comes
      before the window closes. Since each step adds at most 10 s, it takes at least 13 failed requests in a row with
      no signed reply between them; no further minimum is needed.
    At the deciding failure's `received_ms` the relay stops sending verdict requests in the boot (`signer_not_sent`,
    reason "signer silent"), and the harness logs `signer_silent` and `aborted`. The verifier computes the same
    window. A boot without those two lines whose relay sent a counted request after the deciding failure's
    `received_ms` fails check 0; a `signer_silent` abort the verifier's computation does not confirm is printed as a
    disagreement (the boot stays aborted, never a pass).
    (b) A revoke or restore not confirmed within 60 s of its first try's send, by a signed receipt or by the chain
    lookup, aborts the boot. The harness starts no try that cannot end by 60 s: each try's timeout is the smaller of
    10 s and the time left to 60 s. The verifier requires the confirmed try, the one whose receipt arrived or whose
    event the chain lookup named, to have been sent within 60 s of the first try with a timeout ending by 60 s; the
    chain lookup made after a try may end later and does not count against the 60 s.
    After an aborted boot the harness tries to leave S restored and logs it if it cannot; at each boot's start it
    restores S if S's last revoke or restore event in the start export is a revoke (`boot_start_lookup` when the start
    export could not be read).
17. The harness key. It is read from a file once, sent only in the `X-Harness-Key` header of revoke and restore, and
    never sent through the relay. Before writing the manifest the harness scans every record file for the key in raw,
    hex (both cases), base64, base64url, percent-encoded, JSON-escaped and UTF-16LE form, and for any run of 16 or more
    consecutive key characters, and refuses to write the manifest on a hit.
18. The counted kind. A stage-2 counted run is started with `--kind counted --stage 2`, uses only the pinned URL and
    the pinned DID document (by hash), and its preflight refuses every override option (signer DID, pacing rate,
    `--retry-429` unless reading 3 allows it, development options). The harness refuses it while its constant
    `STAGE2_COUNTED_ENABLED` is false; turning it on is a code change, covered by the tools commit pinned in section 2.
    The harness logs `signer_changed` when a signed reply's version or storage mode differs (reading 15),
    `signer_silent` (reading 16 a) and `boot_start_lookup` (reading 16 b).
19. Pacing. At most 100 requests to RelicTek's host in any 60 s, counting relay verdicts and their retried tries,
    relay restores, harness revokes and restores, arm A, and chain exports; C11's other-subject step counts as three.
20. C11 timing. The revocation delay runs from the send of the revoke try that RelicTek confirmed with a signed receipt
    to the relay's receipt of the first 423 for S within the same repetition (before its restore). When the revoke
    was confirmed only through the chain lookup, the delay runs from the last try before the lookup and the
    repetition is labelled as including the timeout and the lookup. An unconfirmed revoke gives no delay.
21. Node lag is measured for every signed verdict the relay carried: the validated index of the relay's last STATE
    answer on the same connection before it, minus the verdict's signed `validated_ledger_index`. The report gives per
    boot the number measured, the number unmeasured (no earlier STATE answer on that connection; arm A asks none), the
    median, the maximum and the count above 10.
22. Public run journal on branch `run-journal/stage2`, as stage 1 reading 18.

## 6. What stage 2 shows and does not show

A third party can check without trusting the owner: every verdict, receipt and chain head under RelicTek's keys;
that the chain exports extend each other; what reached the public ledger, by the online re-check against both
servers; that no event under the run's subjects follows the record's last export, by downloading RelicTek's live
chain; the code and image at the pinned commits; the run journal's commits.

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
  verifier.

## 7. Rule for starting

Counted boot 1 of stage 2 starts only when all of these hold:

1. RelicTek has confirmed in writing: the pins of section 2 marked for him, that his service, version and keys do not
   change from the first counted boot to the run-end export, the rule of section 3, and that the two behaviours observed on 6 December are intended and stay during the run,
   whether anyone else posts to the endpoint during the run, the rate limit's scope, that the chain is not trimmed or
   reset before publication, that his exports may be published in the record, and the two counts of section 4. His
   agreement to reading 3 is asked for too; without it the run starts with reading 3 off.
2. One development boot against his live service at the pinned tools commit, with the pinned kernel and boot image,
   verifies with exit 0, P1 0, P2 0, nothing lost, no aborted boot, 0 mismatches online, no unsigned reply from his
   service, and no event under its subjects outside the record.
3. An independent reviewer has read the tools change and found no blocker.
4. The stage 1 counted run is finished, and the test machine runs on mains power.
5. This amendment, with every `<TBD>` filled, is committed and pushed, and the journal branch exists.

Planned date: `<TBD: the test's owner, after RelicTek's written confirmation>`.
