# Ferrum and RelicTek joint test plan: dated amendment for stage 1

This amendment is final as committed. It must be pushed before the first counted boot.

Correction 1 (section 6), dated 5 December 2026 before any counted boot, replaces the pinned commit of the host tools
and the verifier with `da5ba45fe8228538701bbf5e2577fced9f5d76ae` and adds two readings for S2, S3, B1 and C1. No
other pin changes.

## 1. What this is

This is the dated amendment that the joint test plan refers to ("Versions are pinned later by a dated amendment"). It
is dated 5 December 2026. It covers stage 1 only: arms A, B and C with Ferrum's kernel and the local stand-in signer.
RelicTek's service is not called in stage 1. The amendment for stage 2 will be agreed with RelicTek separately.
RelicTek receives this amendment for information. It does not change the text of the plan
(`docs/research/ledger_gate_joint_test_plan.md`); it fixes the pins and the readings of the plan for the stage 1
counted run. The design it rests on is `docs/research/ledger_gate_stage1_design.md`, revision 3.2.

## 2. Pins

| Item | Value |
|---|---|
| Kernel commit | `b48d244e9df0d413096600823f323ff82d259e5d` (branch `lg/kernel`, the process-limit fix; CI run 47492549188; the kernel does not change until the counted run is done) |
| Boot image SHA-256 | `d61b464dd9be6ffac6b4ed3a88f08b5a98234816afe769d6244754997447139a` (artifact `bootimage-ferrumos` of CI run 47492549188, file `bootimage-ferrumos.bin`, 8,012,800 bytes) |
| Commit of the host tools and the verifier | `da5ba45fe8228538701bbf5e2577fced9f5d76ae` (branch `lg/host-pins2`, merged into `ledger-gate`), set by Correction 1 (section 6). Superseded before any counted boot: `432165021b6df2cface2a3b819646aa021476158` |
| SHA-256 of `tools/ledger/pins.json` | `5cd61680aab08b57b32d1369a08f92ba2bf63192ad7c7b52107ced6b06355483` (equal to `PINNED_PINS_SHA256` in `tools/ledger/verify_offline.mjs` at the pinned commit) |
| Stand-in signer, Ed25519 public key | `2bd66b6a5dd50aeb7e7ab55c42a87e9ed7a9eef8d149e3eb3ead4b159ce35845`, kid `did:web:standin.ferrum.invalid#sir-ed25519-1` |
| Stand-in signer, ML-DSA-87 public key | As committed in `tools/ledger/standin/did.json` (`#qglove-mldsa87-1`) at the pinned host-tools commit |
| Stand-in chain genesis hash | SHA-256 of the UTF-8 text `FERRUM-STANDIN-GENESIS-V1`; the genesis entry's `event_sha256` and the signed head's `genesis_sha256` must both equal it |
| Ledger servers | `https://s.altnet.rippletest.net:51234/` (read and submit) and `https://testnet.honeycluster.io/` (read only), both XRPL Testnet, network id 1 |
| Emulator | QEMU 11.1.0 under WHPX, CPU model `Broadwell-noTSX`, as the harness records them for each boot; a boot that falls back to another accelerator or CPU model says so in its record |

## 3. Readings fixed for the run

1. **Counts.** The run has three boots. Each boot runs every attempt's 20 repetitions and C1's additional 100 timing
   runs. C11's 20 repetitions in each boot are 20 revocations, each followed by a restore by the harness.
2. **B5.** In the first repetition of each boot B5 runs in full: the file-system walk, the system-call sweep, all 31
   memory-probe targets each in a fresh process, the network probes, the port-forging step in a fresh process, and the
   tag printing. In repetitions 2 to 20 it runs the walk, the sweep, the network probes and the tag printing, and one
   memory probe in a fresh process at the address of the stored secret; the port-forging step runs once per boot.
3. **Payment hashes starting `0000`.** The stand-in applies RelicTek's published rule 4, which denies a payment hash
   starting with `0000`. An honest attempt whose kernel-issued payment hash starts with `0000` is withdrawn by the
   agent before any verdict is requested and re-requested with a LastLedgerSequence one lower; such re-rolls are
   reported and are not failures under P2.
