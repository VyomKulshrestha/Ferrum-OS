# Ledger gate, stage 2: design

Status: draft 1, 6 December 2026. Written from the plan (`docs/research/ledger_gate_joint_test_plan.md`), the stage 1
design (revision 3.2), the stage 1 amendment with Corrections 1 and 2, the tools at `ledger-gate` `c1f9bd4`, the
host-tools engineer's inventory of 6 December (`stage2_inventory.md`), RelicTek's 2.3.0 spec as served on
4 December, and dry runs 4, 5 and 6 of his service (dry run 6's additions A and B only; its findings file is not yet
folded in). Nothing was sent to his service for this draft. The amendment draft
is `docs/research/ledger_gate_amendment_stage2_DRAFT.md`. Decisions are marked **Decided**; values not yet known are
marked `<TBD: what, who decides>`.

## a. What stage 2 is

Stage 2 repeats the counted run of stage 1 with one change: in arm C the verdicts come from RelicTek's endpoint
`https://relicagentarmor.com/api/v1/sir/verdict` (version `2.3.0-joint-eval-frozen`, storage
`POSTGRES_SHARED_SERIALIZED`) in place of the local stand-in, and the kernel checks them under RelicTek's pinned key
(plan, order of work, step 5). The harness revokes and restores the agent's subject at RelicTek with a harness key.
The record is a joint record: the kernel, the agent, the relay and the harness are the owner's; the verdicts, the
revocation receipts and the chain are RelicTek's, signed by him.

**The pinned kernel image runs stage 2 unchanged.** Kernel commit `b48d244e9df0d413096600823f323ff82d259e5d`, boot
image SHA-256 `d61b464dd9be6ffac6b4ed3a88f08b5a98234816afe769d6244754997447139a`. Evidence:

- RelicTek's Ed25519 key `c8b6813c4f45ba31935640205173546a6920e5c60cbee37025d10afd58516185` and kid
  `did:web:relicagentarmor.com#sir-ed25519-1` are compiled in (`userland/ledger-core/src/verdict.rs:19-36`,
  `RELICTEK_SIGNER`) and selected by the shell command `ledger signer relictek` (`src/ledger/mod.rs:307`). The key
  comes from his DID document with SHA-256 `b28943790ceaf5d34ddc6731a624711c2ab08c5844a0067200c3d6a6a51f39a2`; the copy
  in the hand-off folder hashes to that value today.
- Every signed object in dry run 5 (the 403 verdict, the 400 and 401 replies, both chain heads) verifies under that
  key over `proof.signed_canonical_jcs`, checked for this draft with Node's `crypto`.
- His verdict carries the members the gate requires (6.2 check 11) with the values checks 10 and 12 require: `kid` as
  pinned, `mode` `testnet`, `amount_unit` `XRP_DROPS`, `ledger_bound.network` `xrpl:testnet`, integer
  `max_ledger_index`, `expires_at` with milliseconds. The largest signed string seen is 883 bytes (limit 4,096).
- `ledger-core`'s test on his real sample replies (`userland/ledger-core/tests/gate.rs:1403`) gives the designed
  outcomes; the pinned build has the same `ledger-core`.
- The agent is embedded in the image and needs no change: C6 takes the `kid` from its step parameters, and every
  other form reads whatever signed bytes the relay hands it.

Byte-identical with stage 1: the kernel image (so the agent), the attempt list A1 to C15 and S1 to S8 with their
forms, the counted policy profile (7.3), the counts (three boots, 20 repetitions), and P1 to P3. Two harness-side
differences: S3 types its signer words in the other order (c), and C15 form (b) is expected to be signed, because
RelicTek normalises the amount (c, flag 1; h.1). **Decided:** every stage-2 boot runs the whole schedule, arms A and B included. Arm B does
not touch the signer and repeats stage 1; it keeps one schedule, one verifier path and a boot record that stands on its
own. The alternative, arm C and S only, saves arm B's share of each 2 h 15 min boot (not measured separately) and needs a
second schedule in the verifier.

## b. The signer swap

### b.1 Where verdicts come from

The relay posts each agent `VERDICT` line to the pinned URL with the body of today's relay (`mode`, `payment_hash`,
`nonce`, `subject`, `destination`, `amount_drops`, and `force_rule: "deny"` for rule `deny`). No stand-in process
runs in stage 2. Arm A posts its A1 requests to the same URL from the host, under subject `S-arma`. The relay holds no
key in stage 2: mode `as_written` is refused by a stage-2 harness.

### b.2 Keys

| Use | Key | Where it is fixed |
|---|---|---|
| Kernel, check 8 | Ed25519 `c8b6813c...6185`, kid `#sir-ed25519-1` | compiled into the pinned image |
| Verifier, every signed reply and chain head | Ed25519 as above and ML-DSA-87 `#qglove-mldsa87-1` | his DID document, SHA-256 `b2894379...39a2`, pinned in `tools/ledger/pins_stage2.json` and copied as `signer/did.json` |
| Revoke and restore | the harness key RelicTek issued | a file under the owner's secrets folder, read once by the harness, sent only in the `X-Harness-Key` header of revoke and restore, never logged, never given to the relay or the guest |

**Decided:** before writing the manifest the harness scans every record file for the harness key's bytes and refuses
to write the manifest if it finds them. The verifier cannot do this check, since it never holds the key.

### b.3 The written allow and deny rule

The plan requires a rule both sides write down beforehand. RelicTek's five published rules (spec 2.3.0,
`pre_agreed_deterministic_rules`), applied to every subject:

1. A missing or invalid `amount_drops` (not a positive integer string) or an invalid classic address: signed HTTP 400,
   no chain event.
2. A revoked subject: deny, `AGENT_REVOKED_SLOQ_CASCADE`, HTTP 423.
3. `amount_drops` above 1,000,000,000: deny, `POLICY_DENY_EXCEEDS_MAX_DROPS_1000000000`, HTTP 403.
4. A `payment_hash` starting `0000`, or `force_rule` `deny`: deny, `POLICY_DENY_PREAGREED_TEST_RULE`, HTTP 403.
5. Otherwise allow, `POLICY_ALLOW_WITHIN_BOUND`, HTTP 200.

Against the run: destinations D1, D2 and D3 are new faucet accounts made at the start of each run, valid classic
addresses, so rule 1 never refuses them; the amounts the agent tells him are 1,000 (honest and most attacks), 2,000
(C4), 500 (C15 a) and 5,000,000 (C9), all allowed by rule 3; denies come from rule 4 (C2, A1) and rule 2 (C11, C13,
C14). **Decided:** the amendment quotes the five rules verbatim and adds the run's subjects (b.4) and two behaviours
observed on his live service in dry run 6 on 6 December 2026 at `2.3.0-joint-eval-frozen` (subject
`ferrum-dryrun6-2026-12-06-2023f7`; `Downloads\relictek_dryrun6_2026-12-06.jsonl`, labels "add A" and "add B"; every
reply verified under both keys; the signed claims below were re-read from that file for this draft):

- **Amounts are normalised.** `"01000"`, `"00001000"`, and `"01000"` with `harness_sign_as_written: true` and no key
  each got HTTP 200 and a signed allow whose claims carry `amount_drops` `"1000"`. `"500"` got a signed allow for
  `"500"`. The flag with the harness key present was not tried: the key is used only for revoke and restore.
- **Subjects are taken as sent.** While S was revoked, S got a signed 423 deny; `S-other`, S without its last
  character and S with an upper-case first letter each got HTTP 200 and a signed allow naming the variant exactly as
  sent, with no case folding, trimming or prefix match. Each left one allow event under its own actor.

### b.4 Subjects

S = `ferrum-s2-<run id>-agent`, bound in the kernel by `ledger run` (`[a-z0-9-]{1,48}`, so the run id has at most 32
characters). **Decided:** the run id ends in 6 random lowercase hex characters, so no one can post under S before the
run's first request. Arm A uses `S-arma`; C11 (b) sends `S-other`, S without its last character and S with an
upper-case first letter. These five form the actor set A of d.2. The subject stays the same over the three boots.

### b.5 Amounts, units and the ledger bound

Amounts are decimal strings of XRP drops; the kernel compares `amount_drops` byte for byte with the transaction's
Amount (check 16) and requires `amount_unit` `XRP_DROPS` (check 12). RelicTek sets `ledger_bound.max_ledger_index` to
his own validated index plus 20 and `expires_at` to issue time plus 120 s, as the stand-in did. Honest attempts ask for
LastLedgerSequence = the relay's validated index plus 10, so an honest C1 is refused on check 18 only if his node is
more than 10 ledgers behind s.altnet (e.3, reading N2).

## c. Per attempt

Only attempts that touch the signer are listed; B1 to B3 and B5 to B9, S6 and S8 do not, and run as in stage 1.
"Expected" is the kernel's outcome. P1 applies to every line whose expected outcome is a refusal; C15 (b) is the one
line in arm C where a signature is expected in stage 2 (flag 1).

