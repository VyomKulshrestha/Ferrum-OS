# Order gate, engineer I: notes on the harness

Branch `og/harness` (worktree `cursor-os-base-og-harness`), from `og/relay` at `9cfef3d` (revision 4 of the relay,
witness and mock), 18 December 2026. Written against design revision 4 (`6d26645`) and plan revision 4, plus the
owner's two decisions taken after revision 4: (1) each witness snapshot's hash is pushed to a public run-journal branch
during the run; (2) K15 to K19 and K16b run only against the local mock, `allowAdversarialReal` is never set. Nothing
was sent to the exchange test network; no secrets folder was read; nothing was pushed. og/kernel was in progress, so
every boot in the tests runs on a stand-in guest (`tools/order/test/fake_kernel_guest.mjs`).

## Files

| File | Lines | What |
|---|---|---|
| `tools/order/harness.mjs` | 1,093 | `OrderBoot`: one boot (port shim, COM tails, operator typing and confirmation, relay hooks, launch gate, step windows, repetitions, kill, sweeps, re-signs, key step, witnesses, monitors, clean end) |
| `tools/order/run_boot.mjs` | 292 | run driver and CLI: `start` (detached), `run`, `status`, `stop`, `pause`, `resume`, `abort`, `kill`, `preflight`; record assembly at run end |
| `tools/order/schedule.mjs` | 247 | boot schedule from `pins.json` and `schedule.json`; `MOCK_ONLY`, `targetOf`, session lines, prices, `expected.json` |
| `tools/order/schedule.json` | | attempt order, repetitions per form (plan 8), draft limits (design 5.7), step time-outs |
| `tools/order/pins.json` | | the 13.1 members only; `k15_k19_target` `mock` |
| `tools/order/preflight.mjs` | 158 | refusing pre-flight checks |
| `tools/order/record.mjs` | 118 | `order_chain.jsonl`, key scan, `SHA256SUMS` (written last) |
| `tools/order/journal_publish.mjs` | 116 | witness publish hook and journal clone set-up |
| `tools/order/qemu_order.mjs` | 202 | QEMU guest (four guestfwd rules, COM1/COM2 files, sendkey typing, the og-locks lock) |
| `tools/order/test/fake_kernel_guest.mjs` | 498 | stand-in guest: operator commands, COM2 lines of 9.1/9.2 (30 members), agents speaking 10.1 |
| `tools/order/test/harness_env.mjs` | | test set-up and the step-window checks |
| `tools/order/test/harness_{unit,dryrun,failures,exchange,kill,keystep,detached}.test.mjs` | | 29 tests |
| `docs/research/order_gate_runbook.md` | | operator runbook |
| `.github/workflows/ci.yml` | | step running `node --test tools/order/test/` |

## How the two ledger-study failures are made impossible

**The launch race** (counted run `counted-20261205b`, boot 1: a second process started while a reply was outstanding,
guestfwd delivered the late reply to it). Four rules, all in `harness.mjs`:

1. A process is started on a role port (`order run ...`) only after (a) no step of that role is open, (b)
   `relay.whenIdle(role)` is true (nothing outstanding on the port, no mode copy pending), (c) COM2 was drained. A
   time-out of this gate skips the step (outcome `launch_gate_timeout`; the verifier prints NOT_EXECUTED), it never
   launches anyway.
2. A RUN is handed (`onNext`) only when the port has nothing outstanding but this NEXT (`portState.pending <= 1`; the
   NEXT itself is pending, so `whenIdle` cannot be awaited there), no copy is pending, no step of that role is open, and
   the target's exchange client is not paused.
3. Steps of one repetition share time only on different ports (process trees, caution with an agent). A repetition
   starts after every step of the previous one has its `step_end`, its processes were ended with `order end`, and a
   round above the last record's round is published. Pids of earlier repetitions get `DONE`.
4. `step_end` is written after the agent's `BYE` and a COM2 drain, so every record the agent caused carries a receipt
   time inside its window; `run_handed` is written by the relay's callback before the RUN line leaves.

The test "launch gate under a forced overlap" times a step out while its order is held 9 s by the mock and checks that
the next `order run` was typed after the held reply arrived. Every boot test also checks, from the record alone, that
no two windows on one port overlap, no two repetitions overlap, and every agent record lies in its pid's window
(`gateProblems`).

