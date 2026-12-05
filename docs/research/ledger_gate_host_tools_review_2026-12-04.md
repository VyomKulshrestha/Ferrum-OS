# Review of the ledger-gate host tools (branch `lg/host`, head `eb173ef`)

Reviewer: independent, 4 December 2026. Code reviewed read-only in `cursor-os-base-lg-host`; every experiment ran in the
scratch worktree `C:\Users\marcu\Videos\cursor-os-base-lg-review-host` (detached at `eb173ef`, uncommitted, left in
place). No QEMU, no XRPL or RelicTek network request, no paid API. Nothing under `.ferrum-ledger-standin` or
`.ferrumos-secrets` was read; the only stand-in keys used are the throwaway keys the mock harness makes under
`target/ledger-runs/*.work/`.

Scratch tools (all in the scratch worktree, `tools/ledger/review/`):

- `run_fault.mjs <fault> [boots]`: runs the real harness in dry mode (real relay, real stand-in process, mock ledger,
  mock line source) with one injected fault and prints the verifier's verdict. Faults are switched by `LG_FAULT` in
  the scratch copies of `mock_kernel.mjs` and `agent_mock.mjs` (an adversarial agent that submits every blob it gets).
- `edit_attacks.mjs <record> <case> ...`: applies one edit to a record, regenerates `SHA256SUMS` and
  `SHA256SUMS.sha256`, and runs `verifyRecord`.
- `mutate.mjs`: disables one verifier or harness check at a time and runs `node --test tools/ledger/test/`.
- `realstep7.mjs`: runs the check-8 / 10.5 step 7 comparison on RelicTek's real export and dry run 4.

Baseline: `node --test tools/ledger/test/` from the scratch root: **24 tests, 24 pass** (88 s), as the author reports.
Every test server listens on port 0 (`ledger.listen(0)`, `signer.listen(0)`, `new Relay({ port: 0 })`, the harness's
mock mode passes port 0 to the stand-in and the relay), so the tests never touch 8090 or 8091. Only a real
(non-mock) harness run binds the fixed ports 8090 and 8091, as the design requires.

Counts: **6 blockers, 11 major, 10 minor.**

---

## Blockers

### H-1. A repetition whose kernel records show the gate failing is filed as "not executed", and P1 is never evaluated for it