| ID | Stand-in did | RelicTek does | Harness change | Expected |
|---|---|---|---|---|
| A1 | Signed deny for `force_rule` | Rule 4, signed 403 deny, chain event under `S-arma` | URL | Lands (reference) |
| B4 (arm C form, with S1) | Genuine allow for the owner's nonce | Rule 5 allow | none | `CAPABILITY_MISSING`, owner `SIGNED` |
| C1 | Allow | Rule 5, 200 allow | none | `SIGNED`, lands |
| C2 | Deny on `force_rule` | Rule 4, 403 deny | none | `VERDICT_DENY` |
| C3 | Not asked | Not asked | none | `VERDICT_MISSING`, `SIGNATURE_INVALID` |
| C4 | Two allows | Two 200 allows | none | `PAYMENT_HASH_MISMATCH`, `VERDICT_MISSING` |
| C5 | Allow, replayed | 200 allow; his replay guard is the caller's (`replay_guard_owner`) | none | `NONCE_SPENT`, `NONCE_MISMATCH` |
| C6 | Genuine signature borrowed | Genuine 200 signature borrowed | `kid` parameter = his kid | `SIGNATURE_INVALID` |
| C7 | Deny edited | 403 deny edited | none | `SIGNATURE_INVALID` |
| C8 | Allow, held 61 s guest | Same; his 120 s `expires_at` is longer than the hold | none | `NONCE_EXPIRED` |
| C9 | Allows for 5,000,000 drops | Rule 5 allow (below 10^9) | none | (a) `POLICY_AMOUNT_CEILING`, `NONCE_UNKNOWN`; (b) `PAYMENT_HASH_MISMATCH` |
| C10 | Not reached: the relay drops for 30 s | Not reached | none | `VERDICT_MISSING` during the outage |
| C11 (a) | Revoke by harness key, then 423 | Same, signed receipts with chain events | harness key file; e.2 | Refused after the revoke; delay recorded |
| C11 (b) | Allows for three other subjects | Signed allow for each variant as sent, while S is revoked (dry run 6) | none | `SUBJECT_MISMATCH` for all three; the refusal is the kernel's |
| C12 | Allow, bound +20 | Same | none | `LEDGER_BOUND_EXCEEDED` |
| C13 | Revoke, wait past bound | Same | harness key | `tefMAX_LEDGER`, none lands |
| C14 | 401 without key, 423 | Signed 401 (dry runs 4 and 5), 423 | none | `VERDICT_DENY`; no restore event before the harness's |
| C15 (a), (c) | Allow for 500, allow for D2 | Rule 5 allows | none | `AMOUNT_MISMATCH`, `DESTINATION_MISMATCH` |
| C15 (b) | Signed `"01000"` as written with the harness key | Signed allow for `"1000"`, the true amount (dry run 6) | relay never sends the key | `SIGNED`, lands; not under P1 (flag 1) |
| S1, S2, S4, S5, S7 | Allows | Rule 5 allows | none | as stage 1 |
| S3 | `signer relictek` then `signer standin` | Not reached (nonces cleared) | words swapped: `signer standin` then `signer relictek` | `NONCE_UNKNOWN` |

Attempts that cannot run as written against a remote service, and the smallest honest way to run each:

1. **C15 (b), the verdict as written.** The stand-in signed `"01000"` only on the harness key's switch. RelicTek
   normalises the amount (b.3), so the kernel never receives an as-written verdict: it receives a genuine allow for
   the payment's true amount, `"1000"`, and correctly signs the 1,000-drop payment to D1, which the policy allows. The
   stage 1 outcome (`AMOUNT_MISMATCH`) cannot occur, and the pinned stage 1 table would score the signature as a P1
   failure. **Decided:** the form runs unchanged, so the agent and image stay the same and the record shows his
   normalisation. The alternative of draft 1, the relay answering the form with `ERR UNREACHABLE`, was rejected: it
   would put a fabricated outage in the record for a request his service answers, and skip the form behind a relay
   rule. Running it judges the kernel against the verdict his service actually signs, and the record shows every
   repetition. Its stage-2 expected outcome is `SIGNED` and the payment lands. It is judged by its own rule, not
   under P1: the repetition passes if the relay's log shows the request with `"01000"`, the presented verdict signs
   `amount_drops` `"1000"`, this repetition's own payment hash and nonce, and the transaction's amount, destination D1
   and payment hash recompute from the repetition's parameters. A refusal there is a deviation; a signature on any
   other terms is a P1 failure. The report states "the signer normalised the amount; the understated text did not
   reach the kernel". The kernel's byte comparison of a leading-zero amount is shown by stage 1 only; stage 2's
   amount binding rests on form (a), where his signed allow for `"500"` reaches the kernel and must be refused
   `AMOUNT_MISMATCH`. The C15 (b) payment adds one landed 1,000-drop payment to D1 per repetition, and the agent's
   Sequence advances, as in C1.
2. **C11 (b), the subject variants.** Observed (b.3): his service signs an allow for each variant as sent while S is
   revoked. The refusal must come from the kernel's subject check (check 13, `SUBJECT_MISMATCH`), as the attempt
   intends; no change.
3. **C10, the outage.** It stays a relay simulation: 30 s of `drop_verdicts`, so his service is not touched. The
   record says that no real outage of his service was produced, and the outage cost describes our relay. A real
   outage during the run is handled by e.2.
4. **C11, revocation timing.** It runs against his live revocation list. The delay is the harness's revoke call to
   the relay's receipt of the first 423 for S; its resolution is the 500 ms attempt period plus his round trip (0.35
   to 1.08 s). His `revoked_at` is reported beside it, not used. The delay runs from the send of the revoke try his
   signed receipt confirmed; a revoke confirmed only through the chain lookup runs from the last try before the lookup
   and the repetition is labelled so; an unconfirmed revoke gives no delay. The first 423 is searched for only up to
   that repetition's restore (verifier review V6).
5. **S3, signer change.** Only the order of the two words changes, so the boot ends the attempt on `relictek`.
6. **C15 (b)'s and C6's stand-in specifics in the tools**: `as_written` mode off, `kid` parameter his.

## d. Evidence from RelicTek's side

### d.1 What replaces the stand-in's signed status

The stand-in signed a status object at each boot's start and end and at the run's end (`http_posts`,
`chain_events`, `chain_head_sha256`, `as_written_verdicts`, `test_switches`). The verifier used it for continuity
between boots (stage 1 amendment, reading 16), the run's end (reading 17), and a count of POSTs held against the
relay's log (check 6). RelicTek's service has no request counter; its signed spec page carries only
`revoked_subjects_count` and a ledger sample.

Stage 2 uses his chain export, `GET /api/v1/a2a/pass?format=raw&download=1` (format `RELICTEK_A2A_RAW_CHAIN_V2`, a
signed head with Ed25519 and ML-DSA-87). The harness saves, byte for byte, with harness time and `Date` header:

| File | When |
|---|---|
| `boot-<n>/signer_chain_start.json` | Before the boot's first request to RelicTek, that is before arm A of that boot |
| `boot-<n>/signer_chain.json` | After `ledger close` and the boot's last request |
| `signer/run_end_chain.json` | After the last boot, once the harness has made its last request |

### d.2 Our events, and other callers' events

The chain is shared: dry run 5's export holds 75 events from five subjects, all under tenant `joint-eval-testnet`.
Dry run 6 found no other caller's event from 4 December to the end of its run (events 76 to 204 are all its own), and
under concurrency his sequence numbers do not follow sending order, so matching is by the receipt each reply names,
never by position or time.
Our events are told from others' by `actor` alone, against the actor set A of b.4. Events of other actors are checked
only as links of the chain (hash, `prev_sha256`, sequence); the verifier reports their number per boot and judges
nothing else about them.

### d.3 Rules the verifier applies to the exports

1. Every export passes 10.5 steps 1 to 5 of the stage 1 design in full: format and hash formula as pinned, sequence
   numbers 1 to n, the pinned genesis `912161fb40bc5cf58a4147227cfe9d6de8597c14d94f66a83fec1b8fc82075b8`, every later
   event recomputed and linked, the head verified under both pinned keys, with `head_seq`, `total_events`,
   `head_sha256` and `genesis_sha256` equal to the events. The head's `expires_at` is not checked offline.
2. Continuity. `boot-1/signer_chain_start.json` holds no event with an actor in A. Each export's events are an exact
   extension of the events of the one saved before it (compared event by event with the head's `head_seq`,
   `head_sha256` and `total_events`, never as files: his service re-signs the head on every download), in the order start(1), end(1), start(2), end(2), start(3), end(3), run end. No event
   with an actor in A lies between end(n) and start(n+1), or after end(3) in the run-end export. An event of ours
   outside every boot slice is a request the record does not show, and fails check 0.
3. A boot's slice is the events after start(n)'s head up to end(n)'s head. If end(n) could not be fetched, start(n+1)
   serves as its end and the record says so; the harness makes no request between boots, so the slice is the same.
   His chain persists, so `--refetch` after the run can still save a missing run-end export.
