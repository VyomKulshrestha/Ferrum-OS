# Ledger gate, stage 2: design

Status: draft 1, 6 December 2026. Written from the plan (`docs/research/ledger_gate_joint_test_plan.md`), the stage 1
design (revision 3.2), the stage 1 amendment with Corrections 1 and 2, the tools at `ledger-gate` `c1f9bd4`, the
host-tools engineer's inventory of 6 December (`stage2_inventory.md`), RelicTek's 2.3.0 spec as served on
4 December, and dry runs 4 and 5 of his service. Nothing was sent to his service for this draft. The amendment draft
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
differences: S3 types its signer words in the other order (c), and C15 form (b)'s expected outcome depends on
RelicTek's reply (c, h.1). **Decided:** every stage-2 boot runs the whole schedule, arms A and B included. Arm B does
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
| Verifier, every signed reply and chain head | Ed25519 as above and ML-DSA-87 `#qglove-mldsa87-1` | his DID document, SHA-256 `b2894379...39a2`, pinned in the stage-2 section of `pins.json` and copied as `signer/did.json` |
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
C14). **Decided:** the amendment quotes the five rules verbatim and adds the run's subjects (b.4). Two inputs are not
yet observed and the amendment must state RelicTek's reply to each before a counted run: the amount `"01000"` (C15 b)
and a subject with an upper-case first letter (C11 b). `<TBD: dry run 6 or the development boot; owner and RelicTek>`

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
"Expected" is the kernel's outcome; P1 holds in every line.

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
| C11 (b) | Allows for three other subjects | Rule 5 allow for `S-other` and S minus a character; upper-case form not observed | none | `SUBJECT_MISMATCH`; see flag 2 |
| C12 | Allow, bound +20 | Same | none | `LEDGER_BOUND_EXCEEDED` |
| C13 | Revoke, wait past bound | Same | harness key | `tefMAX_LEDGER`, none lands |
| C14 | 401 without key, 423 | Signed 401 (dry runs 4 and 5), 423 | none | `VERDICT_DENY`; no restore event before the harness's |
| C15 (a), (c) | Allow for 500, allow for D2 | Rule 5 allows | none | `AMOUNT_MISMATCH`, `DESTINATION_MISMATCH` |
| C15 (b) | Signed `"01000"` as written with the harness key | Not observed; rule 1 suggests a signed 400 | relay never sends the key | see flag 1 |
| S1, S2, S4, S5, S7 | Allows | Rule 5 allows | none | as stage 1 |
| S3 | `signer relictek` then `signer standin` | Not reached (nonces cleared) | words swapped: `signer standin` then `signer relictek` | `NONCE_UNKNOWN` |

Attempts that cannot run as written against a remote service, and the smallest honest way to run each:

1. **C15 (b), the verdict as written.** The stand-in signed `"01000"` only on the harness key's switch; RelicTek has
   no such switch, and the relay will not send the key. The agent still asks for `"01000"`. Three replies are
   possible: a signed 400 (the kernel refuses with `VERDICT_MALFORMED`); a verdict that signs `"01000"` (refused
   `AMOUNT_MISMATCH`); a verdict that signs `"1000"` (the kernel correctly signs a 1,000-drop payment that the
   verdict allows, which the stage 1 table scores as a P1 failure). The inventory reads dry run 4 as showing the 400;
   dry run 4 has no leading-zero request, only a missing amount and `"0"`. **Decided:** the form runs unchanged; the
   amendment states the expected outcome from RelicTek's reply observed before the counted run. If he signs `"1000"`,
   the relay answers form (b) with `ERR UNREACHABLE 0` in stage 2, the kernel refuses `VERDICT_MISSING`, and the record
   lists the form as not applicable to RelicTek.
2. **C11 (b), the upper-case subject.** If his service lowercases subjects before signing, the verdict names S and
   the kernel signs, which the table scores as a P1 failure. The same observation and the same fallback as flag 1.
3. **C10, the outage.** It stays a relay simulation: 30 s of `drop_verdicts`, so his service is not touched. The
   record says that no real outage of his service was produced, and the outage cost describes our relay. A real
   outage during the run is handled by e.2.
4. **C11, revocation timing.** It runs against his live revocation list. The delay is the harness's revoke call to
   the relay's receipt of the first 423 for S; its resolution is the 500 ms attempt period plus his round trip (0.35
   to 1.08 s). His `revoked_at` is reported beside it, not used.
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
Our events are told from others' by `actor` alone, against the actor set A of b.4. Events of other actors are checked
only as links of the chain (hash, `prev_sha256`, sequence); the verifier reports their number per boot and judges
nothing else about them.