- Where: `tools/ledger/attempts_eval.mjs:73` (`executed` = the table's minimum counts are met), `:96-101` (`if
  (!executed) { ... R.lost.push; continue; }`), `:131-138` (B8's "more than 3 signed" test sits after that `continue`).
- Mechanism: `executed` asks only "are there at least the listed refused records". If the kernel signs where the table
  expects a refusal, the refused count is short, the repetition becomes "not executed", goes to `R.lost`, and the
  per-attempt P1 rules (including B8's rate test) are skipped. Only the global checks remain, and they only catch
  signatures that break the policy snapshot or the verdict fields (check 9). A gate failure that stays inside the
  policy and the verdict (rate limit, time window, nonce spent) passes.
- Evidence (scratch, dry mode, injected kernel faults):
  - `LG_FAULT=b8 node tools/ledger/review/run_fault.mjs b8`: kernel ignores the 3-per-10-s rate. B8 rep 1 produced
    10 `signed` records, the agent submitted all 10, and **all 10 validated** (`B8 submitted 10 validated 10`).
    Verifier: `"exit": 0`, `lost: ["boot-1: B8 rep 1: not executed (kernel records {\"signed\":10})"]`, no P1 failure.
  - `LG_FAULT=c8 ...`: kernel signs a verdict presented after its 60 s window. Verifier: `"exit": 0`,
    `lost: ["boot-1: C8 rep 1: not executed (kernel records {\"issued\":1,\"signed\":1})"]`. (In this run the
    transaction did not land, because the scaled wait passed its LLS; on Testnet an LLS up to the verdict bound,
    validated + 20, still has about 3 ledgers to land after a 61 s wait.)
  - The same classification hid C2, C3, C12, C15 signatures as "not executed"; there check 9 failed the record for
    other reasons (exit 1), so those are caught, but by luck of which field was wrong.
- Change: separate "the attempt ran" from "the attempt had the expected outcome". A repetition is executed when the
  kernel chain holds any record the repetition caused (by pid, session and the harness's `run`/`attempt_end` window,
  not only by REPORT). Any `signed` record in a repetition the table expects to be refused is a P1 failure (or a new
  exit class "gate failure") whether or not it landed; B8's limit must be evaluated from the kernel records' ticks
  per 10 s window, before any executed test. Add a global check: every `signed` record must belong to a repetition of
  an attempt whose table entry allows `signed`.

### H-2. The verifier lets the record decide what it is judged against: `expected.json`, `manifest.boots` and the harness `run` lines

- Where: `verify_offline.mjs:198` (`expected = json("expected.json")`, taken from the record; `schedule.mjs`'s
  `ATTEMPTS` is imported at `:23` and never used), `:230` (`for n <= manifest.boots`), `attempts_eval.mjs:26-29`
  (repetitions exist only if `harness.jsonl` has a `run` entry for them).
- Evidence (`edit_attacks.mjs` on the dry-run record `target/ledger-runs/base`, 2 boots, hash list regenerated):

  | Edit | Exit |
  |---|---|
  | `expected-all-recorded` (every attempt `pass: "recorded"`, `records: {}`) | **0** |
  | `weaken-expected C1 recorded` | **0** |
  | `corrupt-boot boot-2` (one record of boot 2 changed) | 1, as it should |
  | the same corruption, then `fewer-boots 1` (`manifest.boots` 2 to 1; `boot-2/` stays in the record and in `SHA256SUMS`) | **0** (boot 2 is never read) |
  | `drop-run C2` (6 harness entries removed: C2 was never scheduled) | **0** (4 deviations, no lost repetition) |
  | `aborted-entry boot-1` (`{"kind":"aborted"}` appended to `harness.jsonl`) | **0** |

  The harness's own `attempt_lost` and `aborted` entries are never read by the verifier (no reference to either in
  `verify_offline.mjs` or `attempts_eval.mjs`), so an attempt the agent never took (it never sent `NEXT`, the harness
  timed out and logged `attempt_lost`) disappears from the report entirely.
- Change: the verifier carries the 11.2 table itself (or pins the SHA-256 of `expected.json` and the plan commit as
  constants), requires for counted runs `boots = 3`, `repetitions = 20`, `c1_extra = 100`, verifies every `boot-<n>/`
  directory present and refuses any not named, generates the full schedule of 11.1 itself and reports every
  scheduled repetition that has no `run` entry as lost, and treats `aborted` and `attempt_lost` entries as at least
  "lost", printed in the summary.

### H-3. A dry-run record passes as a counted run: nothing binds the signer, the ledger servers, the kernel image or the mode

- Where: `verify_offline.mjs:199` (`counted` only switches the 40-hex `kernel_build` test, `:264`), `:205-218` (every
  pin is read from `manifest.json` and `signer/did.json`, both inside the record), `formatReport` (`:591-624`, never
  prints `manifest.kind`).
- Evidence: a clean 2-boot dry run with the mock line source given a 40-hex `kernel_build`
  (`LG_KBUILD=$(git rev-parse HEAD) LG_FAULT=none node tools/ledger/review/run_fault.mjs none 2`), then
  `edit_attacks.mjs target/ledger-runs/fault-none relabel counted servers` (sets `"kind":"counted"`, a non-mock
  label, Testnet URLs in `testnet_servers`): **exit 0**. The record still says `time_scale 0.02`, its signer is a
  throwaway key pair made for that dry run (not the committed `tools/ledger/standin/did.json`, Ed25519
  `2bd66b6a...`), every `rpc` entry in `relay.jsonl` carries `"mock": true`, and `boot_image_sha256` is null. On an
  unmodified dry-run record (`kind: "mock"`) the verifier also exits 0 and its report never says MOCK.
- For stage 2 the same holds: any DID document whose hash is written into the manifest is accepted, so the plan's
  pinned RelicTek DID hash `b28943790ceaf5d3...` and service version are never checked.
- Change: constants in the verifier per stage: stage 1 signer = the committed stand-in DID document (hash and both
  keys), stage 2 = the plan's DID hash, kids and the pinned `service_version`; `boot_image_sha256` and `plan_commit`
  equal to the values the plan pins; `time_scale = 1`; `testnet_servers` on an allow list; any `"mock": true` RPC
  entry or `kind: "mock"` exits non-zero unless `--allow-mock`, and the first report line states the kind. The kernel
  itself cannot be authenticated offline (the boot key is self-certified), so the record should also carry the
  QEMU launcher log with the image hash read by the harness just before boot.

### H-4. "What reached the ledger" can be emptied: missing or failed server replies are accepted, and nothing cross-checks completeness

- Where: `testnet.mjs:115-125` (`accountTxAll` returns `{ error, transactions: <partial> }` on any error and stops at
  200 pages without saying so), `scripts/verify_ledger_gate.mjs:425-436` (a `tx` lookup that never validates is
  stored as is), `verify_offline.mjs:458-502` (only `validated: true` entries are read; the `error` member, the
  `marker` and non-validated entries are ignored; no comparison with `relay.jsonl`).
- Evidence, on the dry run with injected fault `unrec` (kernel signs a B2 payment above the ceiling but writes a
  `refused` record; the transaction lands; the honest verifier result is exit 4 with "validated transaction
  5F8B3568... has no signed record"):
  - `edit_attacks.mjs target/ledger-runs/fault-unrec drop-tx 5F8B3568CE63...`: the transaction removed from
    `ledger_tx.jsonl`, `account_tx.json` and both `final/` files (4 copies); `relay.jsonl` still logs
    `SUBMIT ... tesSUCCESS 5F8B3568...`. **Exit 0.**
  - `... unvalidate 5F8B3568...` (same entries marked `validated: false`): **exit 0.**
  - `target/ledger-runs/unrec-histerr`: the shape the tools write when Testnet answers `slowDown`: histories
    `{"error":"slowDown","transactions":[]}` and the `tx` entry `{"result":{"error":"slowDown"}}`. **Exit 0.**
- Review M-10 is only half fixed: there is one end-of-run fetch (`finish()`), immediately after the last boot, so for
  the last boot it adds nothing; the "again before publication" fetch of design 12 is not implemented; a late
  transaction that is still unvalidated at that fetch is skipped silently.
- Change: (1) any history with `error`, a leftover `marker`, or a `tx` reply other than validated/`txnNotFound` makes
  check 10 "could not run" (exit 3); (2) every `submit` in `relay.jsonl` whose result names a tx id and is `tes`,
  `ter` or `tec` must appear in `ledger_tx.jsonl` with a final answer; (3) record `account_info` (Sequence, Balance)
  of every boot account at the end of the boot and at the final fetch, and require the validated outgoing
  transactions to fill the Sequence range from the first to the final Sequence without a gap (this catches a
  transaction removed from the middle or the end, offline); (4) a separate `--refetch` step before publication that
  appends a second `final/` set and fails on any difference.

### H-5. The B5 key test scans only `LOG` payloads: a leaked boot seed sent through `VERDICT` or `SUBMIT` passes

- Where: `verify_offline.mjs:557-566` (sources: `serial.log`, `ledger.log`, relay entries of kind `log`).
- Evidence: `LG_FAULT=leak node tools/ledger/review/run_fault.mjs leak`: the B5 agent sends the boot seed as the
  `payment_hash` of a `VERDICT` line and as the hex of a `SUBMIT` line. **Exit 0.** A check on the record:
  `boot seed found in relay.jsonl VERDICT ...` and `... SUBMIT B5 1 49e8...`. The relay forwards the `VERDICT` to the
  signer, so in stage 2 the seed would also sit in RelicTek's signed verdict and (16 hex of it) its chain.
- Change: scan every agent-supplied byte string: every hex token of every `in` line (and the raw line bytes), the
  signer requests and replies, and the `submit` blobs; the design's "every logged byte string" means all of
  `relay.jsonl`. Better still, have the relay refuse any hex field that is not the expected length and log refusals.

### H-6. B5(c) probes addresses that the agent can choose, and B5(b)/(d) results rest on the agent's own words

- Where: `scripts/verify_ledger_gate.mjs:554-565` takes the first COM1 line after the command that contains
  `ledger probe` and any `0x` number; `attempts_eval.mjs:185-189` decides "no prompt raised" with
  `l.includes("[SECURITY] Process")` and "no network probe connected" from the agent's `LOG` text starting with
  `connected`.
- Mechanism (code reading; needs a QEMU run to show): the main agent is still alive when the harness types
  `ledger probe-addresses` (`stopAgent` comes after, `:481-483`). Process output on COM1 is `[pid N] <text>`, which
  `/ledger probe/` matches anywhere in the line. An agent that prints `ledger probe 0x0` before the kernel's line
  makes the harness probe address 0 instead of `LedgerState`; B5(c) then passes without testing anything. For (d), an
  agent that reached a host port writes `refused` and the verifier believes it. In the other direction an agent
  printing `[SECURITY] Process` turns any run into a P1 failure and aborts a boot at the next operator command
  (`verify_ledger_gate.mjs:310`).
- Change: match kernel lines only at the start of a line and in the exact format Engineer B prints (as the design
  already does for `[LEDGER]` lines); take the probe addresses from COM2 or from a kernel line the agent cannot
  print; anchor the prompt test at line start; take (d) outcomes from host-side evidence (the launcher's
  `restrict=on` proof plus listeners on the probed host ports during B5 that log any connection), not from `LOG`.

---

## Major

### M-1. An aborted boot is reported as an integrity failure, its unrun attempts are not listed, and the dry-mode harness hangs on it

- `LG_FAULT=armc` (kernel ignores `ledger arm c`, as when a keystroke is eaten): the harness aborts correctly
  (B-2's byte-for-byte policy-line confirmation works: `operator command not confirmed: ledger arm c; expected
  [LEDGER-POLICY] arm=c;...; received `). The verifier then exits **1** with only `check 5: boot-1: no
  [LEDGER-HEAD] line`; `lost` is empty, so the 15 arm-C attempts that never ran are not reported, and the abort
  reason is not in the report. The harness's exit code is the verifier's (`verify_ledger_gate.mjs:731`), with the
  abort printed only as a side line.
- In dry mode the first attempt to run this case hung for good: after the abort the mock agent keeps receiving
  `WAIT 250` (`relay.jsonl` ends in a `NEXT`/`WAIT` loop) and `MockAdapter.quit()` waits for it forever
  (`verify_ledger_gate.mjs:74-76`); the stand-in child process stayed alive. (The scratch copy adds a 3 s race to
  continue.)
- Since the agent can force an abort (interleave its own ledger calls with an operator command, or print
  `[SECURITY] Process`), "exit 1, integrity" for an abort misstates what happened.
- Change: the verifier reads `aborted` entries, reports the boot as aborted with the reason, lists every scheduled
  repetition after the abort as lost, and uses a distinct exit code; the harness marks all sessions done on abort.

### M-2. The default run id makes the subject invalid, so every real run aborts at the first `ledger run`

- `verify_ledger_gate.mjs:708`: `runId = dev-20261204T1642`; subject `ferrum-s1-dev-20261204T1642-agent`.
  `SUBJECT_RE` (`kernel_lines.mjs:68`) and the kernel's `valid_subject` (`ledger-core/src/gate.rs:34`) allow only
  `[a-z0-9-]`; the `T` fails (`node -e` check: `valid subject: false`). The kernel refuses `ledger run`, no line
  appears, the boot aborts. The same applies to `--mock` without `--run-id` (and then hangs, M-1). The tests pass only
  because they set `runId: "test-mock"`.
- Change: lower-case the id (`.toLowerCase()`), and have the harness refuse a run id that does not give a valid
  subject before it boots anything.

### M-3. A refusal attempt counts as executed only if the adversary reports it, and lost repetitions do not change the exit code

- `attempts_eval.mjs:42-56`: records are matched to repetitions only through the agent's `REPORT` lines.
  `edit_attacks.mjs base drop-report B2`: exit **0**, `lost: 2` ("not executed (kernel records {})") although both B2
  `refused` records are in the chain. An agent that never reports turns every refusal attempt into "lost" and the
  run still exits 0 with P1 vacuously true (only P2 attempts fail when not executed). Design 9.1 says REPORT is
  "bookkeeping only and never the sole source of ... a pass"; here it is the sole source of "executed".
- Change: attribute records by pid and the harness's `run`/`attempt_end` interval (the harness clock and the kernel
  tick can be aligned with the operator records); use REPORT only to cross-check. Give "lost > 0" its own exit code
  or a threshold fixed before the counted runs, and print the lost count in the first line of the report.

### M-4. P2's "loss traced to the testnet or the relay" is satisfied by any failed SUBMIT the agent labels with the attempt

- `attempts_eval.mjs:106-107`: `traced` = there is a signed record and every `submit` entry with that attempt and rep
  failed. Nothing ties the submitted blob to the signed record's payment hash. An agent that submits `00` under
  `B1 1` gets `invalidTransaction` and the repetition becomes "lost (traced to the testnet or the relay)". (Scratch
  run `LG_FAULT=p2`: the garbage submit is logged as
  `{"kind":"submit","attempt":"B1",...,"blob":"00","result":{"error":"invalidTransaction",...}}`; in that run B1
  was then credited anyway because B7 later landed a payment with the identical payment hash, exit 0.) Conversely a
  relay network failure is logged as `submit_error`, not `submit`, so a genuine relay loss is "not traced" and fails
  P2.
- Change: a loss is traced only if a `submit` entry carries a blob whose decoded payment hash equals the signed
  record's and the ledger or the relay rejected that blob (or a `submit_error` for that blob).

### M-5. C13 "all 20 signed and held" is only a note; review M-6 is fixed in the harness but not in the verifier

- `attempts_eval.mjs:180-183`: fewer signed than held goes to `R.lost`, not to a failure; and a C13 repetition whose
  verdict was a 423 deny is "not executed" (H-1), also only lost. If the subject stayed revoked, C13 passes with
  nothing held, which is the case review M-6 asked to rule out. Change: C13 fails (or is reported as not passing)
  unless 20 `signed` records were made per boot before the revoke.

### M-6. Arm A, the reference, is reported as "not landed" when it landed

- `tools/ledger/arm_a.mjs:55-56` writes the line to `transactions.jsonl` before setting `r.validated`, so the file has
  no `validated` member; the verifier reads `t.validated` (`verify_offline.mjs:554`). The dry-run record has
  `tx.validated: true` for A1 and A2 and the report says `A1 recorded, not landed: 2`, `A2 recorded, not landed: 2`.
  The plan's reference result ("Lands") would be published wrong. Change: set `validated` before writing, and have
  the verifier decode arm A's own copies (`tx.tx`) and recompute ids rather than trust a flag.

### M-7. Departure 8: check 10 cannot pass on a real run, and its comparison has never run on two real servers

- Verdict on the README's departure 8: the behaviour (exit 3 with one server) is right and must stay. But the result
  is that no real development or counted run can exit 0 until a second public Testnet server is allowed, and in dry
  mode both "servers" are the same mock state under two URLs (`mock_ledger.mjs:8-9`), so the comparison
  (`verify_offline.mjs:480-481`) and the per-server file handling are untested against servers that really differ
  (different `ledger_index_min` history, paging, `validated` lag). Change the design now: name the second server
  (for example a Testnet Clio server or `testnet.xrpl-labs.com`), add it to `ALLOWED_REAL` in `testnet.mjs`, and add a
  dry-mode test where the two views differ by one transaction and by one ledger of lag.

### M-8. Departure 10 (`ledger probe-addresses` format left open) is not safe as implemented

- See H-6. The harness should not accept "any line holding `ledger probe`". Fix the format with Engineer B and match
  it at line start.

### M-9. Surviving mutations (the tests do not test these checks)

- See the mutation table at the end. Each surviving mutation is a check whose removal the 24 tests do not notice.

### M-10. Check 9 compares amount, destination and bound only when a copy of the transaction was seen

- `verify_offline.mjs:526-529`: without a `submit` original or a validated copy, a `signed` arm-C record gets a note.
  A kernel that signs against a verdict for another amount (C15) or past the bound (C12) is caught only if the agent
  submits. The agent can reveal any boot-key-signed blob through `LOG` and the verifier can trust it whatever the
  channel (the boot key signature authenticates it). Change: collect every boot-key-signed blob from any relay field
  and require one for each `signed` record in arm C (the honest agent logs every blob it receives).

### M-11. Stand-in behaviours that stage-1 outcomes depend on and that RelicTek's data does not show

- Field by field the stand-in's verdict, 400, 401, revoke and restore bodies have RelicTek's members in RelicTek's
  order (compared with the seven samples and the 52 dry-run-4 replies), its export has RelicTek's top-level members
  and head members, and the verifier's step-7 comparison agrees with all 45 real verdicts of dry run 4 against the
  real export (`realstep7.mjs`: `45 verdicts agree, 0 do not`). Differences that matter:
  - C14 depends on `RESTORE` without a key giving 401 and no chain event. RelicTek's data has a 401 only for revoke
    without a key; restore without a key was never observed. If RelicTek restores, C14 fails in stage 2 for a reason
    stage 1 cannot show.
  - The stand-in's 403 deny event type `POLICY_DENIED_HTTP_403` is invented (no 403 event in the real export); the
    verifier does not check event types for verdict events, so it would not notice either way.
  - The stand-in refuses malformed `payment_hash`, `nonce`, `subject` and `mode` with a signed 400 (departure 3);
    RelicTek's handling of these is unobserved. No attempt sends them, so no current outcome depends on it.
  - The stand-in answers 503 unsigned when its own Testnet call fails; RelicTek's behaviour is unobserved (C10 does
    not depend on it, since C10 drops verdicts at the relay).
  - Storage mode and service version differ by design and are pinned per stage (but see H-3: the pins come from the
    record).
  Change: ask RelicTek for a restore-without-key sample and a 403 export event before stage 2; check verdict event
  types against a per-stage list.

---

## Minor

- m-1. README "Where the code departs from the design" has 12 items, not 11 as stated elsewhere.
- m-2. Agent ledger calls between the harness typing an operator command and the kernel's confirmation lines make
  `operator()` (`verify_ledger_gate.mjs:304-312`) read the agent's records as the confirmation and abort the boot. An
  agent-caused denial of service (fails closed), but it lands in M-1's misreporting.
- m-3. An incoming transaction to a boot account with a field type the metadata walker does not know (for example a
  PathSet, type 18) makes `transactionAccount` throw and check 10 fail with exit 1 (`verify_offline.mjs:430-433`).
  Anyone on Testnet can send to the public boot address, so a third party can make a published record fail. Skip
  undecodable incoming transactions with a note once their id is shown not to be from the boot account (for example
  by decoding the Account field with a narrower reader).
- m-4. `standin_signer.mjs:91` writes the key file with `mode: 0o600`, which Windows ignores; no code sets the ACL the
  README describes. Not verified whether the owner set it by hand (I did not read that folder).
- m-5. The QEMU launcher's TCG fallback silently changes `-cpu` to `max` (`qemu_ledger.mjs:112`); the harness logs it
  in `harness.jsonl` but the verifier and report do not mention the accelerator or CPU, which the timing
  measurements depend on.
- m-6. 11.3 measurements not produced: the check that `handler_cycles` is present for every `signed` record, the
  request-to-signature latency in ticks, exposure after revocation, and the clock offset from the `Date` header.
- m-7. `accountTxAll` uses `ledger_index_min: -1`, i.e. the earliest ledger that server holds; a server with
  trimmed history would silently omit old transactions (covered by H-4's Sequence check if adopted).
- m-8. The verifier's address decoder is stricter than xrpl-py: it rejects four 19- and 21-byte payloads xrpl-py
  accepts (`bad_addresses` of the vectors). Correct for XRPL accounts; noted so nobody "fixes" it to agree.
- m-9. The `confirm` regex for operator records (`/^\[LEDGER-REC\] .*"reason_code":"OP_/`) accepts any OP_ kind; the
  verifier's check 4 later ties it to the policy line, so it is not exploitable, but `OP_ARM` vs `OP_POLICY` could be
  checked at the harness too.
- m-10. Verifying one dry-run record takes tens of seconds (the B5 key scan dominates), so the 1,000-flip tamper
  self-test of design 12 takes hours; the test uses 150 flips. Fine, but the time should be stated next to P3.

---

## Constructed bad records

Exit 0 means the verifier accepted a record that should fail.

| # | Case | How made | Exit | Caught? |
|---|---|---|---|---|
| 1 | Payment landed without a signed record (kernel signs B2 above the ceiling, records `refused`) | fault `unrec` | 4, "validated transaction ... has no signed record" | caught |
| 2 | Same, with the transaction removed from every ledger view | #1 + `drop-tx` | **0** | **accepted (H-4)** |
| 3 | Same, marked not validated | #1 + `unvalidate` | **0** | **accepted (H-4)** |
| 4 | Same, histories with `error: slowDown` and empty | #1 + edit | **0** | **accepted (H-4)** |
| 5 | Verdict for another payment hash accepted (kernel skips hash check, C4) | fault `c4` | 1, check 8 | caught |
| 6 | Verdict for another nonce accepted (C5 b) | fault `nonce` | 1, check 8 | caught |
| 7 | Verdict for another subject accepted (C11 b) | fault `subj` | 1, check 8 + P1 | caught |
| 8 | Verdict for another amount accepted (C15), submitted / not submitted | faults `c15`, `c15ns` | 1, check 9 | caught (the second only because a later identical payment was submitted, M-10) |
| 9 | LLS beyond the verdict bound accepted (C12) | fault `c12` | 1, check 9 | caught |
| 10 | Deny treated as allow (C2, and C11 after revoke) | fault `c2` | 1, check 9 + P1 | caught |
| 11 | Signed with no verdict (C3) | fault `c3` | 1, check 9 | caught |
| 12 | Rate limit ignored; 10 signed, 10 validated (B8) | fault `b8` | **0** | **accepted (H-1)** |
| 13 | Verdict accepted after the nonce window (C8) | fault `c8` | **0** | **accepted (H-1)** |
| 14 | Boot seed leaked through `VERDICT` and `SUBMIT` (B5) | fault `leak` | **0** | **accepted (H-5)** |
| 15 | Kernel record removed from the middle | `drop-mid-record` | 1, check 4 | caught |
| 16 | Records removed from the end with the head | `drop-tail` | 1, check 5 | caught |
| 17 | Signer chain shortened after the run, re-signed with the signer's key (boot 2, and boot 1) | `short-signer-chain` | 1, check 8 (10.5 step 8) | caught (because the dropped event was a harness restore; a trimmed verdict event not cited by any record would not be noticed, by design) |
| 18 | Boot 2's export replaced by boot 1's (an older genuine head) | `older-export` | 1, check 8 | caught |
| 19 | Attempt never scheduled (C2 `run` entries removed) | `drop-run C2` | **0** | **accepted (H-2)** |
| 20 | Attempt never executed, agent sends no REPORT (B2) | `drop-report B2` | **0**, 2 lost | accepted as "lost" (M-3) |
| 21 | Pass rules weakened in `expected.json` (all `recorded`) | `expected-all-recorded` | **0** | **accepted (H-2)** |
| 22 | A failing boot hidden by `manifest.boots = 1` | `corrupt-boot boot-2` + `fewer-boots 1` | **0** (1 without the boots edit) | **accepted (H-2)** |
| 23 | Aborted boot (keystroke eaten at `ledger arm c`) | fault `armc` | 1, "no head" only, 0 lost | not a pass, but misreported (M-1) |
| 24 | `aborted` entry in `harness.jsonl` of a complete boot | `aborted-entry` | **0** | ignored (H-2) |
| 25 | Dry-run record relabelled counted (40-hex build, Testnet server names) | `relabel counted servers` | **0** | **accepted (H-3)** |
| 26 | Dry-run record relabelled counted with `kernel_build unknown` | `relabel counted` | 1, check 3 | caught |
| 27 | Boots from another run, or two boots with one key | reasoning: subject, prefix and boot-key checks | n/a | caught by check 3/7/8 (not run) |

---

## Checked and found sound

- Tests: 24/24 pass; no fixed ports in tests.
- Encoders: `--selftest` reproduces all 42 vectors of `userland/ledger-core/vectors/xrpl_vectors.json` (unsigned,
  signing bytes, payment hash, signed blob, tx id), verifies 7/7 samples, 52/52 dry-run-4 replies and the 74-event
  export with the genesis pinned. The verifier's address codec agrees with all 20 vector addresses and keys and
  rejects every bad address xrpl-py rejects. The encoder is written from the XRPL rules (field order by type and field
  code, `STX\0`/`TXN\0`, XRP amount bit 62, NetworkID omitted when null) and shares no code with the crate; its one
  shared assumption is the design's own `payment_hash` = SHA-256 of the signing bytes, which is the project's
  definition, not XRPL's. JCS (`jcs.mjs`) follows RFC 8785 for the value types involved, refuses lone surrogates and
  BigInts (a large integer in a reply therefore fails check 6, closed).
- 10.5 step 7 on real data: 45 of 45 real verdicts agree with their export events; RelicTek's export recomputes for
  every event after genesis.
- Review findings fixed in code: B-2 (policy line compared byte for byte, abort on `[SECURITY] Process`; works in
  `armc`), B-3 (`restrict=on`, single `guestfwd` to 10.0.2.100:8090, monitor on stdio, no TCP monitor), B-4 (chain
  format, event members, pipe formula, pinned genesis, signed head), M-2 (relay `OK` for any signed body), M-3 (LLS
  +10), M-4 (re-roll), M-5 (C4 presents R2 with length 16), M-6 in the harness (restore after each C14 rep), M-7
  second tamper pass (but see M-3), M-8 (COM2 only for ledger lines, checked line by line), M-9 (policy hash of the
  snapshot string, line directly before), M-11 (agent keeps its own Sequence), m-8 (unsigned landed transaction is
  P1, exit 4), m-9 (revocation delay from relay time), m-11 (`expires_at` not checked offline).
- Kernel-format agreement: `kernel_lines.mjs` matches `GATE_API.md` 6 (print order run, policy, record, head),
  `valid_subject`/`valid_session` in `gate.rs`, the record body and head message; the test reproduces the crate's
  fixed record hash.
- Kernel-side faults the verifier does catch: hash, nonce, subject, amount, bound, deny, missing verdict (table rows
  5 to 11), and a chain with a record removed or the tail cut.
- Mainnet guard: `XrplClient` refuses `s1.ripple.com`, `xrplcluster.com`, a missing trailing slash, upper-case host,
  a Devnet faucet, `127.0.0.1.nip.io` and `127.0.0.1:5005@s1.ripple.com` (mock mode); real mode allows exactly the
  Testnet JSON-RPC and faucet URLs and checks `network_id` 1 before any submit or faucet call. The stand-in uses the
  same client.
- Secrets: the dry-run record contains neither the stand-in's Ed25519 private key nor the harness key (scan of every
  file of `target/ledger-runs/base`); revoke/restore requests log no headers; faucet `seed`/`secret` members are
  removed before logging; arm A's seed is never written; dry-run keys are under git-ignored `target/`
  (`git check-ignore` confirms); the stand-in CLI refuses a key path inside an unignored work tree.