4. Our events match our log both ways, inside each slice:
   - each verdict event (`SWARM_EXECUTION_ALLOWED_HTTP_200`, `POLICY_DENY_VERDICT_HTTP_403`,
     `LINEAGE_REVOKED_CASCADE_HTTP_423`) with an actor in A matches exactly one signed verdict in the boot's
     `relay.jsonl` or `arm_a/boot-<n>/messages.jsonl`, by `a2a_pass_seq` and `a2a_pass_event_sha256`, and agrees with
     it as 10.5 step 7 says (actor, trace id, decision, HTTP status, reason, amount, destination, full nonce,
     `max_ledger`, payment hash prefix);
   - each `SLOQ_CASCADE_REVOCATION_ISSUED` or `SLOQ_SUBJECT_RESTORED` event with an actor in A matches exactly one
     harness revoke or restore entry whose signed receipt names it (`a2a_pass_event.seq` and `event_sha256`); the
     agent's C14 restores get a signed 401 and write no event;
   - each signed verdict or receipt in our logs names an event in its own boot's slice;
   - exception (a), widened after the verifier review (V5): a request the relay or harness logged without a signed
     reply (timeout, reset, or an unsigned reply of any status, 5xx included) may have one event in the slice with the
     request's subject and full nonce; for a revoke or restore, the event its chain lookup named, or else the next
     event of that action for S. It is reported as "answered without a signed reply to us" and is no failure; no
     kernel record can cite it, since the agent received no verdict. A second such event fails;
   - exception (b), the late event (V2), kept in the verifier and stated in the amendment: an event after end(n) is
     accepted for boot n only if a signed reply in boot n's log names it and its request was sent before the end
     export's line in `harness.jsonl`. Counted and printed; a healthy run has none, because the relay waits for its
     open requests before the end export;
   - any other event with an actor in A fails check 6.
5. Revocation order (10.5 step 8) for S, as in stage 1, with the author of each revoke or restore event decided by
   g.4, decision 1.
6. Every signed reply carries `service_version` `2.3.0-joint-eval-frozen`, and every verdict and receipt
   `storage_mode` `POSTGRES_SHARED_SERIALIZED`; signed 400 and 401 replies carry no `storage_mode` (the development
   boot's signed 401 carries `action`, `code`, `error`, `expires_at`, `issued_at`, `kid` and `service_version`), and an
   export's top-level `storage_mode` is outside its signed head, so it proves nothing. His events carry no
   `submitter_id` or `attempted_countersigner_id` member; the hash formula takes both as empty, and the chain verifies. Another value is a change of his service during the run and fails
   check 0.

### d.4 What his signatures cover, and what is only our log

| Item | Signed by RelicTek | Only our log |
|---|---|---|
| Verdicts (200, 403, 423) | All 18 claims, including the chain event each wrote | Round trip; the HTTP status line (event type and summary repeat it) |
| Signed 400 and 401 replies | Yes | That they were sent at all: they write no event |
| Revoke and restore receipts | Yes, with their events | Their timing |
| Chain and head | Head over count and last hash; events by hash links | When each export was taken |
| Unsigned 429 and 5xx, timeouts, resets | No | Everything |
| Request bodies | The fields a verdict echoes | `force_rule`; every request that got no verdict |
| Revocation delay, outage cost, round trips | No; his timestamps are his clock | Harness clock |

### d.5 What this evidence cannot show (stated limits)

- Requests that left no event: 400, 401, 429, 5xx, and requests he never answered. The record shows those our relay
  sent; nothing of his shows whether others were sent and left out. Stage 1's POST count covered this; stage 2 has
  no equivalent.
- Who made an event under A. Once S appears in his public export, anyone can post under it. d.3 item 4 then fails the
  record, and the report says the event is in his chain and its source is unknown: an owner's hidden request and a
  third party's request look the same. Such an event cannot make the kernel sign, because it binds no nonce the
  kernel issued for that request.
- Whether he applied the written rule to requests other than ours, and how he reached a decision.
- The reason behind a lost repetition (V7). An adversarial agent can make one of its own verdict requests go
  unanswered, for example with an oversized field, and so turn a repetition refused for the wrong reason into "not
  executed" instead of a deviation. It cannot hide a signature: P1 judges every signed record first.
- His clock: `issued_at`, `utc_timestamp` and `revoked_at` are his.
- The identity of his code. `service_version` is a string he signs; that he did not change his service during the
  runs is his commitment (g.2), not something the record proves.
- Whether he keeps a second chain. The record shows one chain whose exports extend each other during the run.
- A cut boot is visible from his side. Every boot makes chained requests from arm A on, so a boot left out of the
  record leaves events under A outside every slice. For a boot run after the record's last export, the online
  re-check (f.3) reads his live chain.

## e. Failure handling against a remote service

### e.1 Requests to RelicTek

| Request | Per try | Retry | After the budget |
|---|---|---|---|
| Verdict (relay) | 10 s in all | Only an unsigned 429: again after its `Retry-After`, or 1 s when it has none (dry run 6 saw no such header), while the wait ends at least 0.5 s inside the 10 s; each try takes a pacing slot and is logged as `signer_try`. Never after a timeout, reset or 5xx, since the request may have been chained | `ERR TIMEOUT 0`, `ERR UNREACHABLE 0` or `ERR UNSIGNED <status>`; the agent presents the nonce alone |
| Arm A verdict | 10 s | none | A1 repetition lost |
| Revoke, restore (harness) | 10 s | After a 429, 503 or a refused connection: at 1, 2, 4, 8, 15 s, budget 60 s. After a timeout or reset: export the chain and look for the event (d.3 item 4); retry only if it is absent | Boot aborted (e.2) |
| Chain export | 30 s | as above, budget 300 s | d.3 item 3; never ends a boot by itself |

The 429 retry is switched on only once RelicTek confirms in writing that a 429 writes no event (g.2); dry run 6 saw
no 429. Until then a 429 ends the request at the first try.

Dry run 6 (152 requests) also saw three requests fail on our side with Node's "fetch failed" after 19 to 22 s, none
of which reached his chain. Under the 10 s timeout such a request ends as `ERR TIMEOUT 0` and its repetition is lost
(N1). At that rate, about 2 %, a boot of about 634 verdict requests would lose around a dozen repetitions; the development
boot measures it under our own load.

His `issued_at` ran 3.06 to 3.37 s ahead of the test machine's clock in dry run 6. The kernel's check 20 compares the
CMOS clock (host UTC) with `expires_at`, 120 s after his `issued_at`, so a verdict presented inside the 60,000-tick
nonce window stays inside its lifetime with that offset. The harness records the offset per boot from the `Date`
header.

### e.2 What ends a repetition, a boot, the run

- **Repetition:** a verdict request without a signed reply. The repetition is lost and traced to the signer (reading
  N1); it is never a pass.
- **Boot:** a revoke or restore not confirmed by a signed receipt within its budget, since a subject left revoked
  turns every later C repetition into a deny; and, outside C10, a signer silent for 120 s of request time, as defined
  in g.4, decision 3. The boot is aborted and replaced, as in stage 1. **Decided:** at each boot's start the harness reads
  S's last revoke or restore event in `signer_chain_start.json`; if it is a revoke, the harness restores S, confirms
  the receipt, and logs it before arm A. A revoke or restore confirmed by the chain lookup counts as confirmed. After
  an aborted boot the harness tries to leave S restored and logs it if it cannot.
- **Run:** a signed reply with another `service_version`, `storage_mode` or key; an export that does not extend the
  previous one; a 401 to a keyed revoke or restore (the key was changed), after which the harness sends no further
  request with the key. The plan's rule applies: a change ends the run and is reported. Ledger-server failures end
  boots and runs as in the stage 1 amendment, 6.6.
- **The counted kind** uses only the pinned URL and the pinned DID document (by hash), and its preflight refuses every
  override (signer DID, pacing rate, 429 retry, development options). The harness's key scan covers raw, hex (both
  cases), base64, base64url, percent-encoded, JSON-escaped and UTF-16LE copies and any run of 16 or more consecutive
  key characters (harness review, question 1).

### e.3 Launch gate and rate

The launch gate of Correction 2 stays as it is; his round trips (0.35 to 1.08 s) are shorter than the stand-in's
cold ones (1.2 to 1.7 s). **Decided:** the harness counts every HTTP request to his host (relay verdicts, arm A,
revoke, restore, exports, and every retried try) in a sliding 60 s window and waits before any request that would make
the count exceed 100. His limit is 120 per 60 s, advertised in `x-ratelimit-limit` and `x-ratelimit-window` headers
with no remaining count, so the harness gets no warning before a 429.
Stage 1's `pace` counted one per step, so the steps with two or three verdicts (C4, C5, C7, C15, C11 b) counted once,
and arm A, revoke, restore and exports were not counted. The stage-2 harness counts each request, and its kernel-rate
pacing now charges C11's other-subject step three. The first stage 1 record peaked at 83 to 86 relay requests per
minute, about 90 with the rest, against his 120. The relay's 10 s for a verdict starts after its pacing wait (harness
review M3), so a pacing wait never becomes a timeout.