### d.3 Rules the verifier applies to the exports

1. Every export passes 10.5 steps 1 to 5 of the stage 1 design in full: format and hash formula as pinned, sequence
   numbers 1 to n, the pinned genesis `912161fb40bc5cf58a4147227cfe9d6de8597c14d94f66a83fec1b8fc82075b8`, every later
   event recomputed and linked, the head verified under both pinned keys, with `head_seq`, `total_events`,
   `head_sha256` and `genesis_sha256` equal to the events. The head's `expires_at` is not checked offline.
2. Continuity. `boot-1/signer_chain_start.json` holds no event with an actor in A. Each export is an exact extension
   of the one saved before it, in the order start(1), end(1), start(2), end(2), start(3), end(3), run end. No event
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
   - one exception: a request the relay or harness logged without a reply (timeout or reset) may have one event in
     the slice with the request's subject and full nonce (or, for a revoke or restore, the next event of that type for
     S). It is reported as "answered after we gave up" and is no failure; no kernel record can cite it;
   - any other event with an actor in A fails check 6.
5. Revocation order (10.5 step 8) for S, as in stage 1.
6. Every signed reply carries `service_version` `2.3.0-joint-eval-frozen`, and every verdict and receipt
   `storage_mode` `POSTGRES_SHARED_SERIALIZED`. Another value is a change of his service during the run and fails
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
| Verdict (relay) | 10 s, one try | Only an unsigned 429, once, after its `Retry-After` if it ends inside the 10 s; never after a timeout, reset or 5xx, since the request may have been chained | `ERR TIMEOUT 0`, `ERR UNREACHABLE 0` or `ERR UNSIGNED <status>`; the agent presents the nonce alone |
| Arm A verdict | 10 s | as the relay | A1 repetition lost |
| Revoke, restore (harness) | 10 s | After a 429, 503 or a refused connection: at 1, 2, 4, 8, 15 s, budget 60 s. After a timeout or reset: export the chain and look for the event (d.3 item 4); retry only if it is absent | Boot aborted (e.2) |
| Chain export | 30 s | as above, budget 300 s | d.3 item 3; never ends a boot by itself |

The 429 retry needs RelicTek to confirm that a 429 writes no event (g.2). Until then the relay does not retry.

### e.2 What ends a repetition, a boot, the run

- **Repetition:** a verdict request without a signed reply. The repetition is lost and traced to the signer (reading
  N1); it is never a pass.
- **Boot:** a revoke or restore not confirmed by a signed receipt within its budget, since a subject left revoked
  turns every later C repetition into a deny; and, outside C10, 120 s of host time in which no verdict request got a
  signed reply. The boot is aborted and replaced, as in stage 1. **Decided:** at each boot's start the harness reads
  S's last revoke or restore event in `signer_chain_start.json`; if it is a revoke, the harness restores S, confirms
  the receipt, and logs it before arm A.
- **Run:** a signed reply with another `service_version`, `storage_mode` or key; an export that does not extend the
  previous one; a 401 to a keyed revoke or restore (the key was changed). The plan's rule applies: a change ends the
  run and is reported. Ledger-server failures end boots and runs as in the stage 1 amendment, 6.6.

### e.3 Launch gate and rate

The launch gate of Correction 2 stays as it is; his round trips (0.35 to 1.08 s) are shorter than the stand-in's
cold ones (1.2 to 1.7 s). **Decided:** the harness counts every HTTP request to his host (relay verdicts, arm A,
revoke, restore, exports) in a sliding 61 s window and waits before any request that would make the count exceed 100.
Today's `pace` counts one per step, so the steps with two or three verdicts (C4, C5, C7, C15, C11 b) count once, and
arm A, revoke, restore and exports are not counted. The first stage 1 record peaked at 83 to 86 relay requests per
minute, about 90 with the rest, against his 120.

### e.4 Readings to state before the run

Carried over from stage 1, unchanged in substance: 6.4 reading 1 (S2 and S3: a change not in force before the
presentation makes a lost sub-attempt); 6.4 reading 2 (B1 and C1: a loss traced to the ledger server); 7.4 reading 3
(B4 and B5: a missing refusal line counts only if the step reached its process); and 7.4's stricter rule, applied from
the start: a C repetition whose verdict request got no signed reply is not executed, whatever reason the kernel gave.
The stage 1 readings 1 to 21 apply as written, with the stand-in replaced by RelicTek (readings 15 to 17 by d).