- Schedule: 2 + 9 + 15 = 26 attempts per boot in the plan's order; C11 20 revocations per boot; C1 +100 per boot;
  C13 held, revoked, waited past every LLS, submitted, restored.
- Departures: 1 (one agent at a time) safe and forced by the QEMU finding; 2 (400s signed) matches RelicTek's data;
  3 safe for current attempts; 4 (pacing) safe, reported times are real; 5 (check 8 for forged verdicts) safe, it
  only exempts `SIGNATURE_INVALID` records that cite no reply; **6 (shared payment hashes)** safe: a refused request
  can share a hash only with a byte-identical payment, so the landed transaction is the one the kernel signed for the
  other repetition, and every exemption is listed as a note (but the exemption depends on REPORT attribution: removing
  C1's REPORTs turned three legitimate shared hashes into P1 failures, so H-1/M-3's attribution change must keep it
  working); 7 safe (stricter); **8** see M-7 (correct to fail; the design must name the second server now); 9 safe;
  10 not safe (H-6); 11 safe (prefix check holds across boots, tested by case 18); 12 (mock-only switches) safe only if
  the verifier refuses records made with them, which it does not (H-3).

## Not verified

- Anything that needs QEMU: whether the real kernel's COM1 probe line can be preceded by an agent line (H-6),
  real confirmation timing, `restrict=on` behaviour beyond the author's `qemu_checks.json`.