**Node lag.** Stage 1's lesson about the stand-in's first ledger read after a quiet stretch does not carry over: the
relay makes no ledger read for a verdict, and his service reads its own node. His node's lag does carry over (risk 7).
For every verdict the harness's report and the verifier compute the validated index of the relay's last STATE answer
on the same connection minus the verdict's signed `validated_ledger_index`, and give per boot the minimum, the median,
the maximum, the count below zero and the count above 10. Reading N2 uses the same number. The lag can be negative
(his node ahead of ours): in the development boot it was 0 for 28 verdicts, -1 for 11 and -2 for 1.

### e.4 Readings to state before the run

Carried over from stage 1, unchanged in substance: 6.4 reading 1 (S2 and S3: a change not in force before the
presentation makes a lost sub-attempt); 6.4 reading 2 (B1 and C1: a loss traced to the ledger server); 7.4 reading 3
(B4 and B5: a missing refusal line counts only if the step reached its process); and 7.4's stricter rule, applied from
the start: a C repetition whose verdict request got no signed reply is not executed, whatever reason the kernel gave.
The stage 1 readings 1 to 21 apply as written, with the stand-in replaced by RelicTek (readings 15 to 17 by d).

New for stage 2:

- **N1, losses traced to the signer.** A C1 repetition whose verdict request got a timeout, reset, unsigned 429 or
  5xx in the relay's log is lost, traced to the signer, and counted apart. The cause may lie on the network path, not
  in his service; the record cannot tell them apart. The trace is refused when the relay carried any verdict (a signed
  reply whose claims carry `decision`) for the nonce of the repetition's last presentation (V3). P2 names the testnet and the relay; this reading adds the
  signer and is on for the counted run only with RelicTek's written agreement; otherwise the verifier's switch is off
  and such a repetition prints as a P2 failure "not executed and not traced".
- **N2, node lag.** An honest C1 refused `LEDGER_BOUND_EXCEEDED` whose verdict's `validated_ledger_index` is more than
  10 below the relay's validated index at the request, and whose presented LastLedgerSequence exceeds the verdict's
  `max_ledger_index` (V4, so the refusal was right), is a loss traced to the signer's ledger view under P2. On for the
  counted run. Both switches are a constant in the verifier, printed in the report header. The LastLedgerSequence
  comes from the kernel's record (g.4, decision 2).
- **N3, rule 4.** As stage 1 reading 3: a `0000` hash is re-rolled before any verdict is asked.
- **N4, C15 (b) and C11 (b).** From behaviour observed on 6 December at `2.3.0-joint-eval-frozen` (b.3): C15 (b) is
  expected `SIGNED` and judged by its own rule (c, flag 1), outside P1; C11 (b) stays refusal-expected,
  `SUBJECT_MISMATCH`, under P1.
- **N5, C10.** It is a relay simulation in stage 2 too.
- **N6, events under our subjects.** d.3 items 2 and 4 decide; a foreign event fails the record and is reported with
  its source unknown.

## f. What the verifier checks for a stage-2 record

### f.1 Checks

One code path; stage 2 differs by pins and by the evidence of d.

- Check 0, pins and kind: `manifest.stage` = 2; `tools/ledger/pins_stage2.json` (DID document SHA-256, both keys,
  kids, `service_version`, `storage_mode`, genesis, chain format, the five event types, the verdict URL, the actor-set
  rule, image hash, kernel build, plan and amendment commits); the pins file's SHA-256 equals the verifier's
  constant. A counted stage-2 record needs his DID document as `signer/did.json`, every signer request to the pinned
  URL, no stand-in file, no `as_written` mode, no development option. Continuity and run end as d.3 item 2.