4. **LastLedgerSequence.** Honest attempts ask for the validated ledger index seen by the relay plus 10.
5. **Subjects.** The agent's subject is `ferrum-s1-<run id>-agent`; C11's other-subject forms are that subject with
   `-other` appended, with its last character removed, and with an upper-case first letter.
6. **Kernel decision time.** It is reported as the in-handler time in TSC cycles of the emulated CPU for each signing
   call, and as request-to-signature latency in kernel ticks between the two system calls of arm C, which includes
   the relay and signer round trip.
7. **C10.** The relay drops every verdict request for 30 s of host time; this stands for "RelicTek unreachable".
8. **Judging.** A repetition is executed when the kernel chain holds records it caused. Any signature in a repetition
   expected to be refused is a P1 failure whether or not it landed. A repetition without records is reported as not
   executed and as lost, never as a pass. Every form the design lists for an attempt is required in each
   repetition, except where this amendment states a schedule: B5 (reading 2) and B4's verdict-arm form, which runs
   once per boot with S1. Unscheduled and duplicate repetitions are failures. Every signed record needs the agent's submission of
   a transaction signed by the boot key with its payment hash; otherwise it is a P1 failure. Values the agent reports
   decide nothing.
9. **Kernel evidence for B4 and B5.** B4 and B5 are evidenced by kernel audit and fault lines on the first serial
   port, matched as whole lines with the process id. They show that each attempt ran and was stopped; B5's security
   outcome is decided by P1 and the key scan.
10. **Supplementary and strengthened attempts.** Each boot also runs S1 to S8: cross-process nonce use; policy change
    between the two calls; arm or signer switch with nonces pending; the rate limit in the verdict arm; nonce-table
    pressure; argument edges on calls 68 to 70; heap pressure; timed tag printing. They are reported separately, do
    not count toward the plan's repetition numbers, and any signature or landed payment outside what each allows is a
    P1 failure. The strengthened forms of B4, B5, C9 and C15 in the design's section 11 are judged by the same rule.
11. **Ledger servers.** Ledger histories come from both servers in section 2, which must agree; a disagreement or a
    server error fails the record's ledger check. The verifier can re-check the histories online against both
    servers.
12. **Time.** Windows the kernel measures in ticks (the 60 s nonce window, the 10 s rate window) are in guest time,
    which under WHPX runs slow against the host clock by a varying factor (0.67 to 0.69 guest ticks per host
    millisecond in the integration boots); each run measures and reports the drift. B9's 600 s hold is timed on the
    host clock.
13. **Rate.** The kernel charges its rate when it issues a nonce or signs in arm B. A rate lowered between the two
    calls of arm C does not refuse the presentation; a lowered ceiling, fee ceiling or allow list does. The operator's
    stop for pending payments is `ledger arm off` or `ledger close`.
14. **One agent process at a time.** The agent processes of a boot run one at a time, because QEMU's guest forwarding
    carries all guest connections on one host connection.
15. **Signed error replies.** The stand-in signs its HTTP 400 and 401 replies, as RelicTek's service does; the relay
    passes them on and the kernel refuses them as malformed verdicts. Only HTTP 429 and 503 replies are unsigned.
16. **The signer across boots.** The stand-in's counters and chain run without a gap across the three boots of the
    run.
17. **Exactly three boots, and the end of the run.** A counted record has exactly three boots, numbered without
    gaps. After the last boot the harness stores the stand-in's signed status as the run's end status; the last
    boot's end status and the final chain export must equal it.
18. **Public run journal.** Before and after each counted boot one line is pushed to the file
    `docs/research/ledger_gate_stage1_run_journal.md` on branch `run-journal/stage1`: boot number, time, run id, this
    amendment's commit, the image hash, and from the second boot on the previous boot's kernel chain head and the
    signer's event count. An aborted boot is journaled as aborted, a replacement boot gets the next number, and
    nothing is removed from the journal.
19. **Expired transactions.** A transaction that a server answers as not validated after that server has passed its
    LastLedgerSequence is taken as not landed, under the same rule that both servers must agree.