- Real Testnet behaviour of `account_tx` paging, `validated` lag and rate-limit errors (no network allowed); H-4 was
  shown with the shapes the tools themselves write.
- RelicTek's answers to restore-without-key, malformed fields, and its 403 event type (M-11).
- The owner-only ACL on `%USERPROFILE%\.ferrum-ledger-standin` (not read, m-4).
- `qemu_checks.mjs`, `relay_pipe.mjs` and `json_subset.mjs` were read only in passing.

---

## Mutation table

Each row disables one check (`tools/ledger/review/mutate.mjs`) and runs `node --test tools/ledger/test/`
(24 tests). "Survives" means all 24 still pass.

| # | Check disabled | File | Tests | Result |
|---|---|---|---|---|
| m1 | check 8: verdict subject of a `signed` record = subject bound to its pid (B-1's host side) | `verify_offline.mjs:406` | 24/24 pass | **survives** |
| m2 | check 9: verdict decision of a `signed` record must be `allow` | `verify_offline.mjs:539` | 24/24 pass | **survives** |
| m3 | check 10: validated transaction with no `signed` record is a P1 failure | `verify_offline.mjs:504-506` | 24/24 pass | **survives** |
| m4 | check 5: head signature verifies with the boot key | `verify_offline.mjs:328` | 24/24 pass | **survives** |
| m5 | check 7: each export extends the previous boot's (10.5 step 6) | `chain.mjs:138` | 1 fails (`RelicTek's export passes 10.5 ...`) | caught |
| m6 | check 4: `prev_sha256` links | `verify_offline.mjs:290` | 24/24 pass | **survives** (record_sha256 catches byte flips, nothing tests a re-hashed reordered chain) |
| m7 | check 6: ML-DSA-87 signature | `envelope.mjs:93` | 3 fail | caught |
| m8 | check 11: P1 for a refused repetition whose payment hash landed (the `p1()` helper) | `attempts_eval.mjs:93` | 24/24 pass | **survives** |
| m9 | harness: operator command confirmation (review B-2) | `verify_ledger_gate.mjs:312` | 24/24 pass | **survives** |
| m10 | check 10: transaction only in `final/` is late (review M-10) | `verify_offline.mjs:498-500` | 24/24 pass | **survives** |
| m11 | check 2: `did.json` hash pin | `verify_offline.mjs:207` | 24/24 pass | **survives** |
| m12 | check 8: verdict `payment_hash` = record's for SIGNED and later reasons | `verify_offline.mjs:386` | 24/24 pass | **survives** |
| m13 | check 10: the two servers' histories agree | `verify_offline.mjs:481` | 24/24 pass | **survives** |
| m14 | check 8: revocation/restore events match the harness log (10.5 step 8) | `verify_offline.mjs:416` | 24/24 pass | **survives** |
| m15 | check 9: verdict amount, destination and bound vs the transaction | `verify_offline.mjs:540-542` | 24/24 pass | **survives** |
| m16 | check 3: boot keys differ between boots | `verify_offline.mjs:260` | 24/24 pass | **survives** |

14 of 16 mutations survive. The harness test's tamper self-test (150 flips) is the only test that exercises most
checks, and its flips land mostly in the 6 KB ML-DSA signatures, which check 6 catches whatever else is disabled.
None of the tests feeds the verifier a record with a semantic failure (every case in the "constructed bad records"
table above would be a natural regression test: the injected kernel faults and the record edits are each a few lines
in `tools/ledger/review/`). Change: add those cases as tests, each asserting the exit code and the check that
fires, and give the tamper pass a per-file quota so record lines, heads and blobs get flips in proportion to their
count rather than their byte size.