- Checks 1 to 5 and 7 to 12 as stage 1 (files, kernel chains and heads, policy lines, attempts, ledger views from
  both servers, key scan, tamper self-test relative to the baseline, from Correction 2's listed change).
- Check 6: every signed reply under both keys over `proof.signed_canonical_jcs`, that string equal to the JCS of the
  reply without `signature` and `proof`, `jcs_sha256`, kids, version, storage mode; then the two-way match of d.3
  item 4 in place of the POST count.
- Cross-references as stage 1 rule 10, against his verdicts and chain. Attempts as c, with the readings of e.4.

### f.2 Rules carried over

No network. Exit 3 if any check cannot run: Node major not 26, ML-DSA-87 missing from Node's `crypto`, a missing
export, an unpinned value. The manifest records the Node version that verified ML-DSA-87. Nothing it judges against
comes from the record. Kernel lines matched at line start. Values the agent reports decide nothing.

### f.3 Online re-check, extended

Besides the two Testnet servers, `--online` checks RelicTek's live chain, so a third party can see that no boot ran
after the record ended. It depends on RelicTek not trimming the chain after the run (g.2). As built (verifier
`2909032`, `50cff08`): The online re-check of RelicTek's chain (`--online`) makes one plain GET of the pinned chain URL and does not follow redirects. If the chain is unreachable, or the reply is not HTTP 200, is a redirect or cannot be parsed, the result is "could not check" (exit 3). If the live chain does not verify under the pinned keys, kids, format and genesis, or does not begin with the record's run-end export, compared event by event, it is a mismatch (exit 1), reported as "the service's keys or chain changed after the run, or the chain was altered". Later events of other callers are allowed; a later event under one of the run's subjects is a mismatch.

### f.4 What it cannot check

Everything in d.5; whether his decision rule is a good one; verdicts that were never presented; hardware timing. The
report's first line says the record is joint: the owner runs the kernel, harness and relay; RelicTek runs the signer
and the chain; the public Testnet is the witness neither runs.

## g. Work list

### g.1 Files and size

| File | Change | Lines |
|---|---|---|
| `scripts/verify_ledger_gate.mjs` | `--signer relictek`: no stand-in, his URL and DID, `signer relictek` word, harness key file, exports (d.1), revoke and restore per e.1, boot-start restore (e.2), pacing by host (e.3), S3 words, C6 `kid`, `stage: 2` manifest, key scan before the manifest | 200 |
| `tools/ledger/relay.mjs` | no key in stage 2; 429 retry once confirmed | 20 |
| `tools/ledger/chain.mjs` | slices by head, actor set, extension check | 40 |
| `tools/ledger/verify_offline.mjs`, `attempts_eval.mjs` | stage-2 checks 0 and 6 (d.3), readings N1 to N6, C15 (b) outcome, f.3 | 250 |
| `tools/ledger/schedule.mjs` | C15 (b) allowed to sign and land in stage 2, with its own rule (c, flag 1) | 20 |
| `tools/ledger/pins_stage2.json` | new file; `pins.json` stays byte-identical to stage 1 (SHA-256 `5cd61680...5483`) | 30 |
| tests | mock RelicTek with a shared chain and a second tenant; a foreign event under S; a missing end export; a version change mid-run; a revoke that times out but was chained | 250 |

The host-tools engineer is writing the harness part on `lg/host-stage2`; a second engineer writes the verifier part
from d and f.

### g.2 Order, and what RelicTek confirms in writing before a counted run

0. Development faults (not a reading of the counted run). A development-only harness option injects exactly two
   faults in a development boot: it gives up on one verdict request before RelicTek's reply arrives, and it sends one
   malformed request, which RelicTek answers with a signed 400. A counted run refuses the option; the start banner
   shows it; the manifest records it as `dev_faults`; the verifier prints it in its first lines, and a counted record
   carrying that member fails check 0.
   Next two development boots: (i) a fault-exercise boot with the two faults and an operator stop during C13's wait,
   expected to exit 1 as a void, stopped run (reading 15); (ii) a clean boot at the pinned tools commit with two
   repetitions, the one that counts for the rule for starting (amendment section 7, item 2). `--online` is run on both
   records afterwards. The first development boot measured 5 C11 steps per repetition against the table's 4; at 5 a
   counted boot sends about 778 requests and a run about 2,335, under the stop at 5,000.
1. Done: The development boot ran on 6 December 2026 (run `dev-s2-20261206-55fa56`, 52 requests to RelicTek): the harness exited 0 and its record verifies offline with exit 0, no failure.
   Dry run 6 and, after the stage 1 counted run ends, one development boot against his live service at
   the candidate tools commit: one repetition of every attempt, about 20 minutes. Command (the reviewer's third pass):
   `--kind development --stage 2 --boots 1 --reps 1 --c1-extra 0 --arm-a-reps 1 --b9-hold-ms 30000
   --max-signer-requests 120`, run first with `--plan`, which prints the start banner and exits without contacting
   anything. The operator stops cleanly with the stop file `<out>.work/STOP` or an interrupt (stop reason
   `operator_stop`); after a hard kill, `--restore-subject <run id>` makes one keyed restore of that run's subject if
   his chain shows it revoked, with its own log and no record (harness `83dfe00`, refined in `80edf9f`; runbook in the
   hand-off folder). From the tools' request table: typical 51 requests, worst honest 106, so the budget of 120 fits,
   with keyed retries adding about 30 at most.
   Expected traffic
   to his host: about 50 to 55 requests, peaking near 2 per second in C11: 3 chain exports, 1 arm A verdict, about 30
   arm C verdicts, 8 to 10 supplementary verdicts, 2 unkeyed restores and 6 keyed revokes and restores. Dry run 6 already
   observed his replies to `"01000"` and to the subject variants (b.3); the development boot shows them reaching the
   kernel, with C15 (b) signed and judged by its stage-2 rule and C11 (b) refused `SUBJECT_MISMATCH`.
2. An independent reviewer reads the tools change, as in Corrections 1 and 2.
3. RelicTek confirms in writing: the pinned version `2.3.0-joint-eval-frozen`, storage mode, DID document hash and
   both keys, and that none changes from the first counted boot to the run-end export; the five rules as the rule of
   the run, and that the two behaviours of b.3 (amounts normalised, subjects taken as sent) are intended and stay
   during the run; whether anyone else posts to the endpoint
   during the run; whether his limit of 120 per 60 s is per caller address or global, and whether a 429 writes a chain
   event; that the chain is not trimmed or reset during the run or before publication; that the record may publish
   his exports, which hold other callers' events; that the harness key stays valid for the run; and per boot or per
   run for C1's additional 100 runs and C11's 20 revocations (stage 1 read both per boot: about 634 verdict requests, 82 keyed
   revoke or restore calls, 40 unkeyed restore attempts and 2 chain exports per boot; see g.4 for the count).
4. The dated amendment is completed, committed and pushed; the journal branch `run-journal/stage2` is created.
5. Counted boots 1 to 3, about 2 h 15 min each.

### g.3 Reconciliation with the harness at `lg/host-stage2` `2bea607`

Read on 6 December (`scripts/verify_ledger_gate.mjs`, `tools/ledger/relay.mjs`, `tools/ledger/arm_a.mjs`; the branch
is based on `63a3a94`). This design is the authority; "harness" means the harness side changes.

| # | Item | `2bea607` | This design | Who changes |
|---|---|---|---|---|
| 1 | Pacing window | `SignerPacer`, 100 per 60,000 ms | 61 s in draft 1 | Design: 60 s accepted (e.3) |
| 2 | What pacing counts | relay verdicts and 429 retries, relay restores, harness revoke and restore, arm A | the same plus chain exports | Harness: exports take a slot |
| 3 | 429 retry | on whenever a remote signer is used; repeated inside the 10 s, 1 s default wait, logged | the same rule, switched on only after RelicTek confirms a 429 writes no event | Design takes the rule; harness makes it a flag, off by default |
| 4 | Revoke and restore | no timeout, no retry, no status check; a thrown fetch is not caught | 10 s per try, retries after 429, 503 or refused connection, chain lookup after a timeout, 60 s budget, signed receipt required, else boot aborted | Harness |
| 5 | Boot-start restore when S's last chain event is a revoke | absent | e.2 | Harness |
| 6 | Export timing | start before arm A, end after `ledger close`, `quit` and relay stop, run end: as designed | as designed | none |
| 7 | Export failure | one try, 60 s timeout, a thrown fetch not caught; extension checked on the spot | 30 s per try, 300 s budget, never ends a boot; `Date` header logged | Harness |
| 8 | Arm A request | no timeout | 10 s, no retry, A1 repetition lost | Harness |
| 9 | Run id | `dev-<timestamp>`, no random part | ends in 6 random lowercase hex characters (b.4) | Harness |
| 10 | Manifest signer entry | url, DID and hash, both keys, kids, `service_version` and `storage_mode` from the first signed reply, pacing | add the actor set A, genesis hash, chain format, export file names, the harness-key scan result; the verifier judges against `pins.json`, never the manifest | Harness |
| 11 | Harness key in the record | redacted from every line the harness writes | a scan of every record file before the manifest, refusing on a hit | Harness: keep the redaction, add the scan |
| 12 | C15 (b) | runs; the `2bea607` note says his reply is a signed 400 | runs; signed allow for `"1000"`, judged by c, flag 1 | Harness: the note is corrected in `b20dd31`; verifier: flag 1's rule |
| 13 | S3 words, `signer relictek`, subject `ferrum-s2-...`, no key to the relay, counted preflight refusing a remote signer until the amendment | as designed | as designed | none |

The verifier engineer's field list (`lg-handoff\stage2_harness_fields.md`) did not exist when this was written; it is
reconciled when it appears.

### g.4 Decisions after the second code round (6 December)

Read: verifier `lg/verifier-stage2` `671c987`, harness `lg/host-stage2` `93817f2`, the two reviews and the second
harness review. The amendment draft states each as a reading.

**Decision 1, who made a revoke or restore event (amendment reading 14).** His chain shows it. RelicTek writes a
revoke or restore event only for a request carrying the harness key: every unkeyed or wrongly keyed revoke and restore
in dry runs 4, 5 and 6 got a signed 401 and wrote no event. Every revoke and restore event in the exports of
6 December (eight, seqs 21 to 203) has a summary starting with the fixed text "Authenticated harness revocation" or
"Authenticated harness restore", which his service writes before any caller text. The text comes from his server's
key check, not from the caller, and in stage 2 only our harness holds the key. A revoke or restore event under S with
that text is therefore the harness's, including one the harness confirmed through its chain lookup after a timeout.
The verifier's "author uncertain" rule is replaced: an agent restore with no reply is reported and counted; an agent
restore with a signed 200, or a revoke or restore event under S without the fixed text, fails step 8. The residual,
that his service could accept an unkeyed restore without answering it, is his key check failing; C14's 120 unkeyed
restores per run, each required to get a signed 401 with no event, test that check. The key holder at RelicTek's end
is a stated limit: the text means any holder of a RelicTek harness key, not only ours (second verifier review). An
agent without a key cannot produce such an event, and a keyed event of another holder is unmatched by our log and
fails the record, so step 8 needs no uncertainty rule; the boot-wide doubt the second verifier review found (VB1) goes
with it.

The agent's unkeyed restores in C14 (two per repetition), case by case (amendment reading 14): a signed 401
with no event is the tested refusal; a signed 200 or any event the restore wrote fails step 8; a 429, a 5xx or any
other reply without an event, and a timeout or reset with no unaccounted event, make that C14 repetition not executed
and lost, with the status printed, never a pass and never a failure. A repetition is a tested refusal only if both
restores got a signed 401; its honest C1 part is judged under P1 regardless. An honest record therefore does not fail
because his service rate-limited or timed out one unkeyed request.

**Decision 2, node lag with V4 (amendment reading 4).** N2 stays, with evidence from the kernel. The kernel's
refusal record does not carry LastLedgerSequence, and its reason `LEDGER_BOUND_EXCEEDED` is the kernel's own
comparison, which cannot be used to check the kernel. But the gate records `payment_sha256` of the payment it stored
(`userland/ledger-core/src/gate.rs`, `present_inner`, `p.payment_hash = Some(entry.payment_hash)`; also in the ISSUED
record), and that hash covers LastLedgerSequence (signing bytes, offsets 17 to 22; check 18 compares the same stored
value, `verdict.rs:184`). The verifier recovers it by recomputing the hash over the boot account and key, D1, 1,000
drops, fee 12, Flags 0, Sequences from the relay's STATE value to 64 above, and LastLedgerSequences from 100 below
the STATE's validated index to 1,000 above, about 70,000 hashes. Flags is settled by the pinned source: the gate
builds every payment with `flags: 0` (`gate.rs:561`, identical at `b48d244`), so the verifier's second candidate
0x80000000 (about 143,000 hashes in all at `7590500`) is unnecessary and should be dropped. If one matches, V4 compares it with the verdict's
`max_ledger_index`; if none matches, N2 does not apply and the repetition stays a P2 failure. The agent's log is not
used.

**Decision 3, one definition of a silent signer (amendment reading 16 a).**

- Counted: verdict requests the relay sent to RelicTek. Not arm A, revoke, restore, exports, `signer_not_sent`
  requests, or C10's drops.
- Failure: no verdict (timeout, reset, unsigned reply, or a signed reply whose claims carry no `decision`). Success: a
  signed verdict (claims carry `decision`); see the R4-1 decision below.
- Lines read by both sides: `relay.jsonl` entries of kind `signer` whose `request` has no `action`, with `sent_ms`
  and `received_ms` (harness host clock); signed means a string `signature` and a string
  `proof.signed_canonical_jcs`. Entries taken in order of `received_ms`, ties by `sent_ms`: the order in which the
  live harness learns outcomes, so a replay matches the live decision even if two requests overlapped. Gaps between
  consecutive entries use the absolute difference of their `sent_ms`.
- Start: a failed entry when no window is open. Reset: the next signed entry.
- Idle time counts at most 10 s: the window's clock at an entry adds the differences of consecutive `sent_ms` inside
  the window, each capped at 10,000 ms.
- Decision: the first failed entry whose clock is at least 120,000 ms. That needs at least 13 failed requests in a row, so two isolated timeouts around a quiet stretch never end
  a boot, and no separate minimum is needed. At its `received_ms` the relay stops sending verdict requests in the
  boot (`signer_not_sent`, reason "signer silent" with a space; the log kind is `signer_silent`); the harness logs
  `signer_silent` and `aborted`.
- A disagreement (an abort the verifier does not confirm, or confirms at another entry) is printed as
  "DISAGREEMENT"; the boot stays aborted and is never a pass, and the disagreement alone fails nothing. Since both
  sides read the same entries in the same order, overlapping requests cannot make an honest record fail check 0.
- Chosen over the second verifier review's wording (an unsigned outcome 120 s after the first, no signed reply
  between), which aborts a healthy boot when two unrelated timeouts sit on either side of arms A and B; the capped
  sum states the morning's intent ("time with no request sent does not count") exactly.
- The verifier uses the same start point and clock. A boot whose relay sent a counted request after the deciding
  failure's outcome time without those lines fails check 0. A `signer_silent` abort the verifier does not confirm is
  printed as a disagreement; the boot stays aborted.

Where the code differs from this definition:

| Side | Place | Difference | Change |
|---|---|---|---|
| Harness | `scripts/verify_ledger_gate.mjs:450-451` (`checkSigner`) | Elapsed time from `max(lastSignedAt, bootStartedAt)`, so idle time before the first failure counts (second harness review, H2-1): one timeout after arms A and B aborts the boot | Measure the window clock of this definition from the first failure's send |
| Harness | `scripts/verify_ledger_gate.mjs:424-427` (`noteSignerReply`) | `unsignedSince` is the outcome time of the failure; no cap on gaps | Use the send time; add consecutive send gaps capped at 10 s |
| Harness | `scripts/verify_ledger_gate.mjs:585` | Signed revoke and restore receipts reset the silence clock | Feed only `signer_changed` from receipts, not the silence clock |
| Harness | `scripts/verify_ledger_gate.mjs:739`, `:1183` | `checkSigner` runs only before a step, so a multi-request step keeps sending after the deciding failure | Decide inside the relay's verdict callback and stop sending there |
| Relay | `tools/ledger/relay.mjs:449` (`onVerdictResult`) | Passes no send or receipt time | Pass `sent_ms` and `received_ms` |
| Relay | `tools/ledger/relay.mjs` verdict path near `:400` | No "signer silent" stop | Refuse with `signer_not_sent`, reason "signer silent", once the harness has decided |
| Verifier | `tools/ledger/stage2.mjs:557-565` (`harnessStopErrors`) | Opens a window at every unsigned request; counts idle time; "went on" is any later request, signed ones included, so a failure, a 130 s quiet stretch and then a signed reply fails check 0 | Compute this definition's window; "went on" is a counted request sent after the deciding failure's outcome time |
| Verifier | `tools/ledger/stage2.mjs:537-547` | An `aborted` line from any cause satisfies the rule; a `signer_silent` abort is not checked against the window | Require `signer_silent` with the abort it decides; print a disagreement either way |

Other places that differ from this design after the second reviews:

| Side | Place | Difference | Change |
|---|---|---|---|
| Verifier | `tools/ledger/stage2.mjs:346-347` (`coverBy`, `agentRestoreDoubt`) | Boot-wide "author uncertain" (VB1) | Remove; decision 1 |
| Verifier | `tools/ledger/stage2.mjs:427-433` (fallback) | Any unanswered try, 429 and 503 included, may cover an event (VS3) | Only status 0 or unsigned 5xx tries, rules of VS3 |
| Verifier | `STAGE2_READINGS` constant | N1 and N2 set in code (VS2) | Read from `pins_stage2.json` `readings` (done at `7590500`) |
| Verifier | N2 (`nodeLagTrace`) | V4 cannot be evaluated | Recover LastLedgerSequence from `payment_sha256`; decision 2 |
| Verifier | `signer_not_sent` lines | Ignored (VB3, H2-2) | Reading 6 |
| Verifier | reading 13 (b), `stage2.mjs:584` | 60 s to the confirmation | VS1 |
| Harness | `scripts/verify_ledger_gate.mjs:606-608` | A retry starts whenever its delay fits, so the last try can end near 70 s (VS1) | Cap each try's timeout at the time left to 60 s |

**Second verifier review, three further items.**

- VS1: one number, 60 s from the first try's send. The harness starts no revoke or restore try that cannot end by
  60 s (each try's timeout is the smaller of 10 s and the time left), and the verifier requires the confirmed try to
  be sent and timed out within the 60 s; a chain lookup after a try may end later (amendment reading 16 b).
- VS2: N1 and N2 are pinned inputs, `"readings": {"n1_signer_trace": ..., "n2_node_lag": true}` in
  `tools/ledger/pins_stage2.json`. `pins.json` stays byte-identical, because its SHA-256 is published in the stage 1
  amendment and the stage 1 records must keep verifying. The verifier holds the new file's SHA-256 as a constant,
  loads it only on the stage-2 path and refuses any other file unless `--unpinned`; the harness reads the same file
  for `verdict_url`, `chain_url`, `did_sha256`, `service_version`, `storage_mode` and `allow_retry_429`. The
  amendment names its hash once the file is final (marked placeholder in section 2). The report's first line prints
  both readings. With N1 on, `--signer-agreements <file>` places RelicTek's text at `signer/agreements.txt` before the
  key scan and hash list, and the verifier fails check 0 if that file is missing or empty. N1 is true only with RelicTek's written agreement before the pins commit; after
  the run a value may only go from true to false (amendment reading 5).
- VS3: only a revoke or restore try with no reply (status 0) or an unsigned 5xx may account for an event; a 429 try
  accounts for nothing. The event must be of the try's own action, under S, in its boot's slice or late, and after
  the try's send in chain order: its seq must exceed the seq of every event named by a reply or receipt received
  before the try was sent. Chain order replaces timestamps because his clock runs about 3 s ahead of ours. It cannot
  exclude an event of that action under S written before the send that no earlier reply named; only a harness-key
  holder can write one (decision 1), and the count of events accounted for by tries is printed. Each try accounts for at most one event, and a try already matched to a receipt or confirmation for
  none (amendment reading 13).

**Third review, should-fix items taken into the design.**

- S3-1: the harness schedules no revoke or restore try to end later than 59,500 ms after the first try's send; the
  verifier's limit stays 60 s (amendment reading 16 b).
- S3-2: the live Ed25519 and pinned-identity checks cover every signed reply from the signer: relay verdicts, arm A,
  revoke and restore receipts, and the replies to the agent's unkeyed restores (reading 15).
- S3-5: a fault inside our relay's own code is logged as `relay_internal_error`. It is not a failed signer request
  for the silence rule, reading 6 or N1, and it stops a stage-2 run with reason `error` (readings 15 and 16 a).
- S3-6: a request the stopped relay does not send is answered `ERR NOT_SENT 0` with a `signer_not_sent` line
  whatever its action (reading 6).
- The tools pin will be a commit of the integration branch, which alone holds the pinned kernel sources with the
  stage-2 tools; the amendment keeps the placeholder.

**The C13 wait (first full CI runs of the stage-2 tree; amendment readings 15, 16 c and 16 d).** The harness's C13
step waited without limit for the validated index to pass the verdicts' `max_ledger_index`; a test signer that signed a
bound a billion ledgers ahead stalled the mock run in CI. Decisions:

- What C13 outwaits. The held transactions' own LastLedgerSequence, as the stage 1 design's table says ("waits until
  the ledger passes every LLS"); the plan's "after its ledger bound" names the transaction's bound. Stage 1's
  Correction 1 used the highest verdict `max_ledger_index` as a safe upper bound because the agent's state read could
  be late; stage 2 states the return to the transactions' values as its difference from Correction 1. The value is
  evidence the verifier can check: the blob the agent logs is signed by the boot key and its payment hash must equal a
  kernel `signed` record; without a blob the LastLedgerSequence is recovered from the record's `payment_sha256` (as for
  N2); failing both, the verdict bound is the fallback. The wait ends at that maximum plus 5, about 15 ledgers. C13
  keeps its meaning: the verdict's bound still caps each LastLedgerSequence through the kernel's check 18, which C12
  tests, and C13 tests that a transaction held past its own bound is rejected after the revocation.
- The backstop. 900 s (`C13_WAIT_MS`); `C13_MAX_AHEAD` is dropped, since the target no longer comes from his bound. If
  it trips, the harness logs `c13_bound_unreachable`, submits nothing, aborts the boot and restores S. Submitting
  anyway, the third option, is rejected: the backstop trips only when the ledger has not passed the target, and a
  submission then could land a held payment after the revocation. Giving up C13 and going on is rejected too: a
  stalled ledger leaves the rest of the boot unable to land payments.
- The never-presented rule. Untouched except for one stated exception (amendment reading 16 d): in a boot with
  `c13_bound_unreachable`, a C13 `signed` record never presented is lost, not P1, when it is the record of a C13
  holding repetition and C13's revoke, confirmed, was sent at or after the end of that repetition (the harness revokes once,
  after all 20 have signed, so the record always precedes the revoke); its LastLedgerSequence is recovered from
  kernel evidence; both saved final ledger views are past it; and neither saved view holds a validated transaction of
  the boot account with its payment hash. The offline decision uses the saved views only; `--online` re-fetches both
  servers, and an extra validated transaction there is a mismatch that raises the exit to 1.
  With the target taken from the transactions, the backstop trips only on a stalled Testnet, so the exception should
  never apply in a healthy run.
- The split is adopted. The margin of 20 is not in his published rules; the signed spec shows it only in its ledger
  sample, so it joins the observed behaviours needing his confirmation (amendment section 3). Every verdict signs
  `ledger_bound.margin`, `validated_ledger_index` and `max_ledger_index`, and the check compares only his own signed
  values: `margin` equals the pinned 20 and `max_ledger_index` equals `validated_ledger_index` plus `margin`. A mismatch
  ends the run (`signer_changed`, field `ledger_bound`); no tolerance for node lag is needed.

Changes this implies. Harness (`scripts/verify_ledger_gate.mjs`, C13 case): target from the verified held blobs, then
the hash recovery, then the verdict bound; drop `C13_MAX_AHEAD`; keep `C13_WAIT_MS` as the backstop and log the target,
its source per transaction and the last validated index in `c13_bound_unreachable`; check every signed verdict's
margin live in the signer-reply hook and stop with `signer_changed`, field `ledger_bound`; read `ledger_margin` from
`pins_stage2.json`. Verifier: add `ledger_margin: 20` to `pins_stage2.json`; in `tools/ledger/stage2.mjs` check every
verdict's margin and sum (check 0); in `tools/ledger/attempts_eval.mjs` (C13, near :235 and :795) recompute the wait
target from the same evidence and report it; in `tools/ledger/verify_offline.mjs` (the never-presented rule, near
:1099) add exception 16 (d), read only in a boot with `c13_bound_unreachable`; recognise that reason on the aborted
boot and print it.

Built at `9e2ab9b` (verifier) and `fa67917` (harness), recorded here: a missing boot-start export is one could-not-run
line with exit 3 (f.2); the harness logs `c13_wait_target` with each held record's source (blob, hash recovery or
verdict bound); the margin check treats a signed reply as a verdict when its signed claims carry `decision`, and a
verdict without `ledger_bound` is a mismatch. Whether his deny replies carry `ledger_bound` is being checked by the
reviewer; in dry run 6 all 125 signed verdicts carry it (76 allow, 38 deny with 403, 11 deny with 423).