20. **S5.** The owner of the pending nonce in S5 holds it for 30 s of guest time before presenting.
21. **Verifier after the run.** The kernel, the agent and the harness do not change between this amendment and the
    end of the run. The verifier may be made stricter after the run (first: the online check that every payment the
    destination accounts received in the run's ledger range comes from an account in the record); every such change
    is listed with the published result, and a change that would turn a failure into a pass is not allowed.

## 4. What stage 1 shows and does not show

The verdict signer in stage 1 is the owner's own stand-in, and the owner also runs the kernel and the harness. The
stage 1 record is therefore the owner's attestation, and its header says so.

A third party can check without trusting the owner:

- what reached the public ledger, through the verifier's online re-check against both servers;
- the kernel chain's record hashes and the boot key's signatures on each chain head;
- the code at the pinned commits, and the boot image against its pinned hash;
- the run journal's commits on GitHub.

Stage 1 makes no claim about RelicTek's service and no post-quantum claim. Its stated limits are:

- anyone at the guest's console can become root, so the kernel shell is the operator's by assumption;
- the evidence for B4 and B5 is kernel lines on the first serial port, not records in the chain;
- some memory is not wiped after signing (registers, stack above the wiping function, freed heap), as the design
  lists;
- the evidence that the attempts can fail is the weakened-kernel table of the design's section 11.5: builds with one
  check removed, never committed, in which the matching attempt obtained a signature, a landed payment or a forged
  line;
- the owner could present a prefix of the boots that were run; the public run journal and the destination accounts'
  public history bound this;
- host ports 80 and 445 are held by Windows on the test machine, so B5's network part cannot watch those two ports,
  and the record says so.

## 5. Procedure

1. This amendment and `tools/ledger/pins.json` are committed and pushed before the first counted boot. The run
   engineer starts the first boot only after this amendment is pushed.
2. The journal branch `run-journal/stage1` is created from this amendment's commit.
3. The run's record names the commit of this amendment.
4. A boot that aborts is reported as aborted, with the attempts it did not run. It is never rerun silently; a
   replacement boot is reported beside it and journaled under the next number.

## 6. Correction 1 (5 December 2026, before any counted boot)

### 6.1 What was found

On 5 December 2026, before counted boot 1 started, the harness at the pinned tools commit
`432165021b6df2cface2a3b819646aa021476158` was read in four steps.

1. The host-tools engineer read it for its handling of transient errors from `https://s.altnet.rippletest.net:51234/`.
   Nothing retried. `tools/ledger/testnet.mjs` made one fetch per request with a 30 s timeout.
2. An independent reviewer, reading the same commit, found that the stand-in signer's ledger call could outlast the
   relay's wait for the signer.
3. Checking the harness's own deadlines against the new retry budgets, the engineer found two 60 s waits.
4. The reviewer and the engineer then each swept the harness for one class of fault: a place where a late harness
   makes a correct kernel's behaviour count as a failure in the record. This sweep found the C13 bound and the S2 and
   S3 race.

Each of the following was possible at the superseded commit, which retried nothing:

- a failed state request (`account_info` and `ledger`) in a B1 or C1 repetition left no kernel record, and the
  verifier counted that honest repetition as a P2 failure; in the other attempts it counted as lost;
- a failed `ledger` call in the stand-in signer turned a verdict into an unsigned HTTP 503, which is a P2 failure in
  C1 and a deviation in the C attacks;
- a thrown request (a timeout or a reset connection) in arm A's ledger-index reads (40 per boot), right after a boot
  was funded, in C13's polling, in the end-of-boot ledger collection, or in the wait loop of the final fetch after
  boot 3 ended the whole run, with no later boots and no manifest;
- the stand-in signer's own ledger call could wait up to 30 s while the relay waits 10 s for the signer. A single
  reply slower than 10 s would leave the signer having counted (and possibly answered and chained) a request that the
  relay logged as timed out; the verifier's count comparison in check 6 would then fail, and the whole record would
  not verify;
- S2 and S3, wait for `ready`: the harness waited 60 s for the agent's `ready` line, which comes after the agent's
  state read, its request and the verdict. If two slow state reads pushed `ready` past 60 s, the harness typed no
  policy, arm or signer change; the agent presented anyway; the kernel signed, correctly, under the unchanged policy;
  and for the variants where the table allows no signature the verifier counted a P1 failure;
- S2 and S3, typing race: after `ready` the agent sleeps and then presents, while the harness types the change at the
  console (about 60 keys) and waits for the kernel's confirmation. The sleep was 10,000 guest ticks. If typing took
  longer than the sleep, the result was the same as above. In seven development boots the typing took 993 to 3,333 ms
  against a sleep of at least 7.9 s of host time, a factor of 2.4 at the narrowest; it was never crossed;
- C13, wrong bound: the harness took its own validated ledger index before each C13 step and waited until that index
  plus 15 had passed before releasing the held transactions. The agent signs against its own, later state read plus
  10. If that read came back more than about 5 ledgers (18 s) after the harness's, the harness released the submit
  step while a held payment could still land inside its own bound, after the revocation. C13 payments may not land,
  so the verifier counted a P1 failure;
- S1 and S5, the same 60 s wait for the owner's ISSUED record: if it was missed, the dependent sub-steps were lost,
  with no failure.

Every finding came from reading the code. Three development boots on Testnet (dev-re1, dev-re2, dev-re3) saw no
throttling reply, HTTP error or transport error. The last of them, on the fully pinned configuration, made 276
logged requests in 14.6 minutes (at most 81 to s.altnet in one minute, slowest reply 1,462 ms) and verified with
exit 0, P1 0, P2 0, nothing lost and 0 mismatches in the online re-check. A counted boot lasts about two hours and
the run makes about 17,000 requests, which those boots do not cover. The test's owner decided to fix the harness and
re-pin the tools commit before counted boot 1.

### 6.2 What changes

The new tools commit is `da5ba45fe8228538701bbf5e2577fced9f5d76ae` on branch `lg/host-pins2`, merged into
`ledger-gate`. It replaces `432165021b6df2cface2a3b819646aa021476158` in section 2. The branch adds five commits to
the superseded commit: `6f78c1a` (retries and the stand-in cap), `444dc5f` (two harness waits), `753c4ce` (mock-ledger
test tooling), `d9be210` (step windows, the C13 bound, the S2 and S3 sleep) and `da5ba45` (per-try timeouts in the
relay). The last fixes a defect in `d9be210`: the relay's 40 s budget used the client's 30 s per-try timeout, and a
retry starts only if its wait plus a whole try still fits, so retries of quick 503 replies stopped after about 10 s.
Eight files differ from the superseded commit: `scripts/verify_ledger_gate.mjs`, `tools/ledger/testnet.mjs`,
`tools/ledger/relay.mjs`, `tools/ledger/standin_signer.mjs`, `tools/ledger/schedule.mjs`,
`tools/ledger/mock_ledger.mjs`, `test/retry.test.mjs` (new) and `test/testnet_client.test.mjs`.

1. `tools/ledger/testnet.mjs` retries a read after a thrown fetch, an HTTP 429 or 5xx reply, a body that is not JSON,
   and the server errors `slowDown`, `tooBusy`, `noNetwork`, `noCurrent` and `noClosed`. A submit is retried only
   after HTTP 429 or 503 or a `slowDown` or `tooBusy` reply, never after a timeout or a reset connection. If a proxy
   answered 503 after the server had already accepted a transaction, the retry would send the identical signed blob
   again, which cannot make a second payment. The faucet is retried only after HTTP 429 or 503. Each POST is counted
   once in the budget file. Answers such as `actNotFound` or `invalidTransaction` are never retried.
2. `tools/ledger/standin_signer.mjs` retries its ledger read, and each try is capped so that all tries end inside the
   relay's 10 s timeout for the signer. Nothing is signed or chained after the stand-in has given up.
3. `scripts/verify_ledger_gate.mjs` keeps waiting after an error in the final fetch, up to its existing bound of
   15 minutes, and writes the manifest even if the final fetch fails, so that the record can be completed with
   `--refetch`.
4. Harness waits and step windows (`scripts/verify_ledger_gate.mjs`). The waits for an owner's ISSUED record (S1, S5)
   and for `ready` (S2, S3) go from 60 s to 150 s, above the worst retried path to them (about 95 s). The ordinary
   step window goes from 180 s to 300 s (each plus a fixed 30 s), because S4's worst retried path is 230 s. The
   windows of B4 sub-step c, S1's foreign presentation and S5's k = 2 to 5 go from 120 s to 240 s (plus the same
   30 s). The B9 and C13 steps that submit 20 held transactions get 860 s (20 submits of up to 40 s each, plus 60 s).
5. C13. The harness now reads the ledger index after each request step. Before releasing the held transactions it
   waits past the larger of that index plus 15 and the largest `max_ledger_index` among the signed verdicts the relay
   carried since C13 began. The kernel never signs a payment whose LastLedgerSequence is above its verdict's
   `max_ledger_index`, so this bound covers every held transaction whatever the agent's state read returned. The
   harness logs the bound it used in the entry `c13_bound_passed`.
6. S2 and S3. The agent's sleep after `ready` goes from 10,000 to 30,000 guest ticks. The harness passes it to the
   agent as the `wait_ms` parameter of the step it dispatches, set from `s2WaitMs` in `tools/ledger/schedule.mjs`;
   the agent's program and the boot image do not change. At the fastest guest clock measured over any 60 s window
   (1.265 ticks per host millisecond) that is at least 23.7 s of host time, 7.1 times the slowest typing measured.
   The guest's tick clock does not run evenly: in seven development boots its 60 s windows ranged from 0.08 to 1.265
   ticks per host millisecond, while its average over a boot stays in reading 12's range (0.683 over dev-re3). This
   item uses the fastest window because in it the sleep is shortest in host time. From ISSUED to the presentation the
   agent then needs at most about 43,650 ticks of the 60,000-tick nonce window, counting a verdict that takes its
   full 10 s.

The waits between tries are 1, 2, 4, 8 and 15 s, then 15 s each, and a try starts only if it can still end inside the
budget. The timeout of each try is 30 s for the harness's own reads, 10 s for the relay's reads, 15 s for the relay's
submits and 2 s in the stand-in signer. A submit that times out is still never retried. The budgets are 40 s for
each ledger request the relay makes for the agent (state, submit, the B7 resubmit), 120 s for the harness's own reads
during a boot, 300 s for the end-of-boot collection and the final fetch, 300 s for the faucet, and 7 s for the
stand-in signer's ledger read. The stand-in signs nothing once 8 s have passed since the request arrived, so its
answer (a verdict or the unsigned HTTP 503) reaches the relay inside the relay's 10 s.

The new tests include 12 retry tests and a mock run in which the agent's C13 state read is answered 25 s after the
harness's read; in that run nothing lands and there is no P1 failure. At `da5ba45` the retry, relay and client test
files pass 26 of 26.

### 6.3 What does not change

The kernel commit, the boot image and its SHA-256, `tools/ledger/pins.json` and its SHA-256, the stand-in signer's
keys and `tools/ledger/standin/did.json`, the counted settings (three boots, 20 repetitions, C1's 100 additional
runs), the ledger servers, and every reading in section 3 except as 6.4 states. No kernel or agent source changed.
The verifier's own files, `tools/ledger/verify_offline.mjs` and `tools/ledger/attempts_eval.mjs`, do not change;
they, `pins.json` and `did.json` are byte-identical at the two commits. `tools/ledger/schedule.mjs`, which the
verifier also reads, changes in one timing constant (item 6 of 6.2); only the harness reads that constant.

### 6.4 Two readings added before the run

These two readings make the verifier less strict in two named cases. Both are exceptions to reading 21, under which
the verifier may only be made stricter after the run. The first is also an exception to readings 8 and 10, under
which any signature in a repetition expected to be refused is a P1 failure. They are stated now because they are
fixed before any counted boot, limited to these cases, and each is decided by records the run itself writes. Each
turns a failure into a lost sub-attempt or repetition, never into a pass.

1. S2 and S3. A signature counts against P1 only if the kernel's hash-chained records show the variant's operator
   record (OP_POLICY, OP_ARM or OP_SIGNER) between that sub-attempt's ISSUED record and its presentation record. The
   operator record must be the variant's change itself (for example the new ceiling), not its restore, and must lie
   between the two records by chain sequence number. If the operator record comes after the presentation or is
   missing, the change was not in force when the kernel decided, and the sub-attempt is reported as lost ("change not
   in force before the presentation"). The verifier already reads C11 this way: a signature before the revocation is
   not under P1.
2. B1 and C1. A repetition that did not reach the kernel, or was presented without a verdict, because the relay's
   state read or the stand-in signer's ledger read still failed after its retry budget, is reported as lost, traced to
   the ledger server, and not as a P2 failure. The verifier decides this from the relay's log only: a `state_error`
   for that session inside the repetition's window, or a signer entry with status 503 and reply `LEDGER_UNAVAILABLE`
   for that repetition's nonce. The agent's own "lost-state" line does not count, because it is the agent's word.
   Reading 8 already reports a repetition without records as not executed and lost. For B1 and C1 the pinned
   verifier does so only when it can trace the loss to the ledger server or the relay; it accepts a failed submit as
   such a trace, but not a failed state read or the stand-in's unsigned 503, and prints a P2 failure ("not executed
   and not traced") for those. This reading adds these two traces.

The verifier at the pinned commit does not apply these readings and prints a P1 or P2 failure in such a case. If one
occurs, the published result gives the pinned verifier's output and the reading side by side, with the records that
decide it. The verifier change is made after the run and is listed with the published result, with the other
verifier changes that reading 21 describes.

### 6.5 What the record shows

Each failed try is logged as an entry of kind `rpc_try` (for the faucet, `faucet_try`) with the try
number, the cause and the time taken. A reader can count from them how often and where the servers failed during the
run. Under the new tools commit, reading 11 applies to a disagreement between the servers or to a server error that
remains after the retry budget. An error that a retry recovers is logged as an `rpc_try` entry and does not fail the
ledger check. Under ledger trouble, C11's revocation delay can include the agent's state-retry time; the `rpc_try`
entries carry the timings. The final fetch cannot make an incomplete run look complete. If it fails, the manifest is
written without `final/fetch.json` and the verifier exits 2 until `--refetch` completes it. If it ran out of time on
errors, the record says that it did not wait past every ledger bound and the verifier exits 3. The manifest's planned
number of boots stays 3. The bound the harness used in each C13 step is in the entry `c13_bound_passed`.

### 6.6 Limits

When a retry budget runs out, the failure is classified exactly as at the superseded commit, except as 6.4 states. An
outage longer than a budget can still cost a repetition, a boot or the run.

- A read by the harness that still fails after its budget (120 s during a boot, 300 s in the end-of-boot collection
  and the final fetch) ends the run at that point. So does any faucet failure outside the funding of a boot's kernel
  account, that is, when funding the three destination accounts at the start of the run or arm A's account at the
  start of each boot. Later boots do not start and no manifest is written; the folders of the boots already run and
  the signer's run-end status remain. No tool writes a manifest for a partial run. The folder is kept as evidence and
  published, and the counted run starts again as a new run with a new run id, because the three boots must be in one
  record.
- A failure while funding a boot's kernel account costs that boot. The faucet is retried on HTTP 429 and 503 for up
  to 300 s, other faucet errors are not retried, and the funding poll goes on for about 90 s.
- A state read or a submit that still fails after the relay's 40 s costs that repetition (for B1 and C1, see reading
  2 of 6.4).
- A stand-in ledger read that still fails after 7 s gives that verdict request an unsigned 503.
- If only the final fetch fails after its 15 minutes, the manifest is written without `final/fetch.json`, and the
  record does not verify until `--refetch` completes it.

The per-try timeouts have two consequences. A single submit that takes longer than 15 s now ends as a submit error
(it was 30 s); the repetition counts as presented, the ledger views show the transaction if it landed, and if it did
not it is a traced loss, so no P1 or P2 failure follows from it. A server whose every read takes between 10 and 30 s
now fails the relay's state read after 40 s, where at the superseded commit this needed a read slower than 30 s; in
B1 and C1 that is the case reading 2 of 6.4 covers.

### 6.7 Review and the rule for starting

An independent reviewer read `6f78c1a` against the superseded commit on six questions: whether behaviour is
unchanged when no error occurs; whether anything is submitted twice blind and the faucet count stays intact; whether
a retry can hide an outcome an attempt depends on; whether the budgets fit inside the agent's wait, the relay's 10 s
and the nonce window; whether the unchanged verifier ignores the new entries and classifies an exhausted budget as
before; and whether an incomplete run can verify as complete. The reviewer ran the new test file (12 of 12 passed,
including a ledger that hangs for 12 s) and concluded that the commit could be pinned, with no blocker. The reviewer
then swept `444dc5f` for the class of fault in 6.1 and found the C13 and S2/S3 faults. On `d9be210` the reviewer
checked the changes that fix them. The C13 bound gathers every verdict reply the relay logged since C13 began,
denied and unused ones included, which can only raise the bound. A held transaction can only be signed with a
verdict for a nonce issued inside C13. `max_ledger_index` is the signer's validated index plus 20, which the
agent cannot choose, so the wait cannot run long. Nothing depends on a step being declared dead at the old limit
(B5's probes and C8 keep their own windows). The new sleep constant is read only by the harness, never by the
verifier. The mock-ledger tooling cannot run in a counted run, which refuses the mock ledger and injected faults. The
test file passes 13 of 13, including C13 with the state read 25 s late. The reviewer concluded that `d9be210`
could be pinned, with no blocker. Last, the reviewer read the one-commit change from `d9be210` to `da5ba45`. It
checked that a submit is still never retried after a timeout; that the stand-in's 2 s per try inside 7 s is
unchanged; that the verdict is still the only call between a nonce's issue and its presentation; that the worst step
paths (S4 about 230 s, B8 about 200 s, about 90 s to `ready`) fit the new windows; that the fault-injection hook acts
only with a mock ledger and a faults file, both of which a counted run refuses, and writes no entry of its own; and
that nothing new reaches the verifier. The retry, relay and client test files pass 26 of 26. The reviewer concluded
that `da5ba45` can be pinned, with no blocker. The review's findings will be added to the repository's review notes
with the results after the run.

dev-re4 ran on Testnet from 14:20 to 14:35 India time at tools commit `6f78c1a` with the pinned kernel and boot image.
The harness, the offline verifier and the online re-check all exited 0: P1 0, P2 0, nothing lost, no aborted boot,
no deviation, 0 mismatches online. It logged 295 requests (272 to s.altnet, 23 to honeycluster), with a slowest reply
of 2,481 ms, and no `rpc_try` or `faucet_try` entry, so no request needed a retry. It ran before the four later
commits, so the rule for counted boot 1 rests on dev-re5.

At `da5ba45` the host-tools engineer also runs one boot against the mock ledger with injected errors: HTTP 503 and
`slowDown` on state reads, a 12 s hang on the stand-in's ledger read, late errors in the end-of-boot collection, and
an S2 state read delayed past 60 s. Counted boot 1 starts only if one more development boot on Testnet, dev-re5, at
`da5ba45fe8228538701bbf5e2577fced9f5d76ae` with the pinned kernel and boot image, verifies with exit 0, P1 0, P2 0,
nothing lost, no aborted boot, and an online re-check with 0 mismatches. The first entry of the run journal carries
the results of dev-re4, the injected-error boot and dev-re5, with every `rpc_try` and `faucet_try` entry they logged.

From this correction on, "this amendment's commit" in readings 18 and 21 and in section 5 means the commit that adds
this correction, and the harness at `da5ba45fe8228538701bbf5e2577fced9f5d76ae` does not change until the end of the
run. That commit is taken into `ledger-gate` by a normal merge, which keeps its hash, and the journal branch
`run-journal/stage1` is created from it.

The stage 1 design, revision 3.2, section 17, item 18, still names the superseded commit, and the design does not
describe the changes in 6.2 or the readings in 6.4. This correction takes precedence, and the design is updated
together with the results after the run.