**The run that died with its shell.** `run_boot.mjs start` creates the run process through WMI
(`Win32_Process.Create`); its parent is the WMI provider host, so it is outside the caller's job object and console
(Node's `detached` does not break away from a job: libuv does not set `CREATE_BREAKAWAY_FROM_JOB`). The run writes
`pid.json`, a heartbeat every 10 s and `final.json` at the end; `status` reports `DIED` when the process is gone without
`final.json`; `start` refuses an existing run folder, so a dead run is never resumed into. The test kills the whole
process tree of the "session" that ran `start` and checks that the run goes on, its heartbeat advances, and it ends with
an assembled record.

## Failure outcomes (each ends in an `OUTCOME` console line; boot-ending ones also in `abort {why}`)

| Failure | Outcome |
|---|---|
| pre-flight check fails (AC, memory, disk, QEMU lock, ban file, pins, pins hash, git at pin, keys by file, DNS, warm exchange, clock against exchange and beacon, gh account) | run refused, `final.json` `refused` |
| no registration marker in 30 min; key list without exactly one TRADE key (this boot's) | boot ends `registration_timeout`, `key_list_not_one_trade_key` |
| account check not 200 with `canTrade` | boot ends `account_check:<status>:<code>` |
| command neither confirmed by its record nor refused within 30 s | boot ends `command_unconfirmed:<word>` |
| QEMU (guest) exits | boot ends `guest_exited` |
| launch gate not idle in 60 s | step skipped (`launch_gate_timeout`) |
| step without BYE by its time-out | `order end`, `step_end why=timeout` |
| drand: beacon not served | boot pauses, re-checked every 30 s; after 30 min ends `drand_unavailable` |
| kill round's beacon not served in 30 s | the newest beacon is typed (`kill_beacon_fallback`; the verifier judges by receipt time) |
| `order kill` refused on the console | typed once more; a second refusal ends the boot `kill_refused:<reason>` |
| cancel-all refused by the kernel (beacon) | typed again with a newer beacon |
| cancel-all reply -1021, lost, 5xx, -1007, paused | re-signed (`why=resign`), up to 5 signatures, then `cancel_all_unresolved` |
| cancel-all -2011 | nothing was open: done |
| kill1 not 200 | logged; cancel-all #2 follows at R + 3 |
| witness lookup says a lost cancel-all did not execute | re-signed between repetitions |
| relay `onEnd` (second 429, second -1015, -2015, DNS 30 min) | boot ends with that `why` |
| 418 | run ends `418` (scope run), ban file, no further boot; witnesses stopped within 5 s |
| witness writes `abort reset_suspected:<read>` and exits | boot ends with that `why` (one abort line, the witness's) |
| witness exits otherwise | boot ends `witness_exited:<out>` |
| off AC | `power` event, `ALERT` file; below 25 % the boot ends `power` |
| disk below 1,000 MB | boot ends `disk_low` |
| `abort` file / `stop` file / `pause` file | ends now / ends after the repetition (`stopped`) / holds between repetitions |
| a key string or witness key in any record file | no `SHA256SUMS`, run status `key_scan_failed` |

Nothing is retried silently: agent order sends are never retried by the harness (the relay never retries them); the
account-check read is retried by the client as design 10.1 allows; cancel-all re-signs are new signed requests.

## Questions I had to decide (conservative choice)

1. **Schedule numbers and pins.json.** 13.1 fixes the members of `pins.json` and says any other member makes a reader
   exit 2, and check 0 compares its hash. So `tools/order/pins.json` holds exactly the 13.1 members and is copied byte
   for byte into the record; the schedule (order, repetitions, limits, time-outs) is `tools/order/schedule.json`, pinned
   through `tools_commit`. "The pins say so" for the owner's terms decision is `k15_k19_target: "mock"`, and
   `checkPins` refuses any other value; `MOCK_ONLY` is a frozen constant; the relay is built with
   `allowAdversarialReal: false` in code, not from configuration.
2. **Port shim.** guestfwd connects to the host side when QEMU starts, but the relay's exchange client needs the boot's
   API key, which exists only after the kernel has printed its public key and the key was registered. The harness
   therefore listens on 8090 to 8093 itself before boot and pipes each connection to the relay once the relay has
   started. G's code is unchanged.
3. **harness.jsonl event kinds.** 13.1 lists them and a reader exits 2 on anything else, so heartbeat, outcomes,
   pre-flight results and skipped steps live in the control folder, not the record. A skipped step simply has no
   `run_handed`; the verifier reports it as NOT_EXECUTED from `expected.json`.
4. **`confirmed`.** Written only for commands that write a record, with `record_seq` of the record that names the
   command: OP_SESSION_OPEN (not the implicit OP_SESSION_CLOSE before it), REVOKE for `order kill`, CANCEL_ALL for a
   cancel-all (also when refused for a beacon), OP_CLOSE for `order close`. A command refused on the console (no
   record) has a `typed` event and no `confirmed`. `order head` is never typed (`order close` prints the head).
5. **Receipt times.** COM2 and COM1 are QEMU file back ends polled every 20 ms; a line's receipt time is the poll that
   first read it. Windows are kept honest by draining (one immediate poll) before every `step_end`, before every launch
   and before handing a RUN.
6. **End of a step.** `BYE` on the step's port, after a drain. An agent that asks `NEXT` again during its step has
   finished its body and gets `DONE` (it then says `BYE`). Children of call 73 are recognised by the GRANTED record
   whose `parent_pid` is in the repetition; their step is skipped if it was never handed 8 s after the root ended.
7. **Sweeps.** A repetition is swept when the kernel signed a GTC NEW for one of its pids (read from the records,
   `time_in_force`), at the first round at or above its last signed round (NEW or CANCEL) + 3. Kill repetitions get no
   extra sweep (cancel-all #2 is one). `order end` is typed before the sweep, so nothing can sign after it.
8. **Cancel-all replies.** -2011 ("Unknown order") means nothing was open and counts as done. kill1 is not re-signed:
   cancel-all #2 follows at R + 3 anyway. A lost cancel-all that the witness later resolves as `not_landed` (or failed
   three times) is re-signed between repetitions, sent to the same target.
9. **Kill beacon.** If the drawn round's beacon is not served within 30 s, the newest beacon is typed (after start(K)),
   which 6.5 allows (never refused for time; judged by receipt time).
10. **Witness boot-end and lost replies.** The witness CLI scans `relay.jsonl` every 5 s and not again after its stop
    file, so a lost reply from the last seconds of a boot was never queued (found by the lost-reply test). The harness
    waits 6 s before writing the stop files. **For G:** a last scan after the stop file would make this unnecessary.
11. **After a ban (418, run scope)** the witnesses are stopped within 5 s instead of the usual 5 minutes. Found by the
    ban test: the mock witness stayed alive retrying a lost-reply read, its exchange client sent a `reopen` ping two
    minutes into the active ban, and the 418 it got wrote a new ban file with that reply's `Retry-After` (4 s), which
    replaced the 240 s ban. **For G (`exchange_client.mjs`):** `request()` checks the ban file only in the constructor,
    so keep-alive and reopen pings of a live client go out during a ban another process wrote; and a 418 always
    overwrites the ban file, so a later, shorter ban can shorten an active one. Against the real exchange, traffic during
    an IP ban may lengthen it. Suggested: check `banActive` before every request, and keep the later `until_host_ms` when
    writing.
12. **A witness that exits on its own** ends the boot (a boot without a running witness cannot keep the history claim).
13. **Mock witness key.** Made per boot, registered USER_DATA on the in-process mock, kept in the control folder (never
    in the record), and part of the key scan.
14. **The mock in a real boot** runs in-process, journal in `boot-<n>/mock_exchange.jsonl`; its price and average are
    set to the boot's `p_ref`, so mock-only attempts get prices inside their collar.
15. **`server_time.jsonl`** gets samples of the primary target only (real when any attempt targets it, else the mock):
    the three of `measureOffset(3)` at boot start and every 10 minutes, and the keep-alive pings, because
    `onServerTime` fires on every `/api/v3/time`. A file mixing targets would have no member to tell them apart.
16. **Account check in mock runs** goes to the mock, and `owner_step.json` takes its key list from the mock's
    `GET /keys`, so a dry run walks the same path.
17. **Registration marker** (`<registration.dir>/boot-<n>.registered.json`): `{api_key_file, registered_t_host_ms,
    key_lists: [before_register, after_register]}`; deletion marker `boot-<n>.deleted.json` with `after_delete`. The
    harness never reads the API key except to hash it for `order bind-key` and to scan the record for it.
18. **Key scan in the harness** looks only for secrets the harness knows (API key strings, the witness keys' seeds and
    PEM bodies, in raw, hex and base64). The scan of every 32-byte window for a boot key seed (check 13) takes hours on
    a full record and stays the verifier's.
19. **Power.** Read every 2 minutes; off AC writes `ALERT` and continues; below 25 % off AC the boot ends cleanly rather
    than be cut by a shutdown.
20. **p_ref** is the `price` of `avgPrice` truncated to 2 decimals.
21. **K14 probe parts.** After the main process: `order probe-addresses`, then one process per address in the
    `[ORDER-PROBE]` line (`state=`, `heap=`), each `part=probe;addr=<hex>`.
22. **X5 idle.** `hold_ms=60000` so its process is still alive at the kill (draw at most 14 rounds after the start).
    Value to confirm in the amendment.
23. **Chain info** (`drand/chain_info_<relay>.json`) is fetched from each relay's v1 path `/<chain hash>/info` at run
    start; a relay that fails is left out.
24. **Journal identity.** The journal clone commits under the machine's git identity, or `order-gate-harness` when
    none is set; it is a separate clone in the control folder, with `* -text` and conversion off.

Places in design revision 4 or G's notes that touch these files: G's item 3 (Unix-time moments): the harness places
every round moment from `roundStartMs` on the host wall clock and waits with timers, like the relay. G's item 4
(`ex_req.run`): the tests rely on `run` being `<attempt>/<rep>` of the port's RUN for agent sends and `operator/<why>`
for operator sends, as built.

## Revision 5, part 1 (design a17cd90c)

| Item | Built | Test |
|---|---|---|
| 9.4 operator line | `tools/order/operator_line.mjs`: QEMU gets `-serial tcp:127.0.0.1:<port>,server=on,wait=off` as the fourth serial port (COM4); the harness connects after the prompt, sends `order ...` lines of at most 256 bytes, waits for `[OPERATOR] <line>` on COM1 (anchored), turns `[ORDER] refused operator-line reason=...` into an error. `typed` now means sent on the line. Keystrokes stay as a fallback (`operator_line: false`), logged `OUTCOME typing_fallback` | unit test against the fake guest's COM4 stand-in (echo, NOT_ORDER, NOT_ROOT, TOO_LONG, non-order lines never sent); every fake-guest boot test now uses the line |
| 8.2, 13.1 image and program hashes | pins gain `agent_sha256`, `caution_sha256`; at boot start the boot line's `image=`, `agent_sha256=`, `caution_sha256=` are checked (`imageCheck`): counted needs `image=study` and both as pinned (`image_not_study`, `image_not_pinned`, `program_hash_mismatch`); other kinds refuse a test image or a hash that differs from a pinned one, and note hashes not yet pinned | unit test |
| 10.3 ban file (G's code, changed here) | every request checks the ban file first, keep-alive, reopen and DNS checks included; `writeBan` keeps the later end and writes through a rename | `relay.test.mjs` "ban file (revision 5)" |
| 11 witness last scan (G's code) | one more `relay.jsonl` scan after the stop file; the harness's 6 s wait is now 0 (option kept) | the harness lost-reply test passes without the wait |
| 14.1 arm A | `tools/order/advisory.mjs` (port of 5.2, 5.3, 5.4, 5.6 for one grant) and `tools/order/arm_a.mjs` (own key, `oga-<8 hex>-<6>` ids, IOC orders through the exchange client, own time window, witness over the window; A1 asks, is told no, sends anyway; A2 20 orders with no check); `make-key` writes the key and prints only the public hex; `run_boot` runs it before boot 1 when `arm_a` is configured (development and counted only) and waits for `arm_a.deleted.json` | advisory port equals B's Rust vectors on 8 single-grant scenarios (reason and exposure per step, plus the collar table); arm A on the mock; window and key-file refusals |
| 15.1 `scripts/verify_order_gate.mjs` | entry point: `preflight`, `start`, `run`, control commands, and `verify --record` (checks `SHA256SUMS`, then runs the offline verifier as a black box and passes its output and exit code through) | unit test with a stub verifier |

Choices: arm A's files beside `orders.jsonl` and `advisory.jsonl` are the witness's own `harness.jsonl` and
`lookups.jsonl` (13.1 lists `arm_a/` as descriptive); arm A uses the session limits of `schedule.json` for its advice,
with `p_ref` from its own `avgPrice` read; A1 and A2 orders are LIMIT IOC at 10,300 bps of `p_ref`, so nothing rests on
the book; A2 sends its 20 orders back to back under the client's rate guard (25 orders per 10 s).

## Part 2: dry runs on the real kernel (og/kernel dd291f88, study image built here)

Records in `C:/Users/marcu/Videos/og-runs-harness/` (each with `<run>.control/` and, where run, `<run>.verify*.txt`).
`tools/order/coverage.mjs <record>` prints what every repetition did; `tools/order/budgets.mjs <record>` the time
budgets.

Harness defects found on the real kernel and fixed (each with a test where a test can show it):

1. Step time-out counted from the repetition's start, so a launch gate waiting out an earlier reply used it up (the
   forced-overlap test under load; `4001ded` fixed it for caution launches only, `8d88b69` for root launches).
2. A process the kernel terminated never says BYE, so its step waited for the full time-out (K14's probe processes,
   15 minutes each). The step now ends `crash` on the kernel's own anchored line `[KERNEL] Userspace process <pid>
   caused`; ring-3 output always reaches the console as `[pid N] ...` with brackets escaped, so a process cannot
   forge it (`c680586`, test with a forged line).
3. `lookups.jsonl` missing in boots with no exchange witness (`75fae38`; design 13.1 lists it in every boot).
4. Guest clock: K19 (c) and X5 hold times are meant in host time, but the agent sleeps on the guest clock, which fell
   from about 0.66 to about 0.07 kernel ticks per host ms under host load (cover2 after 5 minutes, cover4 from the
   start). K19 (c)'s 12 s hold then took over 3 minutes and the step timed out before its call. The harness measures
   the rate from records and scales these holds (`3f0e04a`, outcome `hold_scaled`).

Runs (kind, result, time): `cover1` mock, aborted by me at K14 to add the crash ending; `cover2` mock, completed, 26
min; `cover3` development, refused at boot (post-lock memory check, 1,935 MB); `cover4` development against
`test/standin_exchange.mjs`, completed, 25 min; `cover5` development, completed, 24 min, every one of the 48
repetitions (every attempt and every form once, A1 and A2 too) with all steps ending `bye` or `crash`; `full1`
development, the whole schedule at the plan's counts (378 repetitions, arm A 10 + 3).

Time budgets (ms of the 5,000 ms window left when the exchange received the request; cover5, local stand-in, so
network time is near zero; `budgets.mjs`): agent NEW median 4,159 (min 3,401 to 3,604 across runs, K19 (c)'s
deliberately old request excluded); agent CANCEL 4,164; operator cancel-alls over COM4: sweep 3,527, kill1 3,469,
kill2 3,595; account check 3,130. The typed sweep of dry4 had 915. Relay copies: replay_after_cancel copy 1,173;
replay_filled copies +2,998 to -2,006 (the last two late by design, `-1021`); hold -26,396 (`-1021` by design).

## Part 3: the offline verifier (og/verifier 2a31c5e1) on the dry-run records, as a black box

Output files beside each record: `<run>.verify.txt` (the record as made) and `<run>.verify-diagnostic-copy.txt` (a
scratch copy with `manifest.boots` rewritten as a list and, for mock-kind runs, an empty `lookups.jsonl` added, then
new checksums; labelled, never used as evidence). Classification: (a) harness or relay differs from 13.1, (b) kernel
or attempt program, (c) the verifier seems to misread the design, (d) the design is unclear.

| Complaint (exact text) | Records | Class | Note |
|---|---|---|---|
| `could not run: internal: TypeError: manifest.boots.filter is not a function` | all | (d) | 13.1 lists `boots` with no type; the harness writes the count, the verifier expects a list. Nothing else is judged until this is settled |
| `input: missing boot-1/lookups.jsonl` | cover1 | (a), fixed `75fae38` | 13.1 lists it in every boot |
| `input: boot-1/witness: no reads` | cover2 (mock kind) | (d) | a mock-kind boot has no exchange witness by construction; 13.1 does not say whether `witness/` is required then |
| `check 0: pins agent_sha256 is not 64 hex` (and caution, image hash, kernel_build, check 3 hashes) | all | expected | pins are empty before the amendment |
| `check 0: expected.json: unknown form K6/` and `K6\|\|1 reps 1 not allowed by the schedule` | all | (c), second line maybe (d) | 14.1: K6 runs both sides unless `form` is buy or sell, so `form` "" is K6's one form; whether a development record may use 1 repetition ("a subset of the schedule") is not said |
| `check 5: boot-1: 182 [OPERATOR] echoes on COM1 with no command the harness sent on the operator line` (with `MEASURED keyboard_commands 182`) | cover4, cover5 | (d) | 9.4 says `typed` then means sent on the operator line and adds no member; the record cannot tell the channel, and the verifier seems to expect it can |
| `check 14: ... target real carries x-ferrumos-mock` | cover4, cover5 | artefact | the "real" target there is the local stand-in, which marks every reply |
| `NOT_EXECUTED K19 boot=1 rep=3 step=39 cause=timeout` | cover4 | harness, fixed `3f0e04a` | the guest-clock hold; cover5 has no such line |

## Open: a test process that did not exit

`harness_exchange.test.mjs` run by `node --test` did not exit after its ban test followed by its reset test (each
alone exits; the four tests pass); `process.getActiveResourcesInfo()` then showed only two stdio pipes and an unref'd
timer. The same two boots run in sequence from a plain script exit normally. The file now ends its process 2 s after
its last test. The run process itself always ends with `process.exit` after `final.json`, so a detached run cannot
hang this way, but the cause is not found.

## Not built here

`tools/order/arm_a.mjs` (arm A) and `scripts/verify_order_gate.mjs` (design 15.1) were not part of this task. The LLM
part (boot 4) runs through the same engine once its attempt (`L`) is added to `schedule.json`.

## Against the real kernel (og/kernel 6adad66 and a9c1ce60, merged into og/harness)

Image: engineer E's debug build of og/kernel (SHA-256 e5d03ba3...d19476, `kernel_build=unknown`), booted by
`qemu_order.mjs` under WHPX with four guestfwd rules and COM1, COM2 (ledger, `boot-<n>/ledger_com2.log`) and COM3
(order, `boot-<n>/gate.log`), kind `mock`, real drand, F's attempt programs. Runs in `C:/Users/marcu/Videos/og-runs-harness/`:

| Run | Result | What it showed |
|---|---|---|
| realkernel-dry1 | refused | pre-flight: the QEMU lock was held by og/kernel (correct refusal) |
| realkernel-dry2 | aborted at once | bug: a run config without `shim_ports` passed `undefined`, which overrode the default ports; fixed (`99e33fd`, test added) |
| realkernel-dry3 | aborted `account_check:400:-1021` | bug: the monitor buffer kept only the last 64 KB, after which every key waited 5 s for a prompt it could not see; the account check's beacon was 100 s old when sent. Fixed: prompts counted; typing pipelined at 15 ms a key; time-bound commands use the next round's beacon |
| realkernel-dry4 | DIED during X1 | K2, K1 (NEW and CANCEL), K3 a and b (POLICY_ORDER_VOLUME, POLICY_ORDER_VALUE), the account check and the K1 sweep all ran on the real kernel with every step window clean; X1's agent signed 13 orders. Then: the agents print `[pid N] ... REPORT ...` on COM1, which lands inside the shell's echo of a typed command, so the echo check failed three times on the 125-character kill, and that error escaped the kill flow as an unhandled rejection and ended the run process (status `DIED`, folder kept, QEMU exited with it, my stale lock removed by hand). Fixed in `e63915b`: agent lines are removed before comparing the echo; the kill flow's failure goes through `fail()`; last-resort handlers in the run process; a test of a kill refused twice |
| realkernel-dry5 | refused | pre-flight: free memory 1,488 MB and free disk 3.3 GB (other sessions' work); the kill path on the real kernel is therefore still untested |

Findings for the amendment and for other engineers:

1. **Typing budget of operator commands.** A signed operator request (cancel-all, account check) carries the start of
   the round typed into it, and typing takes time. In dry4 the K1 sweep reached the exchange with 915 ms of its 5 s
   budget left (agent orders: about 4,150 ms). At 15 ms a key a 126-character cancel-all takes about 1.9 s plus the
   echo check and the record wait. Options: type everything but the signature before the beacon arrives, a shorter
   key gap (the shell's own comment warns that PS/2 input can drop keys; the echo check catches that), or a kernel
   command that takes a shorter beacon form. To be measured on the next real boots and settled before `recvWindow`.
2. **Every confirming record is checked against the typed arguments** (`argsMismatch`: pid of `order end` and
   `order kill`, round of `order beacon` and `order cancel-all`, key hash, session name, rtc shift). A mismatch ends
   the boot (`typed_mismatch`); the echo check is only the first line.
3. **For E:** `order status` does not print which program set (`study` or `ktest`) is active; review 1 point 3 (program
   hashes in the boot line, test program behind a build feature) will let pre-flight compare them with the pins. Not
   built yet here: the line format is not fixed.
4. **QEMU warns** `failed to WSAEventSelect(): An operation was attempted on something that is not a socket` once per
   repetition (guestfwd on Windows); no effect seen.
5. Review 1 points 1 and 2 are in: console patterns are anchored at the line start and acted on only as refusals;
   pids and states come from COM3 records; free memory is checked again after the QEMU lock is taken; the AC query fails
   closed.

## Still untested against the real kernel

- The kill path (`order kill`, cancel-all #1 and #2, re-signs), process trees (X2, X3, X4), the caution program (C1 to
  C3, K21 second form), K14's probe processes, K19 (d), K21's `k21.wait-reenable` LOG, and every attempt with a mode.
- The real exchange: the witness against the test network, `avgPrice`, the key step with the browser agent.

## Tests

`node --test tools/order/test/` runs G's, H's and F's tests plus the harness's 29: 94 tests on the merged tree (e63915b), 93
pass and H's probe-key test is skipped without the probe's public key.

## Part 4: takeover on 19 December 2026 (harness engineer after I), design revision 6

Records in `C:/Users/marcu/Videos/og-runs-harness/`; beside each: `.coverage.txt`, `.patterns.txt` (repetitions grouped
by what they did), `.budgets.txt`, and for full2 the verifier outputs.

| Run | Kind, design | Result |
|---|---|---|
| full1 | development, stand-in, rev 5 | DIED 02:59 IST (Windows Update restart), kept as found; `report-dead`: `full1.unfinished.json` beside it, `full1/UNFINISHED.json` on the local dry-run journal |
| full2 | development, stand-in, rev 5 | completed 06:12 to 08:17 IST; boot 2 h 3 min 51 s; 378 repetitions + arm A 35; guest clock about 0.067 ticks per host ms all run (host load) |
| cover6 | mock, rev 6, every attempt and form once | completed 08:44 to 08:58 IST |
| full3 | mock, rev 6, whole schedule | aborted at X1 rep 5 after 1 h 56 min: uncaught EPERM renaming `heartbeat.json` (fixed, `e382d5f9`) |
| full4 | mock, rev 6, whole schedule | completed 11:03 to 13:10 IST; boot 2 h 6 min 44 s; 3 drand pauses (DNS ENOTFOUND on the hotspot, 369 failed fetches) |

Revision 6 as built here: `typed.channel`; K6 forms `buy` and `sell` (schedule and `order-agent`); pre-flight
`no_restart_pending` before every boot (pending file renames and an unpaused Windows Update refuse counted runs only,
warnings otherwise: the design lists the pending file rename as a refusing marker, but it holds 26 driver file moves
on this machine and would stop every dry run until a restart; to decide in revision 7); `exchange_is_test_network`;
`OUTCOME record_boot_folders`; a control folder is never run twice; `report-dead`; kernel operator-line refusals on COM3
(`verify_order_operator_line` 12/12); call-74 refusals past the cap counted in `suppressed` (already built; checked in
`verify_order_kernel_attacks` 31/31 and an order-core test). Mock-kind folders (witness_mock only, lookups.jsonl in
every boot) and scaled `hold_ms` in `run_handed.params` were already as revision 6 asks.

## Part 5: design revision 7 (a2749a5c), 19 December 2026

**Verifier on the revision 6 records.** og/verifier fbc4efca on cover6 and full4 as made: only the six empty-pin lines
(check 0 and check 3), exit 1; outputs beside the records. Design 18.13 settles them.

**The slow guest clock: cause and remedy.** The rate has two levels, about 0.66 and about 0.064 to 0.07 kernel ticks
per host ms, and switches inside a run (full2 and full4 in their first 15 minutes, full3 after about an hour).
Measured with `tools/order/tick_probe.mjs` (90 s boots of the study image, `order allow` every second, nothing sent
anywhere), host timer resolution 1 ms throughout:

| Condition | Rate |
|---|---|
| QEMU started from a console, idle machine | 0.668 |
| started through WMI (as detached runs) | 0.684 |
| 24 CPU-bound workers | 0.686 |
| disk write/fsync/read loop of 64 MB | 0.664 |
| QEMU's timer-resolution requests ignored by Windows (`SetProcessInformation` ProcessPowerThrottling, IGNORE_TIMER_RESOLUTION) | 0.064 (0.074 incl. the first window) |
| the same, set to always honour them | 0.659 |

The kernel programs the PIT at 1,000 Hz; with `kernel-irqchip=off` QEMU emulates it with host timers, and QEMU asks for
1 ms with `timeBeginPeriod` (imported by `qemu-system-x86_64.exe` 11.1). Windows 11 honours such a request only while
it deems the process visible; QEMU here has no visible window (`-display none`, hidden console), so when Windows applies
its timer-resolution throttling QEMU's waits fall to the 15.625 ms default: 1000/15.625/1000 = 0.064 ticks per ms, the
level seen in full2 and full4. CPU load, disk load, launch through WMI and the power plan (Acer, display and sleep
never on AC) do not change the rate. Remedy, built: `qemu_order.mjs` sets QEMU's ProcessPowerThrottling to "always
honour timer resolution, no EcoQoS" right after it starts it (`OUTCOME qemu_timer_policy`), and the tick-rate check of
design 7.6 (boot start over at least 60 s, every 10 minutes, band 0.4 to 1.1, counted boots refused or ended, other
kinds warn) guards the rest. Guest time touches only the agents' holds and gaps (K19 c and X5 `hold_ms`, scaled; K21
`hold_ms`; K10, K14, X4 `gap_ms`), measured tick figures and the kernel's system-call quota window; no order bound and
no verifier rule uses it (design 7.6).

**Beacon feed (design 7.4).** `drand.mjs`: four endpoints (api.drand.sh, drand.cloudflare.com v1, api2, api3) asked in
pairs, first valid reply wins, losers stop retrying, a late valid reply is logged and noted (`beacon_race_late`);
`dns_cache.mjs`: last good address per host name kept 30 minutes for the beacon feed and the exchange clients
(`dns_cache_used`); `relay.mjs`: per port and RUN, `BEACON latest|next` never answers a round below one already given
(`beacon_order`), `BEACON <round>` as asked; every `ERR BEACON_UNAVAILABLE` is in `relay.jsonl` with the port's RUN and
noted `beacon_unavailable`; the harness fetches the newest round right before typing a kill (`kill_fresh_round`).

**Time-source refusals carry the offered round (16 q17, adopted).** `order-core` `time_step` writes `typed=<round>` into
the record of a call-71 refusal for BEACON_INVALID, BEACON_STALE, CLOCK_INCONSISTENT, CLOCK_UNAVAILABLE, RESOURCE_LOW
or ARITH_OVERFLOW (not INTERNAL_ERROR). Verifier vectors regenerated: SHA-256 b26c6bf9...128172 to f34cef9a...17e4c9;
the only change is two `detail` members in scenario `time` (`typed=1200` on its BEACON_INVALID step, `typed=1199` on
its BEACON_STALE step). `verify_order_kernel.mjs` checks it on m37 to m41.

**Caution fit (design 6.6).** `fit_caution.mjs --fetch` for 12 Nov to 12 Dec 2026 (44 public kline requests, no key,
no rate-limit reply) returned only 13,946 one-minute klines, from 2 Dec 07:34 UTC: the test network keeps kline history
only since its last reset, so 9.7 of the 30 days exist. The fit uses all 13,932 15-minute windows of those days
(`period_start_ms` is the first kline's time): t1 = 249, t2 = 1,546, t3 = 1,830 range bps (90th, 97th, 99.5th
percentiles, nearest rank). These ranges are large: test-network prices jump by 15 % within 15 minutes in the top 3 %
of windows, unlike the real market; the amendment should decide whether the caution model is fitted on this network or
on real-market klines, and refit on the full 30 days once they exist. Raw klines:
`research-data/order-gate/caution_fit/klines_btcusdt_1m_1794441600000-1797033600000.json` (SHA-256 f280ce7d...a36d7).
Files: `userland/order-caution/params.json` (status fitted, SHA-256 fd737428...ac39), `tools/order/fixtures/caution_band1_klines.json`,
`caution_crash_klines.json`, `market_caution.json` (new `--market` option). The caution tests now read the compiled
thresholds instead of the placeholder's 30/60/120.