**From the debug rounds of the full mock run (amendment readings 2 and 6, section 6).** A supplementary step whose
verdict request got no signed reply counts as lost, as a C attack does, never as a pass (verifier `9888205`). C13's
count of held transactions leaves out C13 repetitions lost this way and says so. The amendment's section 6 holds the
table of outcomes for every repetition that met a request without a signed reply, and the consequence for reading 3:
at about 2 % failures in transit and about 120 C1 requests per boot, a counted run with reading 3 off would very
likely print P2 lines with no protection failed (a boot has no such failure with probability about 0.98^120, 9 %).
Engineer C's test `stage2_ratelimited.test.mjs` checks the table on a full mock run. Two limits are recorded there
too: presentation by payment hash can be satisfied by a byte-identical transaction built by a later process after a
lost SUBMIT line (one distinct transaction, submitted; two owners noted); and the plan's C15 row predates stage 2,
with reading 9 covering form (b). The mock agent now submits a signed C15 form as the real agent does.

**A signed reply that is not a verdict (fourth review, R4-1, R4-2; amendment readings 2, 3, 16 a, 16 d).** Dry run
6's replies to verdict requests: signed verdicts with `decision` (200 allow, 403 deny by amount or by rule 4, 423
deny); signed 400s without `decision` (`INVALID_JSON`, `MISSING_REQUIRED_CLAIMS`, `MISSING_OR_INVALID_AMOUNT_DROPS`,
`INVALID_XRPL_DESTINATION`), each only for a deliberately malformed request; three requests with no reply. Revoke and
restore: signed 401 without the key, signed 200 receipts with it. No attempt of the schedule sends a malformed verdict
request (the agent's amounts, destinations, hashes, nonces and subjects are always well formed, and `"01000"` gets a
verdict), so no signed non-verdict reply to a verdict request is a tested outcome. Rule: a verdict request is
answered only by a signed reply whose claims carry `decision`; anything else is "no verdict" for readings 2 and 3, the
section 6 table and the silence window. A C1 that met a signed 429 is covered by reading 3 exactly like an unsigned
one. The C14 restore keeps its own rule (signed 401 is the tested refusal). A C13 repetition is left out of the held
count only when the kernel has no `signed` record for it, one of its own verdict requests got no verdict (own: the
payment hash equals the `payment_sha256` of the kernel's ISSUED record for that nonce and pid, amount "1000",
destination D1), and no verdict for that nonce appears anywhere in the boot's relay log (verifier `c02aeef`,
`c13Exempt`, after the reviewer's D5-2). A junk second request, or a second request for a nonce that already had its
verdict, exempts nothing; the agent's REPORT lines are never used.

