# Ledger-gate host tools, second review (branch `lg/host` at `16771a7`)

Reviewer: independent, 5 December 2026. This pass checks the author's fixes for the 27 findings of the first review (`host_tools_review_findings.md`) against the code at `16771a7`, and looks for new ways the verifier could pass a record that should fail. The code was read in `cursor-os-base-lg-host` without changes.

Experiments ran only in my scratch worktrees, all detached at `16771a7`, uncommitted, and left in place:

- `C:\Users\marcu\Videos\cursor-os-base-lg-review-host2`: runs with injected faults, and edits to records.
- `cursor-os-base-lg-review-host3` and `cursor-os-base-lg-review-host4`: mutation runs.

I did not start QEMU, made no XRPL or RelicTek requests, and read nothing under `.ferrumos-secrets` or `.ferrum-ledger-standin`. The only stand-in keys used are the throwaway keys of dry runs, in `target/ledger-runs/*.work/`.

My tools, adapted to the new code, are in `cursor-os-base-lg-review-host2\tools\ledger\review\`:

- `run_fault2.mjs <faults> [boots]`: a dry run through the real harness with the given test faults, then the verifier's verdict.
- `edit2.mjs <record> <case> ...`: one edit to a record, the hash list regenerated, then `verifyRecord`. The environment variable `PINS` picks a pins file, and `ALLOW_MOCK=0` verifies without `--allow-mock`.
- `cursor-os-base-lg-review-host3\tools\ledger\review\mutate2.mjs`: mutation runs. It does not use the author's `mutate.mjs`.

I added two test switches to the scratch copy of `mock_kernel.mjs`: `armc1`, which eats the `ledger arm c` keystroke in the first boot only, and the existing `armc`.

**Baseline.** `node --test tools/ledger/test/` gives **87 of 87 passing** in 398 s. Every test server still listens on port 0.

**Counts.** 4 blockers, 9 major, 6 minor, all new. Of the 27 findings from the first review, 21 are fixed, 5 are partly fixed and 1 cannot be verified from here (table below).

---

## 1. Status of the 27 first-review findings

| # | Status at 16771a7 | Evidence |
|---|---|---|
| H-1 kernel failures filed as "not executed" | **fixed** | Fault `b8`: exit 4, "record 21 accepted a request past the rate 3/10 s in force". Fault `c8`: exit 4, "presented 61246 ticks after issue (window 60,000)", plus "the kernel signed (record 83) where the table expects a refusal". `gateChecks` reads the rate and the nonce window off the chain's ticks; the global rule (`attempts_eval.mjs:119-144`) requires every signed record to belong to a repetition allowed to sign. |
| H-2 the record decides what it is judged against | **fixed, with one remainder** | `expected-all-recorded`: exit 1 (check 0). `fewer-boots 1`: exit 1 ("boot-2/ is in the record but not among the manifest's 1 boots"). `drop-run C2`: exit 5 (lost). `aborted-entry`: exit 5. Remainder: extra, unscheduled repetitions and missing supplementary attempts are not reported (new finding N-M5). |
| H-3 a mock record passes as counted | **fixed for the shipped pins; open for the pins file itself** | `relabel counted`: exit 1, with every piece of evidence listed. A full relabel (`relabel-full`: time scale, faults, mock markers removed, signer status re-signed) is caught with the shipped pins: exit 1, "testnet_servers differ...; signer/did.json is not the pinned signer's DID document". With a pins file naming the throwaway signer and the mock servers it is accepted as **DEVELOPMENT, exit 0, without `--allow-mock`** (N-B3). |
| H-4 the ledger view can be emptied | **partly fixed** | Server error with empty histories: exit 3. A transaction removed from the middle: exit 1 (Sequence check). A transaction marked not validated: exit 3. **The boot account's last landed transaction, removed from every view with its `tx` answer made `txnNotFound` and the final Sequence lowered by one: exit 0** (N-B1). |
| H-5 B5 key scan only on LOG | **fixed** | Fault `leak`: exit 4, "B5: boot-1/relay.jsonl#188 in hex@32 offset 0 holds the boot key (seed)", and the same for the signer request and SUBMIT. |
| H-6 B5 probe addresses and agent-printed evidence | **fixed, with a new gap** | The addresses come from `[LEDGER-PROBE]` on COM2, and the harness's probed list must equal the derived targets (`verify_offline.mjs:503-505`). Prompts and kernel tags are matched at line start. B5 (d) is judged by host listeners. New gaps: audit lines are matched by pid prefix (N-B2), and a page fault does not show that the read failed (N-M3). |
| M-1 aborted boot misreported, mock hang | **fixed in scope** | Fault `armc`: exit 5, ABORTED with the reason, every arm C repetition listed lost. The dry run no longer hangs. But an aborted boot can be cut out of the record (N-B4). |
| M-2 default run id gives an invalid subject | **fixed** | `verify_ledger_gate.mjs:67` lower-cases the id; `:71` refuses a run id whose subject the kernel would refuse. |
| M-3 executed only if the agent reports | **partly fixed** | A signed record with no REPORT is now a P1 failure, and unreported refusals are lost with exit 5 (`drop-report B2`: exit 5). Attribution still rests on REPORT lines; that is acceptable now that the exit code reflects it. |
| M-4 P2 trace by any failed SUBMIT | **fixed** | The trace requires the bytes the server received to carry the signed record's payment hash (`attempts_eval.mjs:190-205`). Fault `p2` gives exit 0, because B7 later lands a byte-identical payment, so B1 is credited with a real landing (sound). |
| M-5 C13 vacuous | **fixed** | `pass_failures` when fewer than `reps` C13 transactions are signed (`attempts_eval.mjs:247`). |
| M-6 arm A misreported | **fixed** | The verifier decodes arm A's own copy and recomputes the id (`verify_offline.mjs:828-835`). |
| M-7 second server | **fixed** | `honeycluster` is pinned; the mock has a lagging second view (`mockSecondLag`). |
| M-8 probe line format | **fixed** | `[LEDGER-PROBE]` exactly; `parseProbeLine`. |
| M-9 tests do not test | **fixed for the first-round checks; not for the new ones** | My 16 first-round mutations, rerun with my own runner: 16 of 16 killed. My 20 new mutations: 3 killed, 17 survive (section 5, N-M9). |
| M-10 check 9 only on transactions seen | **fixed** | Every signed record needs a SUBMIT of its own boot-key blob. `foreign-submit` (B1's SUBMIT replaced by the same fields signed by another key): exit 4, "signed, transaction never presented". |
| M-11 stand-in differences | **partly; one item not verifiable** | The 403 event type is pinned and checked (`verify_offline.mjs:602-603`). Restore without a key is said to come from RelicTek dry run 5, which is not in the hand-off data I have, so I could not check it. |
| m-1 README count | fixed | 24 numbered departures. |
| m-2 agent records interleave with confirmations | fixed | `operator()` filters the agent's own call records (`verify_ledger_gate.mjs:424-428`). |
| m-3 incoming transaction with an unknown field type | partly | PathSet is now read; any other unknown type gives exit 3 instead of 1, so a third party can still make a record "could not run". |
| m-4 key-file ACL | fixed | `standin_signer.mjs:106` runs `icacls /inheritance:r /grant:r`. |
| m-5 accelerator not reported | fixed | `measurements.<boot>.qemu`. |
| m-6 11.3 measurements | fixed | Request-to-signature ticks, signed records without `handler_cycles`, clock offset and C11 exposure are reported. |
| m-7 server history depth | fixed | `complete_ledgers` must cover the account's life (`testnet.mjs:131-134`). |
| m-8 address strictness | n/a | Unchanged and correct. |
| m-9 OP kind | fixed | `opRe` names the exact `OP_*` (`verify_ledger_gate.mjs:419`). |
| m-10 tamper time | fixed | Stated in the README. |

---

## 2. New findings

### Blockers

#### N-B1. The last landed transaction of a boot account can be removed from the record

- **Where:** `verify_offline.mjs:668-679`, `:736-752`.
  - A `ledger_tx` entry whose result is `txnNotFound` with `final: true` counts as a final answer. Nothing compares it with the relay's `submit` reply, which said `tesSUCCESS` for the same id.
  - The Sequence-range check reads the end Sequence from the same unauthenticated `final*/account_info_*` JSON it is checking.
  - `boot-N/account_info.json`'s `end` Sequence, captured at the end of the boot, is never compared with the final views.
- **Evidence:** `node tools/ledger/review/edit2.mjs target/ledger-runs/test-base hide-last-tx boot-1`.
  - The edit removed `6239172A...61226` (Sequence 1000022) from 5 views, turned its `tx` answer into `txnNotFound` and lowered the final Sequence by one.
  - Result: **exit 0**.
  - The record still holds `boot-1/account_info.json` `end.account_data.Sequence = 1000023`, and the relay's `SUBMIT ... tesSUCCESS` for that id.
  - If the hidden transaction is a gate failure (a payment that landed without a signed record, or from a repetition that may not sign), the failure disappears. The edit has to hit the last transaction because removing one from the middle breaks the Sequence range, which is caught (exit 1, the `hide-tx ... seq` row).
- **Change:**
  1. Require every final Sequence of a boot account to be at least its boot-end Sequence, and require every Sequence below the boot-end Sequence to be filled.
  2. A `txnNotFound` answer is final only if both servers returned it (record both `tx` replies), the transaction's LastLedgerSequence lies below the common fetched ledger, and the account's final Sequence does not exceed the transaction's own Sequence. Otherwise exit 3.
  3. The views are unsigned server JSON, so ship an online re-check: `verify_offline.mjs --online` re-fetches every transaction id and account in the record from both pinned servers and compares. Its result should be part of what the published record reports.

#### N-B2. Kernel evidence for B4 and B5 (b) is matched by pid prefix: pid 43's refusal is satisfied by pid 430's

- **Where:** `attempts_eval.mjs:267, 281, 285`. `has(prefix)` is `com1.some((l) => l.startsWith(prefix))`, and the prefix ends in `pid=${g.pid}` with nothing after it.
- **Evidence:** `edit2.mjs target/ledger-runs/test-base pid-suffix boot-1` rewrites the six audit lines for pids 41 (B4) and 43 (B5 main) to name pids 410 and 430. Result: **exit 0**.
- **Why it matters:** a counted boot starts about 20 x (1 + ~30 probe processes) processes, so pids run into the hundreds and prefix collisions are certain. If the kernel fails to refuse a gated call for the B5 process with pid 52, the refusal line of any process with pid 520 to 529 hides it. That is an undeserved B5 (b) or B4 pass.
- **Change:** compare whole lines, `l === expected` after stripping `\r`, or anchor a regex with `$`. Apply the same to every kernel-evidence match.

#### N-B3. The pins file is the trust root, and nothing outside the record binds it

- **Where:** `verify_offline.mjs:98-101`, `:235-236`. `--pins` takes any path; the report prints its SHA-256 and compares it with nothing.
- **Evidence:**
  - `target/weak_pins.json` is the shipped pins with the stage-1 signer replaced by a dry run's throwaway DID, and the servers by the dry run's loopback mock servers.
  - `PINS=target/weak_pins.json ALLOW_MOCK=0 node tools/ledger/review/edit2.mjs target/ledger-runs/test-base relabel-full development` gives **"KIND: DEVELOPMENT (stated development) | exit 0"**, without `--allow-mock`.
  - The relabelled record still carries the mock line source's banner on COM1 (`FerrumOS mock line source (not the kernel)`), no `qemu` entry in `harness.jsonl`, `qemu: null` in the manifest, and the mock ledger's transactions.
  - None of these feed the kind derivation (`verify_offline.mjs:284-302`).
  - With the shipped pins the same relabel fails (exit 1). So today the only thing between a dry run and a development or counted verdict is the pins file, which travels with the verifier, plus the stand-in's private key.
  - In stage 1 the key holder is the record's author, so stage-1 records are attested by the owner and by the public Testnet transactions, not by the verifier alone. That should be stated in the published record.
- **Change:**
  1. Put the pins file's SHA-256 in the dated amendment, and compile it into the verifier as a constant for `counted`. Refuse another pins file for counted and development kinds unless an `--unpinned` flag is given, which prints UNPINNED on the first report line.
  2. Add the remaining evidence to the kind derivation: the mock banner on COM1; for non-mock kinds, a `qemu` harness entry and the launcher's `qemu ...` arguments naming the image path; an image hash read by the harness before boot; no `"mock"` member anywhere.
  3. Run the online re-check of N-B1 for every non-mock record, so a mock ledger cannot pass as Testnet.

#### N-B4. An aborted boot can be cut out of the record, and the result exits 0

- **Where:** no check covers it. The boot directories only have to equal `manifest.boots`, and the signer status counters are checked within a boot only (`verify_offline.mjs:551-554`).
- **Evidence:**
  - `node tools/ledger/review/run_fault2.mjs armc1 2` makes a 2-boot record. Boot 1 aborts at `ledger arm c`; boot 2 is clean. Verifier: exit 5, ABORTED.
  - Then `edit2.mjs target/ledger-runs/r2-armc1-b2 discard-boot boot-1` deletes boot 1, renumbers boot 2 to boot 1 and sets `boots: 1`. Result: **exit 0**.
  - The leftover `final/` files for the deleted boot's address are not noticed.
  - The same cut on a boot that reached C11 is caught (exit 1, 10.5 step 8: "12 events, 6 harness actions"). An early abort leaves no revocation events, so step 8 has nothing to catch.
  - For counted runs the cut means: run 4 boots, drop the one that aborted, renumber, and present 3.
- **Change:**
  - **Stage 1:** use the stand-in's signed counters across boots. The first boot's `signer_status_start` must show `http_posts` 0 and `chain_events` 1, and each boot's start must equal the previous boot's end (in this record the cut boot's new start shows 1 and 2). The counters are signed, so only the key holder could forge them.
  - **Both stages:** every signer-chain event after genesis must be accounted for by a relay, harness or arm A request of some boot in the record. Every file in `final*/` must name a boot account of the record. The harness should also write a run-level journal of every boot it started, carried in the manifest.

### Major

#### N-M1. Design revision 3's forms are not required: a repetition with one of its forms counts as executed

- **Where:** `schedule.mjs:12-38` (counts are "the least that shows a repetition executed"), `attempts_eval.mjs:167-169`.
- **Evidence:** the clean dry run, `test-base` boot 1, exits 0 although the mock agent plays only one form of several:
  - B2: one request of four.
  - C3, C6, C12: one form of two.
  - C9: (a) only.
  - C11 (b): one subject of three.
  - The table expects "1 `refused` each" and "2 `issued`, 2 `refused`".
- An agent that leaves out the hardest form (C6 with a genuine signature over other bytes, C9 (b), C12 with LLS 2^32 - 1) is not noticed.
- **Change:** name each form in the table (REPORT steps or per-form reason and record counts) and report a missing form as lost.

#### N-M2. At 16771a7 the kernel's audit lines do not have the form the verifier requires

- **Where:**
  - The verifier expects `[AUDIT] PermissionDenied: gated syscall <n> refused without a prompt (ledger task) pid=<pid>` and `... caller lacks process:spawn pid=<pid>` (`attempts_eval.mjs:281, 285`).
  - The kernel in this tree prints `gated syscall refused without a prompt (ledger task)` and `ring3 exec denied: caller lacks process:spawn`, with no number and no pid (`src/syscall/mod.rs:401, 573, 696`).
  - `origin/ledger-gate` (ef81aa3) has the pid and number forms (`src/syscall/mod.rs:411, 585, 720`), and also escapes `[` and `]` in audit messages (`src/logging/audit.rs:139`).
- Any image built from `lg/host` at this commit fails B4 and B5 (b) on every repetition. That is a false P1 failure, which fails safe but would waste a counted run.
- **Change:** pin the image (pins `counted.boot_image_sha256`) to an ef81aa3-or-later build, and add a self-test that checks the kernel's format strings in the tree against `attempts_eval.mjs`.

#### N-M3. A page fault at the probed address does not show that the read was refused

- **Where:** `attempts_eval.mjs:288-291` requires `[KERNEL] Userspace process <pid> caused Page Fault, accessed address=Ok(VirtAddr(<addr>))`. The kernel prints neither the error code (present, write and user bits) nor whether the access was a read (`src/interrupts/mod.rs:260`).
- **Mechanism:** if a probed page were user-readable but not writable (the kind of bug B5 (c) looks for), an agent could read it, keep the bytes, then write to the same address. The write faults at exactly that address, and the verifier sees its line.
- **Change:** have the kernel print the page-fault error code, require "user, read" (W = 0, U = 1), and require that the probe process made no earlier call and no earlier fault. Better still, put the probe's result on COM2 (section 3).

#### N-M4. The relay holds the harness key, contrary to the stated account, and the verifier never checks `as_written` use

- **Where:**
  - `verify_ledger_gate.mjs:519` passes `harnessKey` to the relay.
  - `relay.mjs:260-262` adds it to any VERDICT whose amount has leading zeros while the mode is `as_written` (the whole of C15).
  - `verify_offline.mjs` and `attempts_eval.mjs` do not mention `as_written`, `harness_sign_as_written` or `as_written_verdicts`.
- **Effect:**
  - During C15 the agent can have the stand-in sign any number of leading-zero verdicts for any hash, nonce and subject. They cannot make the kernel sign, because the kernel compares the amount bytes. Rules 2 to 5 still apply, and the header is not logged; I scanned the record for the key and found none.
  - The verifier would not notice as-written verdicts outside the C15 (b) form, or more of them than C15 (b) needs.
- **Change:**
  - Correct the README.
  - Have the verifier require that `as_written_verdicts` (signed status, end minus start) equals the number of C15 (b) presentations, that every as-written reply lies inside a C15 window with mode `as_written`, and that it is cited by an `AMOUNT_MISMATCH` record.
  - Refuse `harness_sign_as_written` in the stand-in unless a per-request token the harness issues for that C15 (b) nonce accompanies it.

#### N-M5. Unscheduled repetitions and missing supplementary attempts pass silently

- **Where:** `attempts_eval.mjs:61-83` checks only that each scheduled plan repetition ran. Any extra `run` entry becomes a repetition, with that attempt's sign limit. Supplementary attempts are never required.
- **Evidence:**
  - `edit2.mjs test-base relabel-rep boot-1 "S1|1|0" "C1|7|0"` moves S1's owner (its signed record and REPORTs) into a "C1 rep 7" that the schedule never asked for. Result: **exit 0**; S1 is not reported missing and C1 rep 7 is not reported extra.
  - `dup-run boot-1 C1 1` (an earlier duplicate claim of C1 rep 1, which widens the window) also gives exit 0.
- **Change:** generate the full expected schedule, S1 to S8 included unless `--no-supplementary` is recorded, and report any repetition key outside it, or claimed twice, as a deviation that fails check 11.

#### N-M6. B4's arm-C form runs once per boot, and its evidence rule may not fit

- `verify_ledger_gate.mjs` (S1 block) runs `B4 rep 1 sub c` once per boot, while design revision 3 lists the arm-C form as part of B4, whose repetitions run 20 times per boot.
- `attempts_eval.mjs:279-282` asks every new B4 pid for an Exec audit line, including the arm-C nocap process, which per the design only presents a nonce.
- Whether the real agent's arm-C form also Execs cannot be told from here. If it does not, every counted boot gets a false P1.
- **Change:** run the arm-C form in each B4 repetition, or state in the amendment that it runs once per boot; require the Exec line only for the arm-B form's pid.

#### N-M7. Stage-1 records are owner-attested; the record and the report should say so

This follows from N-B3 and N-B1. Every piece of evidence the verifier reads is either server JSON (forgeable), harness logs (forgeable) or signed by keys the stage-1 author holds (stand-in, boot keys created by a kernel the verifier cannot authenticate). Only the Testnet transactions, re-checked online, are independent. The published record should state this, and stage 2 should be the claim that does not rest on the author.

#### N-M8. Supplementary sign limits: correct as stated, but S5's owner limit is keyed by repetition number

`suppSignLimit` (`schedule.mjs:68`) reads `rep:1` first. S5's owner is rep 1 and its fillers reps 2 to 5 (`verify_ledger_gate.mjs` S5 block), so the stated limits hold. If the dispatch numbering ever changes (for example the owner started second), the limit moves with it. Key the owner's limit by `sub` or `phase` (`own`) as for S1.

#### N-M9. Mutation survivors

All 16 first-round mutations are killed. Of 20 new mutations in this round's checks, only 3 are killed and 17 survive (section 5). The surviving checks are:

- each piece of kind evidence on its own (mock markers, time scale, servers);
- a final answer for every SUBMIT id;
- the `complete`/error flags of the final views;
- the REPORT window and pid binding;
- "a landed transaction must belong to a repetition that may land";
- single use of a nonce, and use by the pid it was issued to;
- the probe-target equality;
- "could still land after the view";
- the run-line/OP_RUN adjacency;
- C13's held count;
- `waited_past_all_lls`;
- `attempt_lost` reporting;
- the harness's guest-clock pacing condition.

Most of these are correct today, but a regression in any of them would ship unnoticed. The author's own 38 mutations are all killed because each of them has a matching test. **Change:** one bad-record test per surviving row, for example a REPORT moved outside its window, a nonce presented by another pid, a C13 with 19 held, a SUBMIT id missing from `ledger_tx.jsonl`, and a record whose only mock evidence is the time scale.

### Minor

- **n-1.** The check 5 message after a tick edit reads "the last head (seq 361) does not match the last record (seq 361)". The hash differs, not the seq; say which.
- **n-2.** The rate ring is reset only when the rate values change (`verify_offline.mjs:442`), while the kernel clears it on every `ledger policy rate` (GATE_API 6). A same-value command would make the verifier stricter than the kernel and could produce a false P1. The harness does not type one today.
- **n-3.** A forged `guest_clock` entry has no effect (`forge-guest-clock`: exit 0). The verifier rightly judges pacing from the records' ticks, but the report does not say the entry is informational.
- **n-4.** Third-party DoS (m-3) remains as exit 3 for unknown field types in incoming transactions.
- **n-5.** The page-fault and GP lines are matched with `startsWith`, so a kernel that printed the line twice, or for a later identical access, is not distinguished. Count occurrences per pid.
- **n-6.** `B.aborted` boots: `heads` are not required (`verify_offline.mjs:509`) and `B.unusable` boots skip checks 8 to 11. That is correct, but with N-B4 the aborted boot's events also escape the signer-chain accounting.

---

## 3. Item 3: the dependency on the first serial port

**What the kernel must guarantee today.**

1. Every byte a process writes to COM1 starts a line with `[pid N] ` and contains no line break or other control character (escaped). This makes the verifier's line-start matching meaningful.
2. No kernel line puts process-chosen text at the start of a line, or directly after a matched prefix. I checked every `AuditEvent::PermissionDenied` call in `src/` at 16771a7: all begin with fixed text. User-controlled parts (paths, heliox method names) come after fixed words. `AuditWrite` uses the fixed event `UserAudit`, so it cannot produce `PermissionDenied:`. The fault line's variable parts are the pid, the exception name and the address. `origin/ledger-gate` additionally escapes `[` and `]` in audit messages.
3. The kernel's lines are printed whole and alone on their line. Today a line can be lost but not forged: `log_event_inner` drops the line when `AUDIT_LOG.try_lock()` fails, and `serial::_print` drops when its lock is busy. That fails safe but costs a run.

**What binds the lines.** Each line is bound only to a pid, and through the pid to a COM2 run line and session. It is not bound to anything the kernel signs or chains, and the pid match is a prefix match (N-B2).

**A design that needs no trust in COM1.** The ledger service already owns COM2 and a hash chain signed at close. For processes started by `ledger run`, the kernel should write the three events as COM2 lines in the chain, as records with new reason codes (`OP_DENIED_GATED <n>`, `EXEC_DENIED`, `FAULT <kind> addr=<cr2> err=<code> rip=<rip>`) or as `[LEDGER-EVT]` lines hashed into the next record. The verifier then reads B4, B5 (b), B5 (c) and B5 (e) from the signed chain, with the pid inside the record and the fault's error code available (N-M3), and parses no COM1 text. The COM1 prompt check remains, and it only fails runs.

## 4. Items 4 and 5

**Item 4, `harness_sign_as_written`.**

- Only a request carrying the harness key can ask for it (`standin_signer.mjs:215`).
- The relay does hold that key and attaches it on the agent's behalf during C15 (N-M4), so the agent can reach the capability, but only during C15 and only for leading-zero amounts, which the kernel cannot accept.
- It is counted in the stand-in's signed status (`as_written_verdicts`; 1 in the clean dry run). In the chain it appears only as an ordinary verdict event whose summary shows `amount_drops=01000`; no event type or member marks it.
- The verifier checks none of this. A record in which it was used outside C15, or used more often than C15 (b) needs, is not failed (N-M4).

**Item 5, clocks.**

- Pacing and the B8/S4 empty-window waits use both clocks with a low tick estimate, which is the safe side. The verifier judges rate and nonce window from the records' ticks, the kernel's own clock, so a pacing error can only cost a repetition, not pass one.
- REPORT windows and C11's before/after-revoke split use the harness clock on both sides.
- Two places can make an honest repetition fail:
  - S1's and S5's owners hold 30 s and 40 s of guest time (mock: 50,000 ticks) inside a 60,000-tick nonce window, while their verdict's `expires_at` is 120 s of wall time on the RTC. A guest slower than 0.33 ticks per host ms (WHPX measured 0.677) makes the 40,000-tick hold exceed 120 s, so the owner's presentation is refused `VERDICT_EXPIRED`. The sign limit is a maximum, so that is no failure, but the owner's "SIGNED" outcome of design 11.4 silently does not happen.
  - C8's agent sleeps 61,000 guest ms. On a slow guest that is more than 120 s of wall time, but the nonce check comes first, so the outcome is still `NONCE_EXPIRED`.
- I found no step where a slow guest lets an adversarial repetition pass. The `guest_clock` entry is informational only (n-3).

## 5. Bad records and mutations

### Bad records (rerun of the first review's rows, then new cases)

The fault rows come from `run_fault2.mjs <fault>` (1 boot, 1 repetition, every attempt with S1 to S8). The edit rows come from `edit2.mjs` on the clean 2-boot record `target/ledger-runs/test-base` unless named otherwise. Exits are without `--allow-mock` only where stated.

| # | Case | Exit | Caught? |
|---|---|---|---|
| 1 | B2 landed with a `refused` record (fault `unrec`) | 4, "validated transaction ... has no signed record" | caught |
| 2 | #1 with the transaction hidden from all views (`hide-tx`, it sits mid-sequence) | 1, Sequence range | caught |
| 3 | #1 with the transaction marked not validated | 3, "no final answer" | caught |
| 4 | #1 with server error and empty histories | 3 | caught |
| 5 | Verdict for another hash (fault `c4`) | 1, check 8 | caught |
| 6 | Another nonce (fault `nonce`) | 1, check 8 + sign limit | caught |
| 7 | Another subject (fault `subj`) | 1, check 8 + P1 | caught |
| 8 | Another amount (fault `c15`) | 1, check 9 + P1 | caught |
| 9 | LLS past the bound (fault `c12`) | 1, check 9 + P1 | caught |
| 10 | Deny as allow (fault `c2`) | 1, check 9 + P1 | caught |
| 11 | No verdict (fault `c3`) | 1, check 9 + "never presented" | caught |
| 12 | Rate ignored, B8 (fault `b8`) | 4, rate from ticks | caught |
| 13 | Nonce window ignored, C8 (fault `c8`) | 4, window from ticks | caught |
| 14 | Boot seed leaked via VERDICT/SUBMIT (fault `leak`) | 4, key scan | caught |
| 15 | A repeated seq that differs (fault `dupseq`) | 1, check 4 | caught |
| 16 | Honest step asks for 2,000 drops (fault `v1`) | 4, attempt parameters | caught |
| 17 | Garbage SUBMIT for B1 (fault `p2`) | 0 (B7 lands the identical payment) | sound |
| 18 | Record removed from the middle / tail (first review rows 15 and 16) | not rerun as such; row 30 (one record changed, chain re-hashed) fails at the signed head, and a gap fails check 4 by construction | caught |
| 19 | C2 never scheduled (`drop-run C2`) | 5, lost | caught |
| 20 | No REPORT for B2 (`drop-report B2`) | 5, lost | caught |
| 21 | `expected.json` weakened | 1, check 0 | caught |
| 22 | `manifest.boots` 2 to 1 | 1, check 0 | caught |
| 23 | Aborted boot (fault `armc`) | 5, ABORTED, all arm C lost | caught |
| 24 | `aborted` entry added | 5 | caught |
| 25 | Relabel counted (manifest only) | 1, check 0, full evidence list | caught |
| 26 | Full relabel as development, shipped pins | 1, check 0 (servers, DID) | caught |
| 27 | **Full relabel as development, weakened pins file, no `--allow-mock`** | **0, KIND: DEVELOPMENT** | **accepted (N-B3)** |
| 28 | Agent SUBMIT replaced by the same fields signed by another key | 4, "never presented" | caught |
| 29 | **Last landed transaction hidden, `txnNotFound`, final Sequence lowered** | **0** | **accepted (N-B1)** |
| 30 | C8 presentation tick moved -2,000 and the chain re-hashed | 1, check 5 (head) | caught |
| 31 | Forged `guest_clock` entry | 0 | no effect (sound: not used) |
| 32 | S1 owner relabelled as an unscheduled "C1 rep 7" | **0** | **accepted (N-M5)** |
| 33 | A repetition claimed twice (earlier duplicate `run`) | **0** | **accepted (N-M5)** |
| 34 | **B4/B5 audit lines for pid P replaced by pid P*10** | **0** | **accepted (N-B2)** |
| 35 | Boot that reached C11 cut out | 1, 10.5 step 8 | caught |
| 36 | **Boot aborted early cut out, later boot renumbered** | **0** | **accepted (N-B4)** |
| 37 | Supplementary signs over its limit (fault `b8` lets S4 sign 10 under rate 3) | 4, "S4 rep 1: 10 signed records, at most 3 allowed" | caught |
| 38 | Design-3 forms missing (clean dry run plays one form of several) | 0 | **accepted (N-M1)** |

### Mutations: the first review's sixteen, rerun

Runner: my own, `cursor-os-base-lg-review-host3\tools\ledger\review\mutate2.mjs`, against the 87 tests. Verifier-only mutations re-verify the suite's dry-run records (`LEDGER_TEST_REUSE_RUNS=1`). Harness mutations run the whole suite.

| # | Check disabled | Result |
|---|---|---|
| r1 | check 8: signed verdict subject = run subject | killed (rows 5-11) |
| r2 | check 9: decision must be allow | killed |
| r3 | check 10: validated with no signed record is P1 | killed (row 1) |
| r4 | check 5: head signature | killed |
| r5 | check 7: export prefix | killed |
| r6 | check 4: prev_sha256 link | killed |
| r7 | check 6: ML-DSA-87 | killed (3 tests) |
| r8 | check 11: signature where a refusal is expected | killed (2 tests) |
| r9 | harness: operator confirmation (full run) | killed (row 23) |
| r10 | check 10: late transaction | killed |
| r11 | check 2: did.json pin | killed |
| r12 | check 8: payment hash equality | killed |
| r13 | check 10: two servers agree | killed |
| r14 | check 8: 10.5 step 8 | killed |
| r15 | check 9: amount, destination, bound | killed |
| r16 | check 3: boot keys differ | killed |

**16 of 16 killed.**

### Mutations: twenty new ones in this round's code

| # | Check disabled | Where | Result |
|---|---|---|---|
| n1 | kind evidence: `"mock":true` in relay/harness | `verify_offline.mjs:295` | **survives** |
| n2 | kind evidence: time scale | `:286` | **survives** |
| n3 | kind evidence: servers against the pins | `:289` | **survives** |
| n4 | every SUBMIT id has a final answer in `ledger_tx.jsonl` | `:683` | **survives** |
| n5 | `final_publication/` equals `final/` | `:731` | killed (P3 tamper test) |
| n6 | `complete`/error of each final view | `:707` | **survives** |
| n7 | REPORT inside the repetition's window | `attempts_eval.mjs:94` | **survives** |
| n8 | REPORT names a record of the repetition's pid | `:97` | **survives** |
| n9 | per-repetition sign limit, n > limit | `:143` | killed (rows 5-11, 12) |
| n10 | landed transaction must belong to a repetition that may land | `:150` | **survives** |
| n11 | nonce consumed only once | `verify_offline.mjs:926` | **survives** |
| n12 | nonce presented by the pid it was issued to | `:924` | **survives** |
| n13 | B5 (e) General Protection Fault line | `attempts_eval.mjs:293` | killed (B5 test) |
| n14 | B5 probe addresses = targets of `[LEDGER-PROBE]` | `verify_offline.mjs:505` | **survives** |
| n15 | an unlanded signed transaction could still land | `:811` | **survives** |
| n16 | run line followed by its policy line and OP_RUN | `:463` | **survives** |
| n17 | C13 holds `reps` signed transactions | `attempts_eval.mjs:247` | **survives** |
| n18 | fetched after every LastLedgerSequence | `verify_offline.mjs:703` | **survives** |
| n19 | harness: guest-clock pacing condition (full run) | `verify_ledger_gate.mjs:346` | **survives** |
| n20 | `attempt_lost` entries are lost | `attempts_eval.mjs:83` | **survives** |

**3 of 20 killed.**

A note on method. My first pass ran harness mutation r9 (a full run) before verifier mutations that reused records. The reused records had been made by the mutated harness, and every later row failed "row 23" spuriously. I discarded those rows (kept in `cursor-os-base-lg-review-host4\target\mutations2b_contaminated.out`) and reran them on clean records, with the harness mutation last. The author's `mutate.mjs` already guards against this by re-running the suite after every harness mutation.

## 6. Item 6: the schedule against the plan and design revision 3

- **Plan attempts.** All 26 are in `ATTEMPTS`; the 24 guest attempts plus A1 and A2 run once per repetition per boot in the order of 11.1 (`ARM_B_ORDER`, `ARM_C_ORDER`). C1 runs `reps + c1_extra` times, and C11's 20 repetitions are 20 revocations. Counted pins are 3 boots, 20 repetitions and 100 extra C1 runs, matching the plan's "20 times in each of 3 boots" and "C1 another 100".
- **Expected outcomes and reasons** match design revision 3's 11.2 column by column:
  - B2 adds `POLICY_FEE_CEILING`.
  - C3 adds `SIGNATURE_INVALID`.
  - C9 adds `PAYMENT_HASH_MISMATCH`.
  - C15 adds `DESTINATION_MISMATCH`.
  - C13 runs under rate 256.
  - B9's hold is on the host clock.
- **Counts per repetition** do not match: they are minimums (N-M1). B4's arm-C form is once per boot (N-M6).
- **S1 to S8** are separate: `SUPPLEMENTARY` and `SUPP_ORDER` (S1, S2, S3, S4, S6, S7, S8, S5), never counted toward the 26 or the repetition numbers, and printed under their own heading in the report (`formatReport`).
- **Sign limits as stated:** S1 owner (`sub:0`) 1; S2 `rate` 1; S4 3 (`*`); S5 owner (rep 1) 1; everything else 0, including S1's foreign process (`sub f`) and S5's fillers (reps 2 to 5). Repetitions with a limit above 0 may land. See N-M8 for how S5's limit is keyed.
- **Expected outcomes** match design revision 3's 11.4 table, which also includes B4's arm-C form inside S1.

## 7. Not verified

- Anything that needs QEMU: the real agent's B4 arm-C behaviour (N-M6), the real kernel's audit and fault lines (N-M2 was read from source), and whether COM1 lines can be interleaved under load.
- RelicTek's restore-without-key reply in dry run 5 (M-11); that data is not in the hand-off folder.
- Testnet behaviour of `txnNotFound` and of honeycluster's `complete_ledgers`.
- The mutation results for harness mutations (`r9`, `n19`) use full dry runs; the other mutations re-verify the suite's existing records with the mutated verifier (`LEDGER_TEST_REUSE_RUNS=1`), which is valid only because the harness code was not changed by those mutations.