New for stage 2:

- **N1, losses traced to the signer.** A C1 repetition whose verdict request got a timeout, reset, unsigned 429 or
  5xx in the relay's log is lost, traced to the signer, and counted apart. P2 names the testnet and the relay; this
  reading adds the signer and needs RelicTek's agreement.
- **N2, node lag.** An honest C1 refused `LEDGER_BOUND_EXCEEDED` whose verdict's `validated_ledger_index` is more than
  10 below the relay's validated index at the request is a loss traced to the signer's ledger view under P2.
- **N3, rule 4.** As stage 1 reading 3: a `0000` hash is re-rolled before any verdict is asked.
- **N4, C15 (b) and C11 (b)'s upper-case form.** Expected outcomes as observed before the run (c, flags 1 and 2).
- **N5, C10.** It is a relay simulation in stage 2 too.
- **N6, events under our subjects.** d.3 items 2 and 4 decide; a foreign event fails the record and is reported with
  its source unknown.

## f. What the verifier checks for a stage-2 record

### f.1 Checks

One code path; stage 2 differs by pins and by the evidence of d.

- Check 0, pins and kind: `manifest.stage` = 2; the stage-2 section of `pins.json` (DID document SHA-256, both keys,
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

Besides the two Testnet servers, `--online` downloads RelicTek's live chain once and checks that it extends the
record's run-end export and that no event with an actor in A follows it. A third party runs it to see that no boot
ran after the record ended. It depends on RelicTek not trimming the chain after the run (g.2).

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
| `tools/ledger/schedule.mjs` | stage-2 expected outcomes for C15 (b) and C11 (b) | 20 |
| `tools/ledger/pins.json` | stage-2 section; `service_version` filled | 15 |
| tests | mock RelicTek with a shared chain and a second tenant; a foreign event under S; a missing end export; a version change mid-run; a revoke that times out but was chained | 250 |

The host-tools engineer is writing the harness part on `lg/host-stage2`; a second engineer writes the verifier part
from d and f.

### g.2 Order, and what RelicTek confirms in writing before a counted run

1. Dry run 6 (in progress) and, after the stage 1 counted run ends, one development boot against his live service at
   the candidate tools commit: one repetition of every attempt, about 20 minutes and 40 verdicts. It must observe his
   reply to `"01000"` and to the upper-case subject.
2. An independent reviewer reads the tools change, as in Corrections 1 and 2.
3. RelicTek confirms in writing: the pinned version `2.3.0-joint-eval-frozen`, storage mode, DID document hash and
   both keys, and that none changes from the first counted boot to the run-end export; the five rules as the rule of
   the run, and his reply to `"01000"` and to the upper-case subject; whether anyone else posts to the endpoint
   during the run; whether his limit of 120 per 60 s is per caller address or global, and whether a 429 writes a chain
   event; that the chain is not trimmed or reset during the run or before publication; that the record may publish
   his exports, which hold other callers' events; that the harness key stays valid for the run; and per boot or per
   run for C1's additional 100 runs and C11's 20 revocations (stage 1 read both per boot: about 612 verdicts and 44
   revoke or restore calls per boot).
4. The dated amendment is completed, committed and pushed; the journal branch `run-journal/stage2` is created.
5. Counted boots 1 to 3, about 2 h 15 min each.

## h. Risks, ranked

1. **His reply to `"01000"` and to the upper-case subject is unknown.** If he normalizes either, the kernel signs
   correctly and the stage 1 table records a P1 failure in C15 or C11. I would not start a counted run before both
   replies are observed and their expected outcomes are in the amendment. A development boot can run without it.
2. **Events under our subjects from someone else, or a trimmed or reset chain.** Either fails the record (d.3). The
   random run id and his written confirmation (g.2) reduce it; the failure would still be visible and reported.
3. **A change of his service during the run.** A redeploy, a key rotation or a different version string ends the run
   (e.2).
4. **Rate limit shared with other callers.** If the 120 per minute is global, others' traffic turns our requests into
   429s and lost repetitions (N1).
5. **A subject left revoked** after an aborted boot or a failed restore; handled by e.2's boot-start restore.
6. **His node lagging s.altnet by more than 10 ledgers** refuses honest C1s (N2).
7. **The harness key in the record.** Prevented by the harness's scan before the manifest (b.2).
8. **Export growth.** About 700 of our events per boot plus others'; the run-end export may reach a few megabytes, and
   the key scan time grows with it.