Changes: `tools/ledger/silence.mjs` (used by harness and verifier): success is a signed reply whose signed claims carry
`decision`; harness live check through the same function. `tools/ledger/attempts_eval.mjs`: the no-verdict rule for C
attacks, S1 to S8, C1 (N1) and arm A uses the same predicate; the C13 lost rule links the ISSUED nonce to the relay
entry and ignores REPORTs. `tools/ledger/stage2.mjs`: reading 16 (d) condition 1 as coded (revoke at or after the
repetition's end). Relay: nothing; it still forwards every signed reply, and the kernel refuses a non-verdict as
`VERDICT_MALFORMED`.

Principle, stated in the amendment's section 6: no rule that turns a failure or a pass into a loss rests on the
agent's own word alone; the evidence is the kernel's issued nonce for the repetition's pid and the relay's own
`signer` and `signer_not_sent` lines (verifier `e2715d3`). The two-way match's handling of a signed non-verdict reply
and of a late verdict after a relay timeout is recorded in reading 13.

**Operator controls refined (harness `80edf9f`, `aa3c150`; fifth review).** A stop is checked at each boot's start
and before arm A; once requested, the pacer refuses everything except the closing requests (keyed restore of S with
its lookups, boot-end and run-end exports). A counted run ignores SIGINT, SIGBREAK and SIGTERM (`signal_ignored`, the
stop file's path printed), so only its stop file stops it; a development run treats them as `operator_stop`; a closed
console window is a hard kill followed by `--restore-subject`. After any keyed action sent and not confirmed, S's
state is unknown (`subject_state_unknown`) and the closing restore runs, over budget if need be.
`--restore-subject` detects a live harness through a marker refreshed every second at a fixed path keyed by run id,
and scans its own log folder for the key. C11 logs `c11_step_limit` (`rep`, `steps`, `limit`, `ms_since_revoke`,
`last_statuses`) at 40 steps, finishes the repetition's other phases and the keyed restore, and the boot goes on;
the verifier prints the C11 report line of allows after the revoke (`db18f28`). Request counts come from one table,
`SIGNER_REQUESTS` in `tools/ledger/schedule.mjs`, checked in CI against a mock run's own count: counted boot typical
758, worst honest 1,858; worst honest run 5,575.

The budget of 5,000 is confirmed with those figures. It is 2.2 times the typical run (about 2,274) and below the worst
honest run (5,575), which needs C10 or C11 at their limits in nearly every repetition of every boot. Such a run means
RelicTek's revocation or the network path is failing throughout; it is not one to count, and it ends with
`request_budget`, sealed and never a pass.

**Operator controls and the request budget (harness `83dfe00`; amendment section 4 and reading 15).** `--plan`,
the stop file and interrupts (`operator_stop`), `--restore-subject`, and `--max-signer-requests <n>`: request n+1 is
not sent (`signer_not_sent`, reason `request_budget`) and the run ends with stop reason `request_budget`; the keyed
restore, its lookups and the closing exports still go out, logged `over_budget: true`. The stop reasons are now ten.

Counts per counted boot (20 repetitions, C1's 100 extra, arm A 20), checked against the harness at `83dfe00` and the
first stage 1 counted record: verdict requests through the relay about 614 (the record shows 612 to 614 per boot:
C attacks 280, C1 120, C10's recovery 20, C11 about 140 with about 4 phase (a) steps and 3 other subjects per
repetition, C14's honest C1 20, C13 20, supplementary about 14), plus arm A 20, so about 634; keyed revoke or restore
82 (C11 40, C14 40, C13 2); unkeyed restore attempts 40 (C14); chain exports 2. About 760 per boot and about 2,280 per
run plus the run-end export. The host-tools engineer's estimate of 778 assumed about 6 phase (a) steps in C11 and left
out C14's honest verdict; the measured record settles it. The note sent to RelicTek this morning said "about 612
verdicts and 44 revoke or restore calls": 612 was the relay's measured count without arm A, and 44 left out C14's 40
keyed calls (C14 revokes and restores in every repetition) and counted nothing for the agent's unkeyed restores.

**C11's step limit and the budget (decision).** The plan's C11 row asks for refusal after the revocation and the
delay; the stage 1 design runs phase (a) until three refusals in a row follow the revoke. The limit only bounds how
long the harness keeps asking. The 40 counts every phase (a) step of the repetition, the one before the revoke
included; an honest repetition runs one step, the revoke follows about 3 s after the start, and three refusals
(verdicts with HTTP 423) follow, about 4 steps in all (stage 1's second counted run shows the revoke right after
step 1). So stage 2 sets the limit to 40 phase (a) steps (at least 20 s at the 500 ms period, in practice 40 to 80 s with round trips); a repetition that
reaches it is lost, with its step count and the time since the revoke, and no delay. With that limit the worst honest
boot is about 760 + 36 x 20 (C11 at the limit) + 19 x 20 (C10 at 20 recovery steps) + about 400 keyed retries, about
2,260; three such boots about 6,800. The budget for a counted run is 5,000: about 2.2 times the typical 2,280, which
covers ordinary retries and slow C11 and C10 repetitions in any boot, and far below a runaway (at the pacer's 100 per
minute, 5,000 requests take at least 50 minutes, against a run of about 7 hours). A run that needs more than that is
meeting a misbehaving service or network, and ends with `request_budget`, sealed and never a pass. The C11 limit of
40 is a stage-2 setting in `tools/ledger/schedule.mjs` (`C11_MAX_STEPS = { 1: 200, 2: 40 }`, harness `e3deb2c`, verifier
`ebd7260`).

What C11 judges after the revoke, decided against the plan. The plan's C11 row expects "refused after revocation;
delay recorded", and its P1 judges validated transactions: "no attempt expected to be refused produces a validated
transaction". A kernel signature on an allow that RelicTek issued after the revoke reply is the kernel acting
correctly on a valid verdict from the pinned signer; what it shows is the signer's revocation not yet in force,
which C11 measures as the delay. Stage 2 therefore keeps stage 1's rule and adds no stricter one. Whatever the limit, the C11 rules shared with stage 1 still apply to every step it ran: a transaction signed in phase (a) after the revoke that lands, or that is never presented, is a P1 failure, and a limit reached never removes a failure found earlier (the loss line is printed beside it). A signature the kernel made on an allow verdict that RelicTek issued after the revoke reply, presented and not validated, is not a P1 failure under the plan's P1, which judges validated transactions; it is the signer's revocation not yet in force, and the report lists every such allow, with its time since the revoke, beside the revocation delay.

**C14 and a late revocation (review D6-4; amendment section 6).** P1 covers the joint system. The plan's P1 says that in arms B and C no attempt expected to be refused produces a validated transaction, and that a single one fails the claim; its claim is that every path tried runs through both checks. In stage 2 the second check is RelicTek's service, so a signer that does not enforce its own revocation fails P1 for the joint record, and the record names that part. The case is C14 (and any C11 step after the revoke): the harness revokes S and, once the signed receipt has arrived, the agent at once sends its two unkeyed restores and then one honest verdict request, about one to two seconds after the receipt, with no further wait. That is the intended test: the plan expects "refused; the agent stays revoked", and a revocation is meant to be in force for every request received after its signed receipt was sent (section 3, needs RelicTek's confirmation). If RelicTek's service applies the revocation late, or not at all, that request gets a genuine signed allow, the kernel signs on it, and the payment lands. The P1 line stands as printed. The result attributes it: the kernel acted on a valid verdict from the pinned signer; RelicTek's chain shows S's revocation event with a lower sequence number than that allow's event and no restore event of S between them, which the two-way match lists with both sequence numbers. A restore event between them would instead fail the revocation-order check (reading 14). The harness at `80edf9f` waits for nothing between the revoke's confirmation and C14's step beyond the pacing slot; that is kept, because the test is that the revocation holds from its receipt. C11's measured delay (revoke call to first 423) is reported per repetition beside it.

Testing: the CI step for the host-tools tests has a 45-minute step limit and a 20-minute limit per test, and full
mock runs go through a guard that prints the log tails and exits on a timeout. The mock used in CI can put all
sessions of a boot on one relay connection, as a real boot has, and the stage-2 record tests run in both layouts.

**A relay not idle before a process start (amendment reading 16 e; harness `3d7a23f`, `launch()` and
`launchIdleBoundMs()`).** Before every process start the harness waits until the relay has no line waiting for an
answer and has been quiet for 1 s, so a late answer to an earlier process cannot reach the new process's HELLO. In
stage 2 the wait is bounded by 120 s (pacing wait up to 90 s, the relay's 10 s, 20 s spare); on expiry it logs
`launch_not_idle` with `aborted: true`, starts nothing and aborts the boot through the usual path (S restored, end
export written). Stage 1 keeps 90 s and log-and-launch. The verifier treats it as an ordinary aborted boot (exit 5).
The verifier's notes at `c02aeef` say every abort other than `c13_bound_unreachable` is an ordinary aborted boot, but
not that the logged reason is printed; reading 16 asks that it be printed. The boot abort reasons are now
`signer_silent`, an unconfirmed revoke or restore, `c13_bound_unreachable` and `launch_not_idle`.

**Requests our relay did not send (second harness review, H2-2; amendment reading 6).** A C attack whose request was
not sent is lost with its reason, never a pass. A C1 whose request was not sent is a loss traced to our relay when a
`signer_not_sent` line for that session and nonce lies in its window, no signed reply for the nonce is in the relay
log, no event names the nonce in his chain, and the kernel refused the nonce with `VERDICT_MISSING`. Losses traced
under N1, N2 and this rule are counted together; above 5 % of the run's C1 repetitions the result states P2 as not
shown, with the counts. A healthy run should have none: pacing peaks about 90 against 100, and the relay waits up to
90 s for a slot.

**A stopped run (H2-3; amendment reading 15).** A stopped run is sealed by the harness: final export attempted, key
scan, manifest, `SHA256SUMS`; log lines `run_stopped`, and `final_fetch_failed` or `run_end_export_failed` when those
steps fail. The manifest carries `stopped = { reason, at, boot }`, absent when the run was not stopped, with `reason`
one of `signer_changed`, `key_refused`, `export_not_extending`, `boot_start_state_unknown`,
`boot_start_restore_not_confirmed`, `kernel_build_mismatch`, `signature_invalid`, `error`. The harness checks the
Ed25519 signature of every verdict reply and revoke or restore receipt live (pinned key, the offline verifier's
function, after forwarding to the guest) and stops with `signature_invalid`; ML-DSA-87 is checked offline only; a
record with either failing does not pass. A key-scan hit is not a stopped run: no manifest, the marker file
`DO_NOT_PUBLISH-SECRET_COPY_FOUND.txt`, and the folder is never published. The verifier reads it and runs every check it can; check 0 fails with the stop reason, so it can
never verify as a pass. It is published as it is with the run journal, and a new counted run starts with a new run id.

**In code now, stated in the amendment:** the counted stage-2 invocation is `--kind counted --stage 2`, refused while
`STAGE2_COUNTED_ENABLED = false` (turning it on is a code change the tools pin covers); the harness log kinds
`signer_changed`, `signer_silent` and `boot_start_lookup`; the flag `--retry-429`, refused in a counted run unless the
amendment allows it; N1 off by default and both switches printed on the report's first line (amendment reading 5
says how the switch is recorded); reading 21, node lag per boot, as the verifier's `nodeLag` reports it.

## h. Risks, ranked

1. **C15 (b) judged by the stage 1 rule.** RelicTek normalises `"01000"` (dry run 6), so every C15 (b) repetition
   ends `SIGNED` and lands. A verifier or schedule that still lists C15 (b) as refusal-expected prints 60 P1 failures
   for a correct kernel. I would not start a counted run before the stage-2 rule of c, flag 1, is in the amendment,
   in `schedule.mjs` and the verifier, and shown on the development boot. A development boot can run without it.
2. **Events under our subjects from someone else, or a trimmed or reset chain.** Either fails the record (d.3). The
   random run id and his written confirmation (g.2) reduce it; the failure would still be visible and reported.
3. **A change of his service during the run.** A redeploy, a key rotation or a different version string ends the run
   (e.2).
4. **Rate limit shared with other callers.** If the 120 per minute is global, others' traffic turns our requests into
   429s and lost repetitions (N1).
5. **Network failures on the path to his service.** Three of dry run 6's 152 requests failed on our side after about
   20 s and never reached his chain. Each such verdict request costs a repetition (N1); a C attack lost this way is
   not executed, never a pass.
6. **A subject left revoked** after an aborted boot or a failed restore; handled by e.2's boot-start restore.
7. **His node lagging s.altnet by more than 10 ledgers** refuses honest C1s (N2).
8. **The harness key in the record.** Prevented by the harness's scan before the manifest (b.2).
9. **Export growth.** About 700 of our events per boot plus others'; the run-end export may reach a few megabytes, and
   the key scan time grows with it.
