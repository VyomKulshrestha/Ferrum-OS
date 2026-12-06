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
`ferrum-dryrun6-2026-12-06-2023f7`, every reply verified under both keys), on which readings 7 and 8 rest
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
   them on and the kernel refuses them as malformed verdicts. Readings 16 and 17 are replaced by readings 10 and 11.
2. The readings of Correction 1 (6.4, items 1 and 2) and Correction 2 (7.4, item 3) apply. A C repetition whose
   verdict request got no signed reply is reported as not executed, whatever reason the kernel then gave.
3. A C1 repetition whose verdict request got a timeout, a reset, or an unsigned 429 or 5xx reply in the relay's log
   is lost, traced to the signer or the network path to it, and counted apart. It is not a failure under P2. The
   relay never retries a verdict request after a timeout, a reset or a 5xx; it retries an unsigned 429 inside its
   10 s only if RelicTek has confirmed that a 429 writes no chain event.
4. An honest C1 refused with `LEDGER_BOUND_EXCEEDED` whose verdict's `validated_ledger_index` is more than 10 below
   the relay's validated index at the request is a loss traced to the signer's ledger view under P2.
5. An honest attempt whose payment hash starts with `0000` is re-requested before any verdict is asked, as stage 1
   reading 3.
6. C10 is a relay simulation: the relay drops every verdict request for 30 s of host time, and RelicTek's service is
   not touched.
7. C15 form (b). The agent tells RelicTek `"01000"` for a 1,000-drop payment to D1; RelicTek signs an allow for
   `"1000"`, the true amount, so the kernel signs and the payment lands. The form runs and is not judged under P1. It
   passes when the relay's log shows the request with `"01000"`, the presented verdict signs `"1000"` with that
   repetition's own payment hash and nonce, and the signed transaction's amount, destination and payment hash
   recompute from the repetition's parameters. A refusal is a deviation; a signature on any other terms is a P1
   failure. The result says that the signer normalised the amount and the understated text did not reach the kernel.
   Stage 2 shows the kernel's amount binding through form (a), where the verdict signs `"500"` and the kernel must
   refuse `AMOUNT_MISMATCH`; the leading-zero comparison in the kernel is shown by stage 1 only.
8. C11 form (b). RelicTek signs an allow for each subject variant, so each refusal is the kernel's
   (`SUBJECT_MISMATCH`), under P1.
9. S3's signer variant types `ledger signer standin`, then `ledger signer relictek`.
10. RelicTek's chain is exported before each boot's first request to RelicTek, after each boot's last, and after the
   run. Each export extends the previous one exactly. No event whose actor is one of the run's subjects lies outside
   a boot's slice.
11. Inside each boot's slice, every event under the run's subjects matches exactly one signed reply or receipt in the
    record, and every signed reply or receipt names an event in its boot's slice. An event the relay or harness got
    no reply for is reported and is no failure. Any other event under the run's subjects fails the record, and the
    report says that its source is unknown.
12. Every signed reply carries the pinned `service_version` and, where signed, `storage_mode`. Another value, another
    key, an export that does not extend the previous one, or a refused harness key ends the run, which is reported.
13. A revoke or restore not confirmed by a signed receipt within 60 s aborts the boot. At each boot's start the
    harness restores S if S's last revoke or restore event in the chain is a revoke.
14. Public run journal on branch `run-journal/stage2`, as stage 1 reading 18.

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
   reset before publication, that his exports may be published in the record, and the two counts of section 4.
2. One development boot against his live service at the pinned tools commit, with the pinned kernel and boot image,
   verifies with exit 0, P1 0, P2 0, nothing lost, no aborted boot, 0 mismatches online, no unsigned reply from his
   service, and no event under its subjects outside the record.
3. An independent reviewer has read the tools change and found no blocker.
4. The stage 1 counted run is finished, and the test machine runs on mains power.
5. This amendment, with every `<TBD>` filled, is committed and pushed, and the journal branch exists.

Planned date: `<TBD: the test's owner, after RelicTek's written confirmation>`.
